import { isDeepStrictEqual } from 'node:util';
import type { PreviewResult, RunResult, WorkflowRuntime } from './types.js';
import {
  WORKFLOW_SPEC_LIMITS,
  type WorkflowSpec,
  type WorkflowSpecCondition,
  type WorkflowSpecNode,
  type WorkflowSpecValue,
} from './workflow-spec.js';
import { validateWorkflowSpec } from './workflow-spec-validator.js';
import { firstJsonSchemaIssueIsolated } from './workflow-json-schema-isolated.js';

type ScopeValues = Readonly<Record<string, unknown>>;

interface ResultFrame {
  readonly local: Map<string, unknown>;
  readonly parent?: ResultFrame;
}

function hasResult(frame: ResultFrame, nodeId: string): boolean {
  if (frame.local.has(nodeId)) return true;
  return frame.parent !== undefined && hasResult(frame.parent, nodeId);
}

function readResult(frame: ResultFrame, nodeId: string): unknown {
  if (frame.local.has(nodeId)) return frame.local.get(nodeId);
  if (frame.parent !== undefined) return readResult(frame.parent, nodeId);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneLiteral(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function readPath(value: unknown, path: readonly string[] | undefined, label: string): unknown {
  let current = value;
  for (const segment of path ?? []) {
    if (current === null || current === undefined || typeof current !== 'object') {
      throw new Error(`WORKFLOW_SPEC_VALUE_PATH_MISSING: ${label}`);
    }
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(segment) || Number(segment) >= current.length) {
        throw new Error(`WORKFLOW_SPEC_VALUE_PATH_MISSING: ${label}`);
      }
      current = current[Number(segment)];
    } else {
      if (!Object.hasOwn(current, segment)) {
        throw new Error(`WORKFLOW_SPEC_VALUE_PATH_MISSING: ${label}`);
      }
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}

function readPathOptional(
  value: unknown,
  path: readonly string[] | undefined,
): { readonly found: boolean; readonly value?: unknown } {
  let current = value;
  for (const segment of path ?? []) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return { found: false };
    }
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(segment) || Number(segment) >= current.length) {
        return { found: false };
      }
      current = current[Number(segment)];
    } else {
      if (!Object.hasOwn(current, segment)) return { found: false };
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return { found: true, value: current };
}

function resolveValueOptional(
  reference: WorkflowSpecValue,
  args: Record<string, unknown>,
  results: ResultFrame,
  scope: ScopeValues,
): unknown {
  let root: unknown;
  switch (reference.kind) {
    case 'literal':
      return reference.value;
    case 'input':
      if (!Object.hasOwn(args, reference.name)) return undefined;
      root = args[reference.name];
      break;
    case 'node':
      if (!hasResult(results, reference.nodeId)) return undefined;
      root = readResult(results, reference.nodeId);
      break;
    case 'scope':
      if (!Object.hasOwn(scope, reference.name)) return undefined;
      root = scope[reference.name];
      break;
  }
  const resolved = readPathOptional(root, reference.path);
  return resolved.found ? resolved.value : undefined;
}

function resolveValue(
  reference: WorkflowSpecValue,
  args: Record<string, unknown>,
  results: ResultFrame,
  scope: ScopeValues,
): unknown {
  switch (reference.kind) {
    case 'literal':
      return cloneLiteral(reference.value);
    case 'input':
      return cloneLiteral(
        readPath(args[reference.name], reference.path, `input.${reference.name}`),
      );
    case 'node': {
      if (!hasResult(results, reference.nodeId)) {
        throw new Error(`WORKFLOW_SPEC_NODE_RESULT_MISSING: ${reference.nodeId}`);
      }
      return cloneLiteral(
        readPath(readResult(results, reference.nodeId), reference.path, `node.${reference.nodeId}`),
      );
    }
    case 'scope': {
      if (!Object.hasOwn(scope, reference.name)) {
        throw new Error(`WORKFLOW_SPEC_SCOPE_MISSING: ${reference.name}`);
      }
      return cloneLiteral(
        readPath(scope[reference.name], reference.path, `scope.${reference.name}`),
      );
    }
  }
}

function resolveMap(
  values: Record<string, WorkflowSpecValue>,
  args: Record<string, unknown>,
  results: ResultFrame,
  scope: ScopeValues,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, reference] of Object.entries(values)) {
    Object.defineProperty(output, key, {
      value: resolveValue(reference, args, results, scope),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return output;
}

function deepEqual(left: unknown, right: unknown): boolean {
  return isDeepStrictEqual(left, right);
}

function evaluateCondition(
  condition: WorkflowSpecCondition,
  args: Record<string, unknown>,
  results: ResultFrame,
  scope: ScopeValues,
): boolean {
  if (condition.op === 'exists') {
    const value = resolveValueOptional(condition.value, args, results, scope);
    return value !== undefined && value !== null;
  }
  if (condition.op === 'truthy') {
    return Boolean(resolveValue(condition.value, args, results, scope));
  }
  const binary = condition as Extract<WorkflowSpecCondition, { left: WorkflowSpecValue }>;
  const left = resolveValue(binary.left, args, results, scope);
  const right = resolveValue(binary.right, args, results, scope);
  switch (condition.op) {
    case 'equals':
      return deepEqual(left, right);
    case 'notEquals':
      return !deepEqual(left, right);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (
        !(
          (typeof left === 'number' && typeof right === 'number') ||
          (typeof left === 'string' && typeof right === 'string')
        )
      ) {
        throw new Error(`WORKFLOW_SPEC_CONDITION_TYPE: ${condition.op}`);
      }
      if (condition.op === 'gt') return left > right;
      if (condition.op === 'gte') return left >= right;
      if (condition.op === 'lt') return left < right;
      return left <= right;
    }
  }
}

function topoOrder(
  nodes: readonly WorkflowSpecNode[],
  phaseIndex: ReadonlyMap<string, number>,
): string[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const position = new Map(nodes.map((node, index) => [node.id, index]));
  const indegree = new Map(nodes.map((node) => [node.id, 0]));
  const children = new Map(nodes.map((node) => [node.id, [] as string[]]));
  for (const node of nodes) {
    for (const dependency of node.needs ?? []) {
      if (!byId.has(dependency)) throw new Error(`WORKFLOW_SPEC_NEEDS_UNKNOWN: ${dependency}`);
      indegree.set(node.id, (indegree.get(node.id) ?? 0) + 1);
      children.get(dependency)!.push(node.id);
    }
  }
  const ready = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0).map((node) => node.id);
  const order: string[] = [];
  while (ready.length > 0) {
    ready.sort((left, right) => {
      const leftNode = byId.get(left)!;
      const rightNode = byId.get(right)!;
      const phaseDelta =
        (phaseIndex.get(leftNode.phase) ?? 0) - (phaseIndex.get(rightNode.phase) ?? 0);
      if (phaseDelta !== 0) return phaseDelta;
      return (position.get(left) ?? 0) - (position.get(right) ?? 0);
    });
    const id = ready.shift()!;
    order.push(id);
    for (const child of children.get(id) ?? []) {
      const next = (indegree.get(child) ?? 0) - 1;
      indegree.set(child, next);
      if (next === 0) ready.push(child);
    }
  }
  if (order.length !== nodes.length) throw new Error('WORKFLOW_SPEC_GRAPH_CYCLE');
  return order;
}

async function withAttempts<T>(
  maxAttempts: number | undefined,
  operation: () => Promise<T>,
  control: () => void,
): Promise<T> {
  const attempts = maxAttempts ?? 1;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    control();
    try {
      const result = await operation();
      control();
      return result;
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      try {
        control();
      } catch {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function previewWorkflowSpec(
  spec: WorkflowSpec,
  args?: Record<string, unknown>,
): PreviewResult {
  const validation = validateWorkflowSpec(spec);
  if (!validation.ok || !validation.derived) {
    throw new Error(
      `WORKFLOW_SPEC_INVALID: ${validation.diagnostics
        .slice(0, 3)
        .map((entry) => `${entry.code}@${entry.path}`)
        .join(',')}`,
    );
  }
  const nodeKinds: Record<string, number> = {};
  const visit = (nodes: readonly WorkflowSpecNode[]): void => {
    for (const node of nodes) {
      nodeKinds[node.kind] = (nodeKinds[node.kind] ?? 0) + 1;
      if (node.kind === 'parallel') {
        for (const branch of node.config.branches) visit(branch.nodes);
      }
      if (node.kind === 'pipeline' || node.kind === 'bounded_loop') visit(node.config.body.nodes);
      if (node.kind === 'branch') {
        visit(node.config.then.nodes);
        if (node.config.else) visit(node.config.else.nodes);
      }
    }
  };
  visit(spec.nodes);
  return {
    preview: true,
    workflowId: spec.id,
    workflowVersion: spec.version,
    phases: spec.phases,
    nodeKinds,
    requiredPermissions: validation.derived.permissions,
    sideEffects: validation.derived.sideEffects,
    risk: validation.derived.risk,
    trustRequirement: validation.derived.trustRequirement,
    inputs: Object.keys(spec.inputs),
    ...(args ? { providedInputs: Object.keys(args) } : {}),
  };
}

export async function executeWorkflowSpec(
  runtime: WorkflowRuntime,
  rawSpec: WorkflowSpec,
  rawArgs: Record<string, unknown> = {},
): Promise<RunResult> {
  const validation = validateWorkflowSpec(rawSpec);
  if (!validation.ok || !validation.spec) {
    throw new Error(
      `WORKFLOW_SPEC_INVALID: ${validation.diagnostics
        .slice(0, 5)
        .map((entry) => `${entry.code}@${entry.path}`)
        .join(',')}`,
    );
  }
  if (runtime.mode !== 'execute' && runtime.mode !== 'dry-run') {
    throw new Error(`WORKFLOW_SPEC_MODE_DENIED: ${runtime.mode}`);
  }
  if (
    runtime.deadlineAtMs !== undefined &&
    (typeof runtime.deadlineAtMs !== 'number' || !Number.isFinite(runtime.deadlineAtMs))
  ) {
    throw new Error('WORKFLOW_SPEC_DEADLINE_INVALID');
  }
  const spec = validation.spec;
  const args: Record<string, unknown> = {};
  for (const [name, input] of Object.entries(spec.inputs)) {
    const value = Object.hasOwn(rawArgs, name) ? rawArgs[name] : input.default;
    if (value === undefined) {
      if (input.required === true) throw new Error(`WORKFLOW_INPUT_REQUIRED: ${name}`);
      continue;
    }
    if (typeof value !== input.type) throw new Error(`WORKFLOW_INPUT_TYPE: ${name}`);
    args[name] = value;
  }
  for (const name of Object.keys(rawArgs)) {
    if (!Object.hasOwn(spec.inputs, name)) throw new Error(`WORKFLOW_INPUT_UNKNOWN: ${name}`);
  }
  const phaseIndex = new Map(spec.phases.map((phase, index) => [phase.id, index]));
  const phaseTitles = new Map(spec.phases.map((phase) => [phase.id, phase.title]));
  const phaseAt = spec.phases.map((phase) => phase.title);
  let currentPhase = -1;

  const assertActive = (): void => {
    if (runtime.signal?.aborted) throw new Error('WORKFLOW_SPEC_ABORTED');
    if (runtime.deadlineAtMs !== undefined && Date.now() >= runtime.deadlineAtMs) {
      throw new Error('WORKFLOW_SPEC_ABORTED');
    }
  };
  const executeNode = async (
    node: WorkflowSpecNode,
    scope: ScopeValues,
    results: ResultFrame,
  ): Promise<unknown> => {
    assertActive();
    if (node.kind === 'agent') {
      const config = node.config;
      const prompt = config.prompt
        .map((part) =>
          typeof part === 'string'
            ? part
            : (() => {
                const value = resolveValue(part, args, results, scope);
                return typeof value === 'string' ? value : JSON.stringify(value ?? null);
              })(),
        )
        .join('');
      const options: Parameters<WorkflowRuntime['agent']>[1] = {
        label: node.id,
        phase: phaseTitles.get(node.phase)!,
        ...(config.schema !== undefined ? { schema: config.schema } : {}),
        ...(config.agentType !== undefined ? { agentType: config.agentType } : {}),
        ...(config.model !== undefined ? { model: config.model } : {}),
        ...(config.isolation !== undefined ? { isolation: config.isolation } : {}),
        ...(config.budget !== undefined
          ? {
              budget: {
                tokens: config.budget.tokens,
                ...(config.budget.costUsd !== undefined ? { costUsd: config.budget.costUsd } : {}),
              },
            }
          : {}),
      };
      return withAttempts(config.maxAttempts, () => runtime.agent(prompt, options), assertActive);
    }
    if (node.kind === 'tool') {
      const config = node.config;
      if (typeof runtime.tool !== 'function') {
        throw new Error('WORKFLOW_SPEC_TOOL_UNAVAILABLE');
      }
      const input = resolveMap(config.input, args, results, scope);
      return withAttempts(
        config.maxAttempts,
        () => {
          assertActive();
          const remainingMs =
            runtime.deadlineAtMs === undefined
              ? undefined
              : Math.max(1, runtime.deadlineAtMs - Date.now());
          const timeoutMs =
            remainingMs === undefined
              ? config.timeoutMs
              : config.timeoutMs === undefined
                ? remainingMs
                : Math.min(config.timeoutMs, remainingMs);
          return runtime.tool!(config.capability, input, {
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
        },
        assertActive,
      );
    }
    if (node.kind === 'aggregate') {
      const config = node.config;
      return resolveMap(config.fields, args, results, scope);
    }
    if (node.kind === 'parallel') {
      const config = node.config;
      return runtime.parallel(
        config.branches.map((branch) => () => executeGraph(branch.nodes, scope, false, results)),
        config.maxConcurrency !== undefined ? { concurrency: config.maxConcurrency } : undefined,
      );
    }
    if (node.kind === 'pipeline') {
      const config = node.config;
      const items = resolveValue(config.over, args, results, scope);
      if (!Array.isArray(items)) throw new Error('WORKFLOW_SPEC_PIPELINE_INPUT_NOT_ARRAY');
      return runtime.pipeline(
        items,
        async (item, index) =>
          executeGraph(config.body.nodes, { ...scope, [config.as]: item, index }, false, results),
        config.maxConcurrency !== undefined ? { concurrency: config.maxConcurrency } : undefined,
      );
    }
    if (node.kind === 'branch') {
      const config = node.config;
      const chosen = evaluateCondition(config.when, args, results, scope)
        ? config.then
        : config.else;
      if (!chosen) return null;
      return executeGraph(chosen.nodes, scope, false, results);
    }
    if (node.kind === 'bounded_loop') {
      const config = node.config;
      let iteration = 0;
      let last: unknown;
      let completed = false;
      while (iteration < config.maxIterations) {
        const bodyResult = await executeGraph(
          config.body.nodes,
          { ...scope, last: last ?? null, iteration },
          false,
          results,
        );
        last = bodyResult;
        iteration += 1;
        if (
          evaluateCondition(config.until, args, results, {
            ...scope,
            last: last ?? null,
            iteration,
          })
        ) {
          completed = true;
          break;
        }
      }
      return { iterations: iteration, completed, result: last ?? null };
    }
    if (node.kind === 'checkpoint') {
      const config = node.config;
      const data = config.data ? resolveMap(config.data, args, results, scope) : {};
      let checkpoint: unknown = null;
      if (runtime.checkpoint) {
        const bytes = new TextEncoder().encode(JSON.stringify(data));
        checkpoint = await runtime.checkpoint.commit({ artifact: bytes });
      }
      return { data, checkpoint };
    }
    if (node.kind === 'subworkflow') {
      const config = node.config;
      const inputs = resolveMap(config.inputs, args, results, scope);
      return runtime.workflow(config.workflowId, inputs);
    }
    throw new Error(`WORKFLOW_SPEC_NODE_KIND: ${String((node as { kind?: unknown }).kind)}`);
  };

  async function executeGraph(
    nodes: readonly WorkflowSpecNode[],
    scope: ScopeValues,
    topLevel: boolean,
    parent?: ResultFrame,
  ): Promise<unknown> {
    const results: ResultFrame = { local: new Map<string, unknown>(), parent };
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const order = topoOrder(nodes, phaseIndex);
    for (const id of order) {
      assertActive();
      const node = byId.get(id)!;
      if (topLevel) {
        const index = phaseIndex.get(node.phase);
        if (index === undefined) throw new Error(`WORKFLOW_SPEC_PHASE_UNKNOWN: ${node.phase}`);
        if (index > currentPhase) {
          for (let next = currentPhase + 1; next <= index; next += 1) {
            runtime.phase(phaseAt[next]!);
            currentPhase = next;
          }
        }
      }
      const nodeResult = await executeNode(node, scope, results);
      assertActive();
      let nodeSerialized: string;
      try {
        nodeSerialized = JSON.stringify(nodeResult ?? null);
      } catch {
        throw new Error(`WORKFLOW_SPEC_NODE_OUTPUT_NOT_SERIALIZABLE: ${node.id}`);
      }
      if (Buffer.byteLength(nodeSerialized, 'utf8') > WORKFLOW_SPEC_LIMITS.maxNodeOutputBytes) {
        throw new Error(`WORKFLOW_SPEC_NODE_OUTPUT_TOO_LARGE: ${node.id}`);
      }
      results.local.set(node.id, nodeResult);
    }
    const dependedOn = new Set<string>();
    for (const node of nodes) {
      for (const dependency of node.needs ?? []) dependedOn.add(dependency);
    }
    const sink = nodes.find((node) => !dependedOn.has(node.id));
    if (!sink) throw new Error('WORKFLOW_SPEC_GRAPH_SINK_MISSING');
    return results.local.get(sink.id);
  }

  const sinkResult = await executeGraph(spec.nodes, {}, true);
  if (spec.outputSchema !== undefined) {
    const issue = await firstJsonSchemaIssueIsolated(spec.outputSchema, sinkResult, 'output', {
      ...(runtime.signal === undefined ? {} : { signal: runtime.signal }),
      ...(runtime.deadlineAtMs === undefined ? {} : { deadlineAtMs: runtime.deadlineAtMs }),
    });
    assertActive();
    if (issue) throw new Error(`WORKFLOW_SPEC_OUTPUT_INVALID: ${issue}`);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(sinkResult ?? null);
  } catch {
    throw new Error('WORKFLOW_SPEC_OUTPUT_NOT_SERIALIZABLE');
  }
  if (Buffer.byteLength(serialized, 'utf8') > WORKFLOW_SPEC_LIMITS.maxWorkflowOutputBytes) {
    throw new Error('WORKFLOW_SPEC_OUTPUT_TOO_LARGE');
  }
  return { status: 'completed', output: sinkResult ?? null };
}
