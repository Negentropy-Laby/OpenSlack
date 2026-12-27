import type { WorkflowBudgetPolicy, WorkflowPermissions } from './types.js';
import {
  WORKFLOW_SPEC_LIMITS,
  WORKFLOW_SPEC_SCHEMA,
  canonicalWorkflowSpec,
  hashWorkflowSpecCanonical,
  type WorkflowSpec,
  type WorkflowSpecDerivedPolicy,
  type WorkflowSpecDiagnostic,
  type WorkflowSpecInput,
  type WorkflowSpecRisk,
  type WorkflowSpecValidationResult,
} from './workflow-spec.js';
import {
  getWorkflowCapabilityDefinition,
  type WorkflowCapabilityDefinition,
} from './workflow-capability.js';
import { WORKFLOW_JSON_SCHEMA_PATTERN_LIMITS } from './workflow-json-schema-isolated.js';
import { validateJsonSchemaKeywords } from './workflow-json-schema.js';
import { WORKFLOW_AUTHORING_INPUT_BUDGET, WORKFLOW_SPEC_MAX_SOURCE_BYTES } from '@openslack/core';
import { WORKFLOW_SPEC_COMPILER_VERSION, computeDefinitionLockDigest } from './workflow-spec.js';
import { workflowCapabilityCatalogDigest } from './workflow-capability.js';
import { buildWorkflowSpecMeta, renderWorkflowSpecSource } from './workflow-spec-source.js';
import { measureWorkflowRunnerSource } from './workflow-runner-source-policy.js';

const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const NODE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const PHASE_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const SCOPE_NAME_PATTERN = /^[a-z][a-zA-Z0-9_]*$/;

type JsonRecord = Record<string, unknown>;

const RISK_ORDER: Record<WorkflowSpecRisk, number> = { low: 0, medium: 1, high: 2 };

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function diagnostic(
  diagnostics: WorkflowSpecDiagnostic[],
  code: string,
  path: string,
  message: string,
): void {
  diagnostics.push({ code, path, message });
}

function checkKeys(
  value: JsonRecord,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
  diagnostics: WorkflowSpecDiagnostic[],
): void {
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      diagnostic(
        diagnostics,
        'WORKFLOW_SPEC_FIELD_REQUIRED',
        `${path}.${key}`,
        'field is required',
      );
    }
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      diagnostic(
        diagnostics,
        'WORKFLOW_SPEC_FIELD_UNKNOWN',
        `${path}.${key}`,
        'field is not part of the closed v1 contract',
      );
    }
  }
}

function checkString(
  value: unknown,
  path: string,
  diagnostics: WorkflowSpecDiagnostic[],
  options: { minLength?: number; maxLength?: number; pattern?: RegExp } = {},
): value is string {
  if (typeof value !== 'string') {
    diagnostic(diagnostics, 'WORKFLOW_SPEC_TYPE', path, 'must be a string');
    return false;
  }
  if (options.minLength !== undefined && value.length < options.minLength) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_LENGTH',
      path,
      `must be at least ${options.minLength} characters`,
    );
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_LENGTH',
      path,
      `must be at most ${options.maxLength} characters`,
    );
  }
  if (options.pattern && !options.pattern.test(value)) {
    diagnostic(diagnostics, 'WORKFLOW_SPEC_PATTERN', path, 'does not match the required pattern');
  }
  return true;
}

function checkInteger(
  value: unknown,
  path: string,
  diagnostics: WorkflowSpecDiagnostic[],
  min: number,
  max: number,
): boolean {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_INTEGER',
      path,
      `must be an integer between ${min} and ${max}`,
    );
    return false;
  }
  return true;
}

type ValueReferenceContext = {
  readonly path: string;
  readonly allowedNodes: ReadonlySet<string>;
  readonly inputNames: ReadonlySet<string>;
  readonly scopeNames: ReadonlySet<string>;
  readonly diagnostics: WorkflowSpecDiagnostic[];
};

function validatePath(path: unknown, at: string, diagnostics: WorkflowSpecDiagnostic[]): void {
  if (path === undefined) return;
  if (
    !Array.isArray(path) ||
    path.length > 8 ||
    path.some((part) => typeof part !== 'string' || part.length === 0 || part.length > 128)
  ) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_VALUE_PATH',
      at,
      'path must be at most 8 non-empty string segments',
    );
  }
}

function validateValueReference(value: unknown, context: ValueReferenceContext): void {
  if (!isRecord(value)) {
    diagnostic(
      context.diagnostics,
      'WORKFLOW_SPEC_VALUE_INVALID',
      context.path,
      'value reference must be an object',
    );
    return;
  }
  const kind = value.kind;
  if (kind === 'literal') {
    checkKeys(value, ['kind', 'value'], ['kind', 'value'], context.path, context.diagnostics);
    return;
  }
  if (kind === 'input') {
    checkKeys(value, ['kind', 'name', 'path'], ['kind', 'name'], context.path, context.diagnostics);
    if (
      checkString(value.name, `${context.path}.name`, context.diagnostics) &&
      !context.inputNames.has(value.name)
    ) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_INPUT_UNKNOWN',
        `${context.path}.name`,
        `input "${value.name}" is not declared`,
      );
    }
    validatePath(value.path, `${context.path}.path`, context.diagnostics);
    return;
  }
  if (kind === 'node') {
    checkKeys(
      value,
      ['kind', 'nodeId', 'path'],
      ['kind', 'nodeId'],
      context.path,
      context.diagnostics,
    );
    if (
      checkString(value.nodeId, `${context.path}.nodeId`, context.diagnostics) &&
      !context.allowedNodes.has(value.nodeId)
    ) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_NODE_REFERENCE',
        `${context.path}.nodeId`,
        `node "${value.nodeId}" is not a visible upstream dependency`,
      );
    }
    validatePath(value.path, `${context.path}.path`, context.diagnostics);
    return;
  }
  if (kind === 'scope') {
    checkKeys(value, ['kind', 'name', 'path'], ['kind', 'name'], context.path, context.diagnostics);
    if (
      checkString(value.name, `${context.path}.name`, context.diagnostics) &&
      !context.scopeNames.has(value.name)
    ) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_SCOPE_UNKNOWN',
        `${context.path}.name`,
        `scope value "${value.name}" is not available here`,
      );
    }
    validatePath(value.path, `${context.path}.path`, context.diagnostics);
    return;
  }
  diagnostic(
    context.diagnostics,
    'WORKFLOW_SPEC_VALUE_KIND',
    `${context.path}.kind`,
    'unknown value reference kind',
  );
}

function validateValueMap(
  value: unknown,
  path: string,
  context: Omit<ValueReferenceContext, 'path'>,
  options: { allowEmpty?: boolean } = {},
): void {
  if (!isRecord(value)) {
    diagnostic(
      context.diagnostics,
      'WORKFLOW_SPEC_TYPE',
      path,
      'must be an object of value references',
    );
    return;
  }
  const keys = Object.keys(value);
  if (!options.allowEmpty && keys.length === 0) {
    diagnostic(context.diagnostics, 'WORKFLOW_SPEC_EMPTY', path, 'must declare at least one field');
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__proto__') {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_VALUE_KEY_FORBIDDEN',
        `${path}.${key}`,
        'field name "__proto__" is not allowed',
      );
      continue;
    }
    validateValueReference(entry, { ...context, path: `${path}.${key}` });
  }
}

function validateAuthoredSchemaBounds(
  schema: JsonRecord,
  diagnostics: WorkflowSpecDiagnostic[],
  schemaPath = '$.outputSchema',
  codePrefix = 'WORKFLOW_SPEC_OUTPUT_SCHEMA',
): void {
  const limits = WORKFLOW_JSON_SCHEMA_PATTERN_LIMITS;
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    diagnostic(diagnostics, codePrefix, schemaPath, 'schema must be JSON-serializable');
    return;
  }
  if (Buffer.byteLength(serialized, 'utf8') > limits.maxSchemaBytes) {
    diagnostic(
      diagnostics,
      `${codePrefix}_LIMIT`,
      schemaPath,
      `schema exceeds ${limits.maxSchemaBytes} bytes`,
    );
  }
  let nodes = 0;
  let depthExceeded = false;
  let patternExceeded = false;
  let countExceeded = false;
  const pending: Array<{ readonly value: unknown; readonly depth: number }> = [
    { value: schema, depth: 0 },
  ];
  while (pending.length > 0) {
    const current = pending.pop()!;
    nodes += 1;
    if (nodes > limits.maxSchemaNodes) {
      countExceeded = true;
      break;
    }
    if (current.depth > limits.maxSchemaDepth) {
      depthExceeded = true;
      continue;
    }
    if (typeof current.value === 'boolean' || !isRecord(current.value)) continue;
    if (
      typeof current.value.pattern !== 'string' ||
      current.value.pattern.length > limits.maxPatternLength
    ) {
      if (Object.hasOwn(current.value, 'pattern')) patternExceeded = true;
    }
    const pushSchema = (value: unknown): void => {
      pending.push({ value, depth: current.depth + 1 });
    };
    if (isRecord(current.value.properties)) {
      for (const child of Object.values(current.value.properties)) pushSchema(child);
    }
    if (typeof current.value.additionalProperties === 'object') {
      pushSchema(current.value.additionalProperties);
    }
    if (typeof current.value.items === 'object') pushSchema(current.value.items);
    for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
      if (Array.isArray(current.value[keyword])) {
        for (const branch of current.value[keyword] as unknown[]) pushSchema(branch);
      }
    }
  }
  if (countExceeded) {
    diagnostic(
      diagnostics,
      `${codePrefix}_LIMIT`,
      schemaPath,
      `schema exceeds ${limits.maxSchemaNodes} nodes`,
    );
  }
  if (depthExceeded) {
    diagnostic(
      diagnostics,
      `${codePrefix}_LIMIT`,
      schemaPath,
      `schema exceeds depth ${limits.maxSchemaDepth}`,
    );
  }
  if (patternExceeded) {
    diagnostic(
      diagnostics,
      `${codePrefix}_PATTERN`,
      schemaPath,
      `outputSchema pattern must be a string of at most ${limits.maxPatternLength} characters`,
    );
  }
}

function validateWorkflowDataBudget(value: unknown, diagnostics: WorkflowSpecDiagnostic[]): void {
  const limits = WORKFLOW_AUTHORING_INPUT_BUDGET;
  let nodes = 0;
  const stack: unknown[] = [value];
  let violation: string | undefined;
  while (stack.length > 0 && violation === undefined) {
    const current = stack.pop();
    nodes += 1;
    if (nodes > limits.maxNodes) violation = `specification exceeds ${limits.maxNodes} value nodes`;
    else if (Array.isArray(current)) {
      if (current.length > limits.maxArrayItems)
        violation = `array exceeds ${limits.maxArrayItems} items`;
      else for (const entry of current) stack.push(entry);
    } else if (isRecord(current)) {
      const entries = Object.entries(current);
      if (entries.length > limits.maxObjectKeys)
        violation = `object exceeds ${limits.maxObjectKeys} keys`;
      else {
        for (const [key, entry] of entries) {
          if (key.length > limits.maxKeyLength) {
            violation = `key exceeds ${limits.maxKeyLength} characters`;
            break;
          }
          stack.push(entry);
        }
      }
    }
  }
  if (violation !== undefined) diagnostic(diagnostics, 'WORKFLOW_SPEC_INPUT_LIMIT', '$', violation);
}

function validateCondition(condition: unknown, context: ValueReferenceContext): void {
  if (!isRecord(condition)) {
    diagnostic(
      context.diagnostics,
      'WORKFLOW_SPEC_CONDITION',
      context.path,
      'condition must be an object',
    );
    return;
  }
  const op = condition.op;
  if (op === 'exists' || op === 'truthy') {
    checkKeys(condition, ['op', 'value'], ['op', 'value'], context.path, context.diagnostics);
    validateValueReference(condition.value, { ...context, path: `${context.path}.value` });
    return;
  }
  if (
    op === 'equals' ||
    op === 'notEquals' ||
    op === 'gt' ||
    op === 'gte' ||
    op === 'lt' ||
    op === 'lte'
  ) {
    checkKeys(
      condition,
      ['op', 'left', 'right'],
      ['op', 'left', 'right'],
      context.path,
      context.diagnostics,
    );
    validateValueReference(condition.left, { ...context, path: `${context.path}.left` });
    validateValueReference(condition.right, { ...context, path: `${context.path}.right` });
    return;
  }
  diagnostic(
    context.diagnostics,
    'WORKFLOW_SPEC_CONDITION_OP',
    `${context.path}.op`,
    'unsupported condition operation',
  );
}

type GraphValidationContext = {
  readonly path: string;
  readonly level: number;
  readonly parentPhase?: string;
  readonly inheritedVisible: ReadonlySet<string>;
  readonly inputNames: ReadonlySet<string>;
  readonly scopeNames: ReadonlySet<string>;
  readonly phaseIndex: ReadonlyMap<string, number>;
  readonly globalNodeIds: Set<string>;
  readonly diagnostics: WorkflowSpecDiagnostic[];
  readonly totalNodes: { value: number };
  readonly totalEdges: { value: number };
  readonly toolCapabilities: WorkflowCapabilityDefinition[];
};

function validateGraph(graph: unknown, context: GraphValidationContext): void {
  if (!isRecord(graph)) {
    diagnostic(context.diagnostics, 'WORKFLOW_SPEC_GRAPH', context.path, 'graph must be an object');
    return;
  }
  checkKeys(graph, ['nodes'], ['nodes'], context.path, context.diagnostics);
  if (!Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    diagnostic(
      context.diagnostics,
      'WORKFLOW_SPEC_GRAPH_NODES',
      `${context.path}.nodes`,
      'graph must contain at least one node',
    );
    return;
  }
  if (context.level > WORKFLOW_SPEC_LIMITS.maxGraphDepth) {
    diagnostic(
      context.diagnostics,
      'WORKFLOW_SPEC_GRAPH_DEPTH',
      context.path,
      'graph nesting exceeds the limit',
    );
    return;
  }

  const localIds = new Set<string>();
  const byId = new Map<string, JsonRecord>();
  let structuralLimitExceeded = false;
  for (let index = 0; index < graph.nodes.length; index += 1) {
    if (structuralLimitExceeded) return;
    const raw = graph.nodes[index];
    const path = `${context.path}.nodes[${index}]`;
    if (!isRecord(raw)) {
      diagnostic(context.diagnostics, 'WORKFLOW_SPEC_NODE', path, 'node must be an object');
      continue;
    }
    if (
      !checkString(raw.id, `${path}.id`, context.diagnostics, {
        maxLength: 64,
        pattern: NODE_ID_PATTERN,
      })
    ) {
      continue;
    }
    if (!localIds.add(raw.id)) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_NODE_DUPLICATE',
        `${path}.id`,
        `duplicate node id "${raw.id}"`,
      );
    }
    if (!context.globalNodeIds.add(raw.id)) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_NODE_DUPLICATE_GLOBAL',
        `${path}.id`,
        `node id "${raw.id}" is not globally unique`,
      );
    }
    byId.set(raw.id, raw);
    context.totalNodes.value += 1;
    if (context.totalNodes.value > WORKFLOW_SPEC_LIMITS.maxNodes) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_NODE_LIMIT',
        `${path}.id`,
        'total node limit exceeded',
      );
      structuralLimitExceeded = true;
      return;
    }
    if (checkString(raw.phase, `${path}.phase`, context.diagnostics)) {
      if (!context.phaseIndex.has(raw.phase)) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_PHASE_UNKNOWN',
          `${path}.phase`,
          `unknown phase "${raw.phase}"`,
        );
      } else if (context.parentPhase !== undefined && raw.phase !== context.parentPhase) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_NESTED_PHASE',
          `${path}.phase`,
          `nested nodes must use composite phase "${context.parentPhase}"`,
        );
      }
    }
    if (raw.description !== undefined) {
      checkString(raw.description, `${path}.description`, context.diagnostics, { maxLength: 2000 });
    }
    if (raw.needs !== undefined) {
      if (!Array.isArray(raw.needs) || raw.needs.some((entry) => typeof entry !== 'string')) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_NEEDS',
          `${path}.needs`,
          'needs must be an array of node ids',
        );
      } else if (new Set(raw.needs).size !== raw.needs.length) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_NEEDS_DUPLICATE',
          `${path}.needs`,
          'needs contains duplicate ids',
        );
      }
      context.totalEdges.value += Array.isArray(raw.needs) ? raw.needs.length : 0;
      if (context.totalEdges.value > WORKFLOW_SPEC_LIMITS.maxEdges) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_EDGE_LIMIT',
          `${path}.needs`,
          'total edge limit exceeded',
        );
        structuralLimitExceeded = true;
        return;
      }
    }
    checkKeys(
      raw,
      ['id', 'kind', 'phase', 'description', 'needs', 'config'],
      ['id', 'kind', 'phase', 'config'],
      path,
      context.diagnostics,
    );
  }
  if (
    context.totalNodes.value > WORKFLOW_SPEC_LIMITS.maxNodes ||
    context.totalEdges.value > WORKFLOW_SPEC_LIMITS.maxEdges
  ) {
    return;
  }
  const deps = new Map<string, string[]>();
  for (const [id, node] of byId) {
    const needs = Array.isArray(node.needs)
      ? node.needs.filter((entry): entry is string => typeof entry === 'string')
      : [];
    for (const dependency of needs) {
      if (!localIds.has(dependency)) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_NEEDS_UNKNOWN',
          `${context.path}.nodes.${id}.needs`,
          `dependency "${dependency}" is not in this graph`,
        );
      }
      if (dependency === id) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_NEEDS_SELF',
          `${context.path}.nodes.${id}.needs`,
          'node cannot depend on itself',
        );
      }
    }
    deps.set(id, needs);
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of localIds) {
    indegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const [id, needs] of deps) {
    for (const dependency of needs) {
      if (!localIds.has(dependency) || dependency === id) continue;
      indegree.set(id, (indegree.get(id) ?? 0) + 1);
      dependents.get(dependency)!.push(id);
    }
  }
  const queue = [...indegree.entries()].filter(([, count]) => count === 0).map(([id]) => id);
  const topo: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    topo.push(id);
    for (const dependent of dependents.get(id) ?? []) {
      const next = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, next);
      if (next === 0) queue.push(dependent);
    }
  }
  if (topo.length !== localIds.size) {
    diagnostic(
      context.diagnostics,
      'WORKFLOW_SPEC_GRAPH_CYCLE',
      context.path,
      'graph contains a dependency cycle',
    );
  }
  const sinks = [...dependents.entries()]
    .filter(([, children]) => children.length === 0)
    .map(([id]) => id);
  if (sinks.length !== 1) {
    diagnostic(
      context.diagnostics,
      'WORKFLOW_SPEC_GRAPH_SINK',
      context.path,
      'every graph must have exactly one terminal node',
    );
  }

  const closure = (id: string): Set<string> => {
    const seen = new Set<string>();
    const stack = [...(deps.get(id) ?? [])].reverse();
    while (stack.length > 0) {
      const dependency = stack.pop()!;
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      for (const parent of [...(deps.get(dependency) ?? [])].reverse()) stack.push(parent);
    }
    return seen;
  };

  for (const id of topo) {
    const node = byId.get(id)!;
    const phase = typeof node.phase === 'string' ? node.phase : '';
    const dependencyIds = [...closure(id)];
    for (const dependencyId of dependencyIds) {
      const dependency = byId.get(dependencyId);
      const dependencyPhase =
        dependency && typeof dependency.phase === 'string' ? dependency.phase : phase;
      if (
        context.parentPhase === undefined &&
        context.phaseIndex.has(phase) &&
        context.phaseIndex.has(dependencyPhase) &&
        (context.phaseIndex.get(dependencyPhase) ?? 0) > (context.phaseIndex.get(phase) ?? 0)
      ) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_PHASE_ORDER',
          `${context.path}.nodes.${id}.phase`,
          `node phase "${phase}" precedes dependency "${dependencyId}" phase "${dependencyPhase}"`,
        );
      }
    }
    const availableNodes = new Set([...context.inheritedVisible, ...dependencyIds]);
    const refContext: ValueReferenceContext = {
      path: `${context.path}.nodes.${id}.config`,
      allowedNodes: availableNodes,
      inputNames: context.inputNames,
      scopeNames: context.scopeNames,
      diagnostics: context.diagnostics,
    };
    validateNode(node, refContext, {
      ...context,
      path: `${context.path}.nodes.${id}.config`,
      level: context.level + 1,
      parentPhase: phase,
      inheritedVisible: availableNodes,
    });
  }
}

function validateNode(
  node: JsonRecord,
  refContext: ValueReferenceContext,
  context: GraphValidationContext,
): void {
  const kind = node.kind;
  const config = node.config;
  const configPath = context.path;
  const path = configPath.replace(/\.config$/u, '');
  if (typeof kind !== 'string') {
    diagnostic(
      context.diagnostics,
      'WORKFLOW_SPEC_NODE_KIND',
      `${path}.kind`,
      'node kind must be a string',
    );
    return;
  }
  if (!isRecord(config)) {
    diagnostic(
      context.diagnostics,
      'WORKFLOW_SPEC_NODE_CONFIG',
      configPath,
      'node config must be an object',
    );
    return;
  }
  if (kind === 'agent') {
    checkKeys(
      config,
      ['prompt', 'schema', 'agentType', 'model', 'isolation', 'budget', 'maxAttempts'],
      ['prompt'],
      configPath,
      context.diagnostics,
    );
    if (!Array.isArray(config.prompt) || config.prompt.length === 0) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_PROMPT',
        `${configPath}.prompt`,
        'prompt must be a non-empty array of strings or value references',
      );
    } else {
      config.prompt.forEach((part, index) => {
        if (typeof part === 'string') {
          if (part.length > 200_000)
            diagnostic(
              context.diagnostics,
              'WORKFLOW_SPEC_PROMPT_LENGTH',
              `${configPath}.prompt[${index}]`,
              'prompt part is too large',
            );
        } else {
          validateValueReference(part, { ...refContext, path: `${configPath}.prompt[${index}]` });
        }
      });
    }
    if (config.schema !== undefined) {
      if (!isRecord(config.schema)) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_SCHEMA',
          `${configPath}.schema`,
          'schema must be an object',
        );
      } else {
        const schemaPath = `${configPath}.schema`;
        validateAuthoredSchemaBounds(
          config.schema,
          context.diagnostics,
          schemaPath,
          'WORKFLOW_SPEC_SCHEMA',
        );
        for (const issue of validateJsonSchemaKeywords(config.schema, schemaPath)) {
          diagnostic(
            context.diagnostics,
            'WORKFLOW_SPEC_SCHEMA_KEYWORD',
            issue.path,
            issue.message,
          );
        }
      }
    }
    if (config.agentType !== undefined)
      checkString(config.agentType, `${configPath}.agentType`, context.diagnostics, {
        maxLength: 128,
      });
    if (config.model !== undefined)
      checkString(config.model, `${configPath}.model`, context.diagnostics, { maxLength: 128 });
    if (
      config.isolation !== undefined &&
      config.isolation !== 'none' &&
      config.isolation !== 'worktree'
    ) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_ISOLATION',
        `${configPath}.isolation`,
        'isolation must be none or worktree',
      );
    }
    if (config.budget !== undefined) {
      if (!isRecord(config.budget)) {
        diagnostic(
          context.diagnostics,
          'WORKFLOW_SPEC_BUDGET',
          `${configPath}.budget`,
          'budget must be an object',
        );
      } else {
        checkKeys(
          config.budget,
          ['tokens', 'costUsd'],
          ['tokens'],
          `${configPath}.budget`,
          context.diagnostics,
        );
        if (config.budget.tokens !== undefined)
          checkInteger(
            config.budget.tokens,
            `${configPath}.budget.tokens`,
            context.diagnostics,
            1,
            10_000_000,
          );
        if (
          config.budget.costUsd !== undefined &&
          (typeof config.budget.costUsd !== 'number' ||
            !Number.isFinite(config.budget.costUsd) ||
            config.budget.costUsd < 0)
        ) {
          diagnostic(
            context.diagnostics,
            'WORKFLOW_SPEC_BUDGET',
            `${configPath}.budget.costUsd`,
            'costUsd must be a non-negative number',
          );
        }
      }
    }
    if (config.maxAttempts !== undefined)
      checkInteger(
        config.maxAttempts,
        `${configPath}.maxAttempts`,
        context.diagnostics,
        1,
        WORKFLOW_SPEC_LIMITS.maxAttempts,
      );
    return;
  }
  if (kind === 'tool') {
    checkKeys(
      config,
      ['capability', 'input', 'timeoutMs', 'maxAttempts'],
      ['capability', 'input'],
      configPath,
      context.diagnostics,
    );
    const capability =
      typeof config.capability === 'string'
        ? getWorkflowCapabilityDefinition(config.capability)
        : undefined;
    if (typeof config.capability !== 'string') {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_CAPABILITY',
        `${configPath}.capability`,
        'capability must be a string',
      );
    } else if (!capability) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_CAPABILITY_UNKNOWN',
        `${configPath}.capability`,
        `unknown capability "${config.capability}"`,
      );
    } else {
      context.toolCapabilities.push(capability);
    }
    validateValueMap(config.input, `${configPath}.input`, refContext, { allowEmpty: true });
    if (config.timeoutMs !== undefined)
      checkInteger(config.timeoutMs, `${configPath}.timeoutMs`, context.diagnostics, 100, 300_000);
    if (config.maxAttempts !== undefined)
      checkInteger(
        config.maxAttempts,
        `${configPath}.maxAttempts`,
        context.diagnostics,
        1,
        WORKFLOW_SPEC_LIMITS.maxAttempts,
      );
    return;
  }
  if (kind === 'aggregate') {
    checkKeys(config, ['fields'], ['fields'], configPath, context.diagnostics);
    validateValueMap(config.fields, `${configPath}.fields`, refContext);
    return;
  }
  if (kind === 'parallel') {
    checkKeys(
      config,
      ['maxConcurrency', 'branches'],
      ['branches'],
      configPath,
      context.diagnostics,
    );
    if (config.maxConcurrency !== undefined)
      checkInteger(
        config.maxConcurrency,
        `${configPath}.maxConcurrency`,
        context.diagnostics,
        1,
        WORKFLOW_SPEC_LIMITS.maxConcurrency,
      );
    if (
      !Array.isArray(config.branches) ||
      config.branches.length === 0 ||
      config.branches.length > 32
    ) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_PARALLEL',
        `${configPath}.branches`,
        'branches must contain 1 to 32 graphs',
      );
    } else {
      config.branches.forEach((branch, index) => {
        validateGraph(branch, {
          ...context,
          path: `${configPath}.branches[${index}]`,
          level: context.level,
          parentPhase: context.parentPhase,
          inheritedVisible: context.inheritedVisible,
        });
      });
    }
    return;
  }
  if (kind === 'pipeline') {
    checkKeys(
      config,
      ['over', 'as', 'maxConcurrency', 'body'],
      ['over', 'as', 'body'],
      configPath,
      context.diagnostics,
    );
    validateValueReference(config.over, { ...refContext, path: `${configPath}.over` });
    const asValid = checkString(config.as, `${configPath}.as`, context.diagnostics, {
      pattern: SCOPE_NAME_PATTERN,
    });
    const asName = typeof config.as === 'string' && asValid ? config.as : 'item';
    if (asValid && asName === 'index') {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_SCOPE_RESERVED',
        `${configPath}.as`,
        'pipeline item name "index" is reserved for the numeric index',
      );
    }
    validateGraph(config.body, {
      ...context,
      path: `${configPath}.body`,
      level: context.level,
      parentPhase: context.parentPhase,
      inheritedVisible: context.inheritedVisible,
      scopeNames: new Set([...context.scopeNames, asName, 'index']),
    });
    if (config.maxConcurrency !== undefined)
      checkInteger(
        config.maxConcurrency,
        `${configPath}.maxConcurrency`,
        context.diagnostics,
        1,
        WORKFLOW_SPEC_LIMITS.maxConcurrency,
      );
    return;
  }
  if (kind === 'branch') {
    checkKeys(config, ['when', 'then', 'else'], ['when', 'then'], configPath, context.diagnostics);
    validateCondition(config.when, { ...refContext, path: `${configPath}.when` });
    validateGraph(config.then, {
      ...context,
      path: `${configPath}.then`,
      level: context.level,
      parentPhase: context.parentPhase,
      inheritedVisible: context.inheritedVisible,
    });
    if (config.else !== undefined) {
      validateGraph(config.else, {
        ...context,
        path: `${configPath}.else`,
        level: context.level,
        parentPhase: context.parentPhase,
        inheritedVisible: context.inheritedVisible,
      });
    }
    return;
  }
  if (kind === 'bounded_loop') {
    checkKeys(
      config,
      ['maxIterations', 'until', 'body'],
      ['maxIterations', 'until', 'body'],
      configPath,
      context.diagnostics,
    );
    checkInteger(
      config.maxIterations,
      `${configPath}.maxIterations`,
      context.diagnostics,
      1,
      WORKFLOW_SPEC_LIMITS.maxLoopIterations,
    );
    validateCondition(config.until, {
      ...refContext,
      path: `${configPath}.until`,
      scopeNames: new Set([...context.scopeNames, 'last', 'iteration']),
    });
    validateGraph(config.body, {
      ...context,
      path: `${configPath}.body`,
      level: context.level,
      parentPhase: context.parentPhase,
      inheritedVisible: context.inheritedVisible,
      scopeNames: new Set([...context.scopeNames, 'last', 'iteration']),
    });
    return;
  }
  if (kind === 'checkpoint') {
    checkKeys(config, ['name', 'data'], ['name'], configPath, context.diagnostics);
    checkString(config.name, `${configPath}.name`, context.diagnostics, {
      minLength: 1,
      maxLength: 128,
    });
    if (config.data !== undefined)
      validateValueMap(config.data, `${configPath}.data`, refContext, { allowEmpty: true });
    return;
  }
  if (kind === 'subworkflow') {
    checkKeys(
      config,
      ['workflowId', 'workflowVersion', 'inputs'],
      ['workflowId', 'inputs'],
      configPath,
      context.diagnostics,
    );
    checkString(config.workflowId, `${configPath}.workflowId`, context.diagnostics, {
      maxLength: 64,
      pattern: NAME_PATTERN,
    });
    if (Object.hasOwn(config, 'workflowVersion')) {
      diagnostic(
        context.diagnostics,
        'WORKFLOW_SPEC_SUBWORKFLOW_VERSION_UNSUPPORTED',
        `${configPath}.workflowVersion`,
        'workflowVersion pinning is not supported by the v1 executor',
      );
    }
    validateValueMap(config.inputs, `${configPath}.inputs`, refContext, { allowEmpty: true });
    return;
  }
  diagnostic(
    context.diagnostics,
    'WORKFLOW_SPEC_NODE_KIND',
    `${path}.kind`,
    `unsupported node kind "${kind}"`,
  );
}

function mergePermissions(target: WorkflowPermissions, source: WorkflowPermissions): void {
  for (const key of ['github', 'git', 'filesystem', 'openslack'] as const) {
    const merged = new Set([...(target[key] ?? []), ...(source[key] ?? [])]);
    if (merged.size > 0) target[key] = [...merged].sort();
  }
}

function validateInputDefinitions(
  value: unknown,
  diagnostics: WorkflowSpecDiagnostic[],
): Record<string, WorkflowSpecInput> {
  if (!isRecord(value)) {
    diagnostic(diagnostics, 'WORKFLOW_SPEC_INPUTS', '$.inputs', 'inputs must be an object');
    return {};
  }
  const entries = Object.entries(value);
  if (entries.length > WORKFLOW_SPEC_LIMITS.maxInputs) {
    diagnostic(diagnostics, 'WORKFLOW_SPEC_INPUT_LIMIT', '$.inputs', 'input limit exceeded');
  }
  const result: Record<string, WorkflowSpecInput> = {};
  for (const [name, raw] of entries) {
    const path = `$.inputs.${name}`;
    if (!SCOPE_NAME_PATTERN.test(name)) {
      diagnostic(diagnostics, 'WORKFLOW_SPEC_INPUT_NAME', path, 'input name is invalid');
    }
    if (!isRecord(raw)) {
      diagnostic(diagnostics, 'WORKFLOW_SPEC_INPUT', path, 'input definition must be an object');
      continue;
    }
    checkKeys(raw, ['type', 'description', 'default', 'required'], ['type'], path, diagnostics);
    if (raw.type !== 'string' && raw.type !== 'number' && raw.type !== 'boolean') {
      diagnostic(
        diagnostics,
        'WORKFLOW_SPEC_INPUT_TYPE',
        `${path}.type`,
        'type must be string, number, or boolean',
      );
      continue;
    }
    if (raw.description !== undefined)
      checkString(raw.description, `${path}.description`, diagnostics, { maxLength: 2000 });
    if (raw.required !== undefined && typeof raw.required !== 'boolean') {
      diagnostic(
        diagnostics,
        'WORKFLOW_SPEC_INPUT_REQUIRED',
        `${path}.required`,
        'required must be a boolean',
      );
    }
    if (raw.default !== undefined && typeof raw.default !== raw.type) {
      diagnostic(
        diagnostics,
        'WORKFLOW_SPEC_INPUT_DEFAULT',
        `${path}.default`,
        `default must match type ${raw.type}`,
      );
    }
    result[name] = raw as unknown as WorkflowSpecInput;
  }
  return result;
}

function validateBudgetPolicy(
  value: unknown,
  diagnostics: WorkflowSpecDiagnostic[],
): WorkflowBudgetPolicy | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_BUDGET_POLICY',
      '$.budgetPolicy',
      'budgetPolicy must be an object',
    );
    return undefined;
  }
  checkKeys(
    value,
    ['maxAgents', 'maxConcurrency', 'tokenBudget', 'onExceeded'],
    [],
    '$.budgetPolicy',
    diagnostics,
  );
  if (value.maxAgents !== undefined)
    checkInteger(value.maxAgents, '$.budgetPolicy.maxAgents', diagnostics, 1, 1000);
  if (value.maxConcurrency !== undefined)
    checkInteger(
      value.maxConcurrency,
      '$.budgetPolicy.maxConcurrency',
      diagnostics,
      1,
      WORKFLOW_SPEC_LIMITS.maxConcurrency,
    );
  if (value.tokenBudget !== undefined)
    checkInteger(value.tokenBudget, '$.budgetPolicy.tokenBudget', diagnostics, 1, 10_000_000);
  if (
    value.onExceeded !== undefined &&
    value.onExceeded !== 'pause' &&
    value.onExceeded !== 'fail'
  ) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_BUDGET_POLICY',
      '$.budgetPolicy.onExceeded',
      'onExceeded must be pause or fail',
    );
  }
  return value as unknown as WorkflowBudgetPolicy;
}

export function validateWorkflowSpec(raw: unknown): WorkflowSpecValidationResult {
  const diagnostics: WorkflowSpecDiagnostic[] = [];
  if (!isRecord(raw)) {
    diagnostic(diagnostics, 'WORKFLOW_SPEC_OBJECT', '$', 'WorkflowSpec must be an object');
    return { ok: false, diagnostics };
  }
  let canonical: string;
  try {
    canonical = canonicalWorkflowSpec(raw);
  } catch (error) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_CANONICAL',
      '$',
      error instanceof Error ? error.message : 'not canonical JSON',
    );
    return { ok: false, diagnostics };
  }
  checkKeys(
    raw,
    [
      'schema',
      'id',
      'version',
      'description',
      'phases',
      'inputs',
      'outputSchema',
      'nodes',
      'budgetPolicy',
    ],
    ['schema', 'id', 'version', 'description', 'phases', 'inputs', 'nodes'],
    '$',
    diagnostics,
  );
  if (raw.schema !== WORKFLOW_SPEC_SCHEMA) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_SCHEMA',
      '$.schema',
      `schema must be ${WORKFLOW_SPEC_SCHEMA}`,
    );
  }
  if (!checkString(raw.id, '$.id', diagnostics, { maxLength: 64, pattern: NAME_PATTERN })) {
    // diagnostic already emitted; keep validating shape for actionable feedback
  }
  if (!checkString(raw.version, '$.version', diagnostics, { pattern: SEMVER_PATTERN })) {
    // continue for actionable feedback
  }
  if (
    !checkString(raw.description, '$.description', diagnostics, { minLength: 1, maxLength: 4000 })
  ) {
    // continue
  }

  if (
    !Array.isArray(raw.phases) ||
    raw.phases.length === 0 ||
    raw.phases.length > WORKFLOW_SPEC_LIMITS.maxPhases
  ) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_PHASES',
      '$.phases',
      `phases must contain 1 to ${WORKFLOW_SPEC_LIMITS.maxPhases} entries`,
    );
  }
  const phaseIndex = new Map<string, number>();
  const phaseTitles = new Set<string>();
  if (Array.isArray(raw.phases)) {
    raw.phases.forEach((phase, index) => {
      const path = `$.phases[${index}]`;
      if (!isRecord(phase)) {
        diagnostic(diagnostics, 'WORKFLOW_SPEC_PHASE', path, 'phase must be an object');
        return;
      }
      checkKeys(phase, ['id', 'title', 'detail'], ['id', 'title', 'detail'], path, diagnostics);
      const idOk = checkString(phase.id, `${path}.id`, diagnostics, { pattern: PHASE_ID_PATTERN });
      const titleOk = checkString(phase.title, `${path}.title`, diagnostics, {
        minLength: 1,
        maxLength: 200,
      });
      checkString(phase.detail, `${path}.detail`, diagnostics, { maxLength: 2000 });
      if (idOk && phaseIndex.has(phase.id as string)) {
        diagnostic(
          diagnostics,
          'WORKFLOW_SPEC_PHASE_DUPLICATE',
          `${path}.id`,
          'phase id must be unique',
        );
      }
      if (idOk) phaseIndex.set(phase.id as string, index);
      if (titleOk && phaseTitles.has(phase.title as string)) {
        diagnostic(
          diagnostics,
          'WORKFLOW_SPEC_PHASE_TITLE_DUPLICATE',
          `${path}.title`,
          'phase title must be unique',
        );
      }
      if (titleOk) phaseTitles.add(phase.title as string);
    });
  }

  const inputNames = new Set(Object.keys(isRecord(raw.inputs) ? raw.inputs : {}));
  validateInputDefinitions(raw.inputs, diagnostics);
  if (raw.outputSchema !== undefined && !isRecord(raw.outputSchema)) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_OUTPUT_SCHEMA',
      '$.outputSchema',
      'outputSchema must be an object',
    );
  }
  if (isRecord(raw.outputSchema)) {
    validateAuthoredSchemaBounds(raw.outputSchema, diagnostics);
    for (const issue of validateJsonSchemaKeywords(raw.outputSchema, '$.outputSchema')) {
      diagnostic(diagnostics, 'WORKFLOW_SPEC_OUTPUT_SCHEMA_KEYWORD', issue.path, issue.message);
    }
  }
  const validatedBudget = validateBudgetPolicy(raw.budgetPolicy, diagnostics);
  const toolCapabilities: WorkflowCapabilityDefinition[] = [];
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    diagnostic(diagnostics, 'WORKFLOW_SPEC_NODES', '$.nodes', 'nodes must be a non-empty array');
  } else {
    validateGraph(
      { nodes: raw.nodes },
      {
        path: '$',
        level: 0,
        inheritedVisible: new Set(),
        inputNames,
        scopeNames: new Set(),
        phaseIndex,
        globalNodeIds: new Set(),
        diagnostics,
        totalNodes: { value: 0 },
        totalEdges: { value: 0 },
        toolCapabilities,
      },
    );
  }

  if (diagnostics.length > 0) return { ok: false, diagnostics };

  const spec = JSON.parse(canonical) as WorkflowSpec;
  validateWorkflowDataBudget(spec, diagnostics);
  if (diagnostics.length > 0) return { ok: false, diagnostics };
  const permissions: WorkflowPermissions = {};
  let maxRisk: WorkflowSpecRisk = 'low';
  const sideEffects = new Set<string>();
  for (const capability of toolCapabilities) {
    mergePermissions(permissions, capability.permissions);
    for (const effect of capability.effects) sideEffects.add(effect);
    if (RISK_ORDER[capability.risk] > RISK_ORDER[maxRisk]) maxRisk = capability.risk;
  }
  const derived: WorkflowSpecDerivedPolicy = {
    permissions,
    sideEffects: [...sideEffects].sort(),
    risk: maxRisk,
    trustRequirement: sideEffects.size > 0 ? 'trusted' : 'untrusted',
  };
  const specDigest = hashWorkflowSpecCanonical(canonical);
  const capabilityCatalogDigest = workflowCapabilityCatalogDigest();
  const definitionLockDigest = computeDefinitionLockDigest({
    specDigest,
    compilerVersion: WORKFLOW_SPEC_COMPILER_VERSION,
    capabilityCatalogDigest,
  });
  const source = renderWorkflowSpecSource(
    spec,
    buildWorkflowSpecMeta(
      spec,
      derived,
      specDigest,
      WORKFLOW_SPEC_COMPILER_VERSION,
      capabilityCatalogDigest,
      definitionLockDigest,
    ),
  );
  const sourceMeasurement = measureWorkflowRunnerSource(source);
  if (
    sourceMeasurement.exceedsBytes ||
    Buffer.byteLength(source, 'utf8') > WORKFLOW_SPEC_MAX_SOURCE_BYTES
  ) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_SOURCE_TOO_LARGE',
      '$',
      'compiled workflow source exceeds the 4 MiB runner policy byte limit',
    );
    return { ok: false, diagnostics };
  }
  if (sourceMeasurement.exceedsTokens) {
    diagnostic(
      diagnostics,
      'WORKFLOW_SPEC_SOURCE_TOO_MANY_TOKENS',
      '$',
      `compiled workflow source exceeds the ${sourceMeasurement.tokenLimit} token runner policy limit`,
    );
    return { ok: false, diagnostics };
  }
  return {
    ok: true,
    diagnostics,
    spec,
    canonical,
    specDigest,
    derived,
  };
}
