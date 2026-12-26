import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeStaticMeta } from '../internal/workflow-file-loader.js';
import { executeDryRun } from '../execute.js';
import { loadWorkflow } from '../loader.js';
import { compileWorkflowSpec } from '../workflow-spec-compiler.js';
import { WorkflowAuthoringService } from '../workflow-authoring-service.js';
import { executeWorkflowSpec } from '../workflow-spec-executor.js';
import { validateJsonSchemaSubset } from '../workflow-json-schema.js';
import {
  firstJsonSchemaIssueIsolated,
  validateJsonSchemaSubsetIsolated,
} from '../workflow-json-schema-isolated.js';
import { validateWorkflowSpec } from '../workflow-spec-validator.js';
import type { WorkflowRuntime } from '../types.js';
import type { WorkflowSpec } from '../workflow-spec.js';

const roots: string[] = [];
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openslack-workflow-hardening-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function aggregateSpec(id = 'hardening-test'): WorkflowSpec {
  return {
    schema: 'openslack.workflow_spec.v1',
    id,
    version: '0.1.0',
    description: 'Hardening fixture.',
    phases: [{ id: 'phase-1', title: 'Main', detail: 'Main phase.' }],
    inputs: {},
    nodes: [
      {
        id: 'output',
        kind: 'aggregate',
        phase: 'phase-1',
        config: { fields: { value: { kind: 'literal', value: 'ok' } } },
      },
    ],
  } as WorkflowSpec;
}

function fakeRuntime(overrides: Partial<WorkflowRuntime> = {}): WorkflowRuntime {
  return {
    runId: 'run-hardening',
    mode: 'dry-run',
    budget: {},
    args: {},
    phase: () => undefined,
    log: () => undefined,
    agent: async () => null,
    parallel: async <T>(tasks: Array<() => Promise<T>>) => Promise.all(tasks.map((task) => task())),
    pipeline: async <T, R>(items: T[], fn: (item: T, index: number) => Promise<R>) =>
      Promise.all(items.map((item, index) => fn(item, index))),
    workflow: async () => null,
    openslack: {},
    ...overrides,
  } as unknown as WorkflowRuntime;
}

describe('WorkflowSpec hardening', () => {
  it('isolates catastrophic output schema regexes and enforces bounded schema inputs', async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 5);
    const started = Date.now();
    const issues = await validateJsonSchemaSubsetIsolated(
      { type: 'string', pattern: '^(a+)+$' },
      `${'a'.repeat(15_000)}!`,
      'output',
      { timeoutMs: 100 },
    );
    clearInterval(timer);
    expect(issues[0]?.message).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(2_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ticks).toBeGreaterThan(0);

    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['code'],
      properties: { code: { type: 'string', pattern: '^[a-z]{2}\\d{2}$' } },
    };
    for (const value of [{ code: 'ab12' }, { code: 'AB12' }, { code: 12 }]) {
      expect(await validateJsonSchemaSubsetIsolated(schema, value, 'output')).toEqual(
        validateJsonSchemaSubset(schema, value, 'output'),
      );
    }
    expect(await firstJsonSchemaIssueIsolated(schema, { code: 'ab12' }, 'output')).toBeUndefined();

    const oversizedValue = await validateJsonSchemaSubsetIsolated(
      { type: 'string', pattern: 'a' },
      'a'.repeat(16 * 1024 + 1),
      'output',
    );
    expect(oversizedValue[0]?.message).toContain('exceeds safe pattern validation length');

    const overlong = aggregateSpec('overlong-pattern');
    overlong.outputSchema = { type: 'string', pattern: 'a'.repeat(257) };
    expect(validateWorkflowSpec(overlong).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_OUTPUT_SCHEMA_PATTERN' }),
    );

    const bytes = aggregateSpec('large-schema');
    bytes.outputSchema = { type: 'object', description: 'x'.repeat(65 * 1024) } as never;
    expect(validateWorkflowSpec(bytes).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_OUTPUT_SCHEMA_LIMIT' }),
    );

    const deep = aggregateSpec('deep-schema');
    let nested: Record<string, unknown> = { type: 'string' };
    for (let index = 0; index < 34; index += 1) {
      nested = { type: 'object', properties: { child: nested } };
    }
    deep.outputSchema = nested as never;
    expect(validateWorkflowSpec(deep).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_OUTPUT_SCHEMA_LIMIT' }),
    );

    const many = aggregateSpec('many-schema-nodes');
    many.outputSchema = { anyOf: Array.from({ length: 4_100 }, () => ({ type: 'null' })) } as never;
    expect(validateWorkflowSpec(many).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_OUTPUT_SCHEMA_LIMIT' }),
    );
  });

  it('isolates concurrent pipeline item results while retaining outer-node reads', async () => {
    const spec = {
      schema: 'openslack.workflow_spec.v1',
      id: 'pipeline-isolation',
      version: '0.1.0',
      description: 'Concurrent pipeline result frames.',
      phases: [{ id: 'phase-1', title: 'Main', detail: 'Main.' }],
      inputs: {},
      nodes: [
        {
          id: 'seed',
          kind: 'aggregate',
          phase: 'phase-1',
          config: { fields: { value: { kind: 'literal', value: 'outer' } } },
        },
        {
          id: 'items',
          kind: 'pipeline',
          phase: 'phase-1',
          needs: ['seed'],
          config: {
            over: { kind: 'literal', value: ['a', 'b'] },
            as: 'item',
            maxConcurrency: 2,
            body: {
              nodes: [
                {
                  id: 'read',
                  kind: 'tool',
                  phase: 'phase-1',
                  config: {
                    capability: 'repo.read',
                    input: { path: { kind: 'scope', name: 'item' } },
                  },
                },
                {
                  id: 'diff',
                  kind: 'tool',
                  phase: 'phase-1',
                  needs: ['read'],
                  config: {
                    capability: 'repo.diff',
                    input: { path: { kind: 'scope', name: 'item' } },
                  },
                },
                {
                  id: 'collected',
                  kind: 'aggregate',
                  phase: 'phase-1',
                  needs: ['diff'],
                  config: {
                    fields: {
                      item: { kind: 'scope', name: 'item' },
                      fromRead: { kind: 'node', nodeId: 'read', path: ['data', 'content'] },
                      fromSeed: { kind: 'node', nodeId: 'seed', path: ['value'] },
                    },
                  },
                },
              ],
            },
          },
        },
      ],
    } as unknown as WorkflowSpec;
    expect(validateWorkflowSpec(spec).ok).toBe(true);
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const runtime = fakeRuntime({
      tool: async (capability: string, input: unknown) => {
        const path = (input as { path: string }).path;
        if (capability === 'repo.read') {
          await delay(path === 'a' ? 2 : 12);
          return {
            ok: true,
            data: { path, content: path.toUpperCase(), bytes: 1 },
            truncated: false,
          };
        }
        await delay(path === 'a' ? 30 : 5);
        return { ok: true, data: { path }, truncated: false };
      },
    });
    const result = await executeWorkflowSpec(runtime, spec, {});
    expect(result.output).toEqual([
      { item: 'a', fromRead: 'A', fromSeed: 'outer' },
      { item: 'b', fromRead: 'B', fromSeed: 'outer' },
    ]);
  });

  it('rejects unsupported subworkflow version pinning and pipeline index binding', () => {
    const subworkflow = {
      ...aggregateSpec('version-pin'),
      nodes: [
        {
          id: 'deploy',
          kind: 'subworkflow',
          phase: 'phase-1',
          config: { workflowId: 'deploy', workflowVersion: '1.0.0', inputs: {} },
        },
      ],
    };
    expect(validateWorkflowSpec(subworkflow).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_SUBWORKFLOW_VERSION_UNSUPPORTED' }),
    );
    const unversioned = structuredClone(subworkflow) as Record<string, unknown>;
    delete (unversioned.nodes as Array<{ config: Record<string, unknown> }>)[0]!.config
      .workflowVersion;
    expect(validateWorkflowSpec(unversioned).ok).toBe(true);

    const pipeline = {
      ...aggregateSpec('index-reserved'),
      nodes: [
        {
          id: 'items',
          kind: 'pipeline',
          phase: 'phase-1',
          config: {
            over: { kind: 'literal', value: [1] },
            as: 'index',
            body: {
              nodes: [
                {
                  id: 'body',
                  kind: 'aggregate',
                  phase: 'phase-1',
                  config: { fields: { value: { kind: 'scope', name: 'index' } } },
                },
              ],
            },
          },
        },
      ],
    };
    expect(validateWorkflowSpec(pipeline).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_SCOPE_RESERVED' }),
    );
  });

  it('rejects __proto__ maps and builds safe own fields for other names', async () => {
    const unsafe = JSON.parse(
      '{"schema":"openslack.workflow_spec.v1","id":"proto-test","version":"0.1.0","description":"x","phases":[{"id":"phase-1","title":"Main","detail":"Main."}],"inputs":{},"nodes":[{"id":"out","kind":"aggregate","phase":"phase-1","config":{"fields":{"__proto__":{"kind":"literal","value":{"polluted":true}}}}}]}',
    );
    expect(validateWorkflowSpec(unsafe).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_VALUE_KEY_FORBIDDEN' }),
    );
    const safe = structuredClone(aggregateSpec('proto-safe')) as WorkflowSpec;
    (safe.nodes[0] as { config: { fields: Record<string, unknown> } }).config.fields = {
      constructor: { kind: 'literal', value: 'ctor' },
      prototype: { kind: 'literal', value: 'proto' },
      normal: { kind: 'literal', value: 'ok' },
    };
    expect(validateWorkflowSpec(safe).ok).toBe(true);
    const result = await executeWorkflowSpec(fakeRuntime(), safe, {});
    expect(result.output).toEqual({ constructor: 'ctor', prototype: 'proto', normal: 'ok' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('compares objects independent of key order and keeps array order significant', async () => {
    const sameObject = {
      ...aggregateSpec('deep-equal'),
      nodes: [
        {
          id: 'tool',
          kind: 'tool',
          phase: 'phase-1',
          config: { capability: 'repo.diff', input: {} },
        },
        {
          id: 'choice',
          kind: 'branch',
          phase: 'phase-1',
          needs: ['tool'],
          config: {
            when: {
              op: 'equals',
              left: { kind: 'node', nodeId: 'tool' },
              right: {
                kind: 'literal',
                value: { truncated: false, data: { b: 2, a: 1 }, ok: true },
              },
            },
            then: {
              nodes: [
                {
                  id: 'then-node',
                  kind: 'aggregate',
                  phase: 'phase-1',
                  config: { fields: { value: { kind: 'literal', value: 'equal' } } },
                },
              ],
            },
            else: {
              nodes: [
                {
                  id: 'else-node',
                  kind: 'aggregate',
                  phase: 'phase-1',
                  config: { fields: { value: { kind: 'literal', value: 'different' } } },
                },
              ],
            },
          },
        },
      ],
    } as unknown as WorkflowSpec;
    expect(validateWorkflowSpec(sameObject).ok).toBe(true);
    const equalRuntime = fakeRuntime({
      tool: async () => ({ ok: true, data: { a: 1, b: 2 }, truncated: false }),
    });
    expect((await executeWorkflowSpec(equalRuntime, sameObject, {})).output).toEqual({
      value: 'equal',
    });
    const differentRuntime = fakeRuntime({
      tool: async () => ({ ok: true, data: { a: 1, b: 2 }, truncated: true }),
    });
    expect((await executeWorkflowSpec(differentRuntime, sameObject, {})).output).toEqual({
      value: 'different',
    });
    const arraySpec = {
      ...aggregateSpec('array-equal'),
      nodes: [
        {
          id: 'tool',
          kind: 'tool',
          phase: 'phase-1',
          config: { capability: 'repo.diff', input: {} },
        },
        {
          id: 'choice',
          kind: 'branch',
          phase: 'phase-1',
          needs: ['tool'],
          config: {
            when: {
              op: 'equals',
              left: { kind: 'node', nodeId: 'tool' },
              right: { kind: 'literal', value: [2, 1] },
            },
            then: {
              nodes: [
                {
                  id: 'same',
                  kind: 'aggregate',
                  phase: 'phase-1',
                  config: { fields: { value: { kind: 'literal', value: 'same' } } },
                },
              ],
            },
            else: {
              nodes: [
                {
                  id: 'other',
                  kind: 'aggregate',
                  phase: 'phase-1',
                  config: { fields: { value: { kind: 'literal', value: 'other' } } },
                },
              ],
            },
          },
        },
      ],
    } as unknown as WorkflowSpec;
    const arrayRuntime = fakeRuntime({ tool: async () => [1, 2] });
    expect((await executeWorkflowSpec(arrayRuntime, arraySpec, {})).output).toEqual({
      value: 'other',
    });
  });

  it('requires tokens for agent budgets and forwards the complete budget', async () => {
    const agentSpec = (budget: unknown): WorkflowSpec =>
      ({
        ...aggregateSpec('agent-budget'),
        nodes: [
          {
            id: 'agent',
            kind: 'agent',
            phase: 'phase-1',
            config: { prompt: ['hi'], budget },
          },
        ],
      }) as unknown as WorkflowSpec;
    expect(validateWorkflowSpec(agentSpec({ costUsd: 2 })).diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'WORKFLOW_SPEC_FIELD_REQUIRED',
        path: '$.nodes.agent.config.budget.tokens',
      }),
    );
    for (const budget of [{ tokens: 10, costUsd: 2 }, { tokens: 5 }]) {
      const spec = agentSpec(budget);
      expect(validateWorkflowSpec(spec).ok).toBe(true);
      let seen: unknown;
      const runtime = fakeRuntime({
        agent: (async (_prompt: string, options: Parameters<WorkflowRuntime['agent']>[1]) => {
          seen = options.budget;
          return 'done';
        }) as WorkflowRuntime['agent'],
      });
      await executeWorkflowSpec(runtime, spec, {});
      expect(seen).toEqual(budget);
    }
  });

  it('round-trips compiler metadata, prompts, and literals with escapes and line separators', async () => {
    const tricky = 'quote " slash \\ newline\n tab\t cr\r sep\u2028\u2029';
    const spec = {
      schema: 'openslack.workflow_spec.v1',
      id: 'escape-roundtrip',
      version: '0.1.0',
      description: tricky,
      phases: [{ id: 'phase-1', title: 'Main', detail: tricky }],
      inputs: {
        objective: { type: 'string', description: tricky, default: tricky },
      },
      nodes: [
        {
          id: 'agent',
          kind: 'agent',
          phase: 'phase-1',
          description: tricky,
          config: { prompt: [tricky, { kind: 'literal', value: tricky }] },
        },
        {
          id: 'out',
          kind: 'aggregate',
          phase: 'phase-1',
          needs: ['agent'],
          config: {
            fields: {
              literal: { kind: 'literal', value: { tricky } },
              agent: { kind: 'node', nodeId: 'agent' },
            },
          },
        },
      ],
    } as unknown as WorkflowSpec;
    expect(validateWorkflowSpec(spec).ok).toBe(true);
    const compiled = compileWorkflowSpec(spec);
    expect(compiled.source).not.toContain('\u2028');
    expect(compiled.source).not.toContain('\u2029');
    expect(analyzeStaticMeta(compiled.source).description).toBe(tricky);
    const root = tempRoot();
    const file = join(root, 'workflow.mjs');
    writeFileSync(file, compiled.source, 'utf8');
    const loaded = await loadWorkflow(file);
    expect(loaded.meta.description).toBe(tricky);
    expect(loaded.meta.inputs?.objective?.default).toBe(tricky);
    const dryRun = await executeDryRun(loaded, { manifest: loaded.meta, args: {}, rootDir: root });
    expect(dryRun.errors).toEqual([]);
    const service = new WorkflowAuthoringService({ rootDir: root });
    const draft = await service.createDraft({ spec });
    await service.publishDraft({ draftId: draft.draftId, expectedRevision: 1 });
    const published = await loadWorkflow(
      join(root, '.openslack', 'workflows', 'escape-roundtrip.mjs'),
    );
    expect(published.meta.description).toBe(tricky);
    expect(published.meta.inputs?.objective?.default).toBe(tricky);
  });

  it('aborts executor work when the supplied runtime deadline has expired', async () => {
    const spec = aggregateSpec('deadline');
    await expect(
      executeWorkflowSpec(fakeRuntime({ deadlineAtMs: Date.now() - 1 }), spec, {}),
    ).rejects.toThrow('WORKFLOW_SPEC_ABORTED');
    const controller = new AbortController();
    controller.abort();
    await expect(
      executeWorkflowSpec(fakeRuntime({ signal: controller.signal }), spec, {}),
    ).rejects.toThrow('WORKFLOW_SPEC_ABORTED');
  });

  it('validates pipeline bodies even when the scope name is not a string', () => {
    const spec = aggregateSpec('bad-pipeline-as');
    (spec as { nodes: unknown[] }).nodes = [
      {
        id: 'loop',
        kind: 'pipeline',
        phase: 'phase-1',
        config: {
          over: { kind: 'literal', value: [1] },
          as: 42,
          body: {
            nodes: [
              {
                id: 'bad-tool',
                kind: 'tool',
                phase: 'phase-1',
                config: { capability: 'not.a.real.capability', input: {} },
              },
            ],
          },
        },
      },
    ];
    const result = validateWorkflowSpec(spec);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_TYPE' }),
    );
    expect(result.diagnostics.some((entry) => entry.path.includes('.body'))).toBe(true);
  });

  it('rejects unsupported schema keywords while allowing a property literally named pattern', () => {
    const valid = aggregateSpec('pattern-property');
    valid.outputSchema = {
      type: 'object',
      properties: { pattern: { type: 'string', pattern: '^ok$' } },
    };
    expect(validateWorkflowSpec(valid).ok).toBe(true);
    const unsupported = aggregateSpec('unsupported-keyword');
    unsupported.outputSchema = { type: 'array', uniqueItems: true };
    expect(validateWorkflowSpec(unsupported).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_OUTPUT_SCHEMA_KEYWORD' }),
    );
  });

  it('treats exists on an absent optional input or path as false', async () => {
    const spec = aggregateSpec('exists-missing');
    (spec.inputs as Record<string, unknown>).maybe = { type: 'string' };
    (spec as { nodes: unknown[] }).nodes = [
      {
        id: 'choice',
        kind: 'branch',
        phase: 'phase-1',
        config: {
          when: { op: 'exists', value: { kind: 'input', name: 'maybe' } },
          then: {
            nodes: [
              {
                id: 'yes',
                kind: 'aggregate',
                phase: 'phase-1',
                config: { fields: { path: { kind: 'literal', value: 'then' } } },
              },
            ],
          },
          else: {
            nodes: [
              {
                id: 'no',
                kind: 'aggregate',
                phase: 'phase-1',
                config: { fields: { path: { kind: 'literal', value: 'else' } } },
              },
            ],
          },
        },
      },
    ];
    expect((await executeWorkflowSpec(fakeRuntime(), spec, {})).output).toEqual({ path: 'else' });
  });

  it('recomputes remaining time for each retry and never exceeds the deadline', async () => {
    const spec = aggregateSpec('retry-deadline');
    (spec as { nodes: unknown[] }).nodes = [
      {
        id: 'attempt',
        kind: 'tool',
        phase: 'phase-1',
        config: { capability: 'repo.diff', input: {}, timeoutMs: 5_000, maxAttempts: 3 },
      },
    ];
    const seen: Array<number | undefined> = [];
    const runtime = fakeRuntime({
      deadlineAtMs: Date.now() + 120,
      tool: async (_capability, _input, options) => {
        seen.push(options?.timeoutMs);
        await new Promise((resolve) => setTimeout(resolve, seen.length === 1 ? 50 : 90));
        throw new Error('retryable');
      },
    });
    await expect(executeWorkflowSpec(runtime, spec, {})).rejects.toThrow();
    expect(seen).toHaveLength(2);
    expect(seen[1]!).toBeLessThan(seen[0]!);
  });

  it('serializes concurrent validations through a warm worker and isolates aborted jobs', async () => {
    const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } };
    await validateJsonSchemaSubsetIsolated(schema, { ok: true }, 'warm');
    const concurrent = await Promise.all(
      Array.from({ length: 16 }, () =>
        validateJsonSchemaSubsetIsolated(schema, { ok: true }, 'parallel', { timeoutMs: 100 }),
      ),
    );
    expect(concurrent.every((issues) => issues.length === 0)).toBe(true);
    const controller = new AbortController();
    const pending = validateJsonSchemaSubsetIsolated(
      { type: 'string', pattern: '^(a+)+$' },
      `${'a'.repeat(15_000)}!`,
      'output',
      { timeoutMs: 1_000, signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 20);
    expect((await pending)[0]?.message).toContain('aborted');
    expect(
      await validateJsonSchemaSubsetIsolated(schema, { ok: true }, 'after-abort', {
        timeoutMs: 2_000,
      }),
    ).toEqual([]);
  });

  it('rejects malformed supported keyword values and accepts standard annotations', () => {
    const malformed: Array<Record<string, unknown>> = [
      { required: 'ok' },
      { type: 123 },
      { enum: 'x' },
      { additionalProperties: 'no' },
      { minLength: '3' },
      { items: 'string' },
      { allOf: [] },
    ];
    for (const [index, outputSchema] of malformed.entries()) {
      const spec = aggregateSpec(`malformed-keyword-${index}`);
      spec.outputSchema = outputSchema as never;
      expect(validateWorkflowSpec(spec).ok).toBe(false);
    }
    const annotated = aggregateSpec('annotated-schema');
    annotated.outputSchema = {
      type: 'object',
      $comment: 'annotation',
      properties: { pattern: { type: 'string', contentMediaType: 'text/plain' } },
    };
    expect(validateWorkflowSpec(annotated).ok).toBe(true);
    const agent = aggregateSpec('bad-agent-schema') as unknown as {
      nodes: Array<{ kind: string; config: Record<string, unknown> }>;
    };
    agent.nodes[0]!.kind = 'agent';
    agent.nodes[0]!.config = { prompt: ['ok'], schema: { type: 'object', uniqueItems: true } };
    expect(validateWorkflowSpec(agent).ok).toBe(false);
  });

  it('stops oversized dependency graphs without recursive stack overflow', () => {
    const spec = aggregateSpec('oversized-chain') as unknown as { nodes: unknown[] };
    spec.nodes = Array.from({ length: 10_000 }, (_, index) => ({
      id: `n${index}`,
      kind: 'aggregate',
      phase: 'phase-1',
      ...(index === 0 ? {} : { needs: [`n${index - 1}`] }),
      config: { fields: { value: { kind: 'literal', value: index } } },
    }));
    const started = Date.now();
    const result = validateWorkflowSpec(spec);
    expect(result.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result.diagnostics.some((entry) => entry.code === 'WORKFLOW_SPEC_NODE_LIMIT')).toBe(
      true,
    );
  });

  it('rejects non-finite executor deadlines directly', async () => {
    await expect(
      executeWorkflowSpec(
        fakeRuntime({ deadlineAtMs: Number.NaN }),
        aggregateSpec('nan-deadline'),
        {},
      ),
    ).rejects.toThrow('WORKFLOW_SPEC_DEADLINE_INVALID');
    await expect(
      executeWorkflowSpec(
        fakeRuntime({ deadlineAtMs: Number.POSITIVE_INFINITY }),
        aggregateSpec('inf-deadline'),
        {},
      ),
    ).rejects.toThrow('WORKFLOW_SPEC_DEADLINE_INVALID');
  });
});
