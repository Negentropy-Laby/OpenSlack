import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntime } from '../runtime.js';
import { compileWorkflowSpec } from '../workflow-spec-compiler.js';
import { WorkflowAuthoringService } from '../workflow-authoring-service.js';
import { listWorkflowDefinitions } from '../workflow-definition-catalog.js';
import { validateWorkflowSpec } from '../workflow-spec-validator.js';
import { validateJsonSchemaSubset } from '../workflow-json-schema.js';

const tempRoots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openslack-workflow-spec-'));
  tempRoots.push(root);
  return root;
}

function repoReadSpec(id = 'repo-read-test') {
  return {
    schema: 'openslack.workflow_spec.v1',
    id,
    version: '0.1.0',
    description: 'Read a file and return its content.',
    phases: [{ id: 'read-phase', title: 'Read', detail: 'Read one repository file.' }],
    inputs: {},
    nodes: [
      {
        id: 'read-file',
        kind: 'tool',
        phase: 'read-phase',
        config: {
          capability: 'repo.read',
          input: { path: { kind: 'literal', value: 'sample.txt' } },
        },
      },
      {
        id: 'output',
        kind: 'aggregate',
        phase: 'read-phase',
        needs: ['read-file'],
        config: {
          fields: {
            content: { kind: 'node', nodeId: 'read-file', path: ['data', 'content'] },
          },
        },
      },
    ],
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['content'],
      properties: { content: { type: 'string' } },
    },
  };
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('WorkflowSpec v1', () => {
  it('validates and deterministically compiles a spec without arbitrary source imports', () => {
    const spec = repoReadSpec();
    const validation = validateWorkflowSpec(spec);
    expect(validation.ok).toBe(true);
    expect(validation.specDigest).toMatch(/^sha256:/);
    expect(validation.derived?.permissions).toEqual({ filesystem: ['read'] });
    expect(validation.derived?.sideEffects).toEqual([]);

    const first = compileWorkflowSpec(spec);
    const second = compileWorkflowSpec(spec);
    expect(first.source).toBe(second.source);
    expect(first.definitionLockDigest).toBe(second.definitionLockDigest);
    expect(first.meta.workflowSpec?.definitionLockDigest).toBe(first.definitionLockDigest);
    expect(first.source).toContain('export const meta =');
    expect(first.source).not.toMatch(/\b(?:import|require|eval|Function|process)\b/u);
  });

  it('rejects caller-supplied permissions, unknown capabilities, and unbounded loops', () => {
    const withPermissions = { ...repoReadSpec(), permissions: { github: ['merge'] } };
    expect(validateWorkflowSpec(withPermissions).ok).toBe(false);

    const unknownCapability = repoReadSpec();
    (unknownCapability.nodes[0] as { config: { capability: string } }).config.capability =
      'shell.arbitrary';
    expect(validateWorkflowSpec(unknownCapability).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_CAPABILITY_UNKNOWN' }),
    );

    const loopSpec = {
      schema: 'openslack.workflow_spec.v1',
      id: 'loop-test',
      version: '0.1.0',
      description: 'Bounded loop.',
      phases: [{ id: 'loop-phase', title: 'Loop', detail: 'Loop.' }],
      inputs: {},
      nodes: [
        {
          id: 'loop',
          kind: 'bounded_loop',
          phase: 'loop-phase',
          config: {
            maxIterations: 1000,
            until: { op: 'truthy', value: { kind: 'scope', name: 'last' } },
            body: {
              nodes: [
                {
                  id: 'body',
                  kind: 'aggregate',
                  phase: 'loop-phase',
                  config: { fields: { value: { kind: 'literal', value: true } } },
                },
              ],
            },
          },
        },
      ],
    };
    expect(validateWorkflowSpec(loopSpec).diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'WORKFLOW_SPEC_INTEGER',
        path: '$.nodes.loop.config.maxIterations',
      }),
    );
  });

  it('executes a read-only capability in dry-run through ctx.runSpec', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'sample.txt'), 'hello workflow spec\n', 'utf8');
    const compiled = compileWorkflowSpec(repoReadSpec());
    const runtime = createRuntime({
      runId: 'run-spec-test',
      mode: 'dry-run',
      manifest: compiled.meta,
      args: {},
      rootDir: root,
      permissions: {
        declared: compiled.meta.permissions ?? {},
        granted: compiled.meta.permissions ?? {},
        trustLevel: 'trusted',
      },
    });
    const result = await runtime.runSpec?.(compiled.spec, {});
    expect(result).toEqual({ status: 'completed', output: { content: 'hello workflow spec\n' } });
  });

  it('executes branch, bounded loop, pipeline, parallel, and checkpoint nodes', async () => {
    const spec = {
      schema: 'openslack.workflow_spec.v1',
      id: 'composite-spec',
      version: '0.1.0',
      description: 'Exercise all composite node kinds.',
      phases: [{ id: 'main', title: 'Main', detail: 'Run composite nodes.' }],
      inputs: {},
      nodes: [
        {
          id: 'gate',
          kind: 'branch',
          phase: 'main',
          config: {
            when: {
              op: 'equals',
              left: { kind: 'literal', value: true },
              right: { kind: 'literal', value: true },
            },
            then: {
              nodes: [
                {
                  id: 'then-value',
                  kind: 'aggregate',
                  phase: 'main',
                  config: { fields: { kind: { kind: 'literal', value: 'then' } } },
                },
              ],
            },
            else: {
              nodes: [
                {
                  id: 'else-value',
                  kind: 'aggregate',
                  phase: 'main',
                  config: { fields: { kind: { kind: 'literal', value: 'else' } } },
                },
              ],
            },
          },
        },
        {
          id: 'loop',
          kind: 'bounded_loop',
          phase: 'main',
          config: {
            maxIterations: 3,
            until: { op: 'truthy', value: { kind: 'scope', name: 'last', path: ['ok'] } },
            body: {
              nodes: [
                {
                  id: 'loop-body',
                  kind: 'aggregate',
                  phase: 'main',
                  config: {
                    fields: {
                      ok: { kind: 'literal', value: true },
                      iteration: { kind: 'scope', name: 'iteration' },
                    },
                  },
                },
              ],
            },
          },
        },
        {
          id: 'pipeline',
          kind: 'pipeline',
          phase: 'main',
          config: {
            over: { kind: 'literal', value: [10, 20] },
            as: 'item',
            maxConcurrency: 2,
            body: {
              nodes: [
                {
                  id: 'pipeline-body',
                  kind: 'aggregate',
                  phase: 'main',
                  config: {
                    fields: {
                      item: { kind: 'scope', name: 'item' },
                      index: { kind: 'scope', name: 'index' },
                    },
                  },
                },
              ],
            },
          },
        },
        {
          id: 'parallel',
          kind: 'parallel',
          phase: 'main',
          config: {
            maxConcurrency: 2,
            branches: [
              {
                nodes: [
                  {
                    id: 'branch-a',
                    kind: 'aggregate',
                    phase: 'main',
                    config: { fields: { kind: { kind: 'literal', value: 'a' } } },
                  },
                ],
              },
              {
                nodes: [
                  {
                    id: 'branch-b',
                    kind: 'aggregate',
                    phase: 'main',
                    config: { fields: { kind: { kind: 'literal', value: 'b' } } },
                  },
                ],
              },
            ],
          },
        },
        {
          id: 'checkpoint',
          kind: 'checkpoint',
          phase: 'main',
          needs: ['gate'],
          config: {
            name: 'gate-copy',
            data: { branch: { kind: 'node', nodeId: 'gate' } },
          },
        },
        {
          id: 'output',
          kind: 'aggregate',
          phase: 'main',
          needs: ['gate', 'loop', 'pipeline', 'parallel', 'checkpoint'],
          config: {
            fields: {
              branch: { kind: 'node', nodeId: 'gate' },
              loop: { kind: 'node', nodeId: 'loop' },
              pipeline: { kind: 'node', nodeId: 'pipeline' },
              parallel: { kind: 'node', nodeId: 'parallel' },
              checkpoint: { kind: 'node', nodeId: 'checkpoint' },
            },
          },
        },
      ],
    };
    expect(validateWorkflowSpec(spec).ok).toBe(true);
    const compiled = compileWorkflowSpec(spec);
    const runtime = createRuntime({
      runId: 'run-composite-test',
      mode: 'dry-run',
      manifest: compiled.meta,
      args: {},
    });
    const result = await runtime.runSpec?.(compiled.spec, {});
    expect(result).toMatchObject({
      status: 'completed',
      output: {
        branch: { kind: 'then' },
        loop: { iterations: 1, completed: true, result: { ok: true, iteration: 0 } },
        pipeline: [
          { item: 10, index: 0 },
          { item: 20, index: 1 },
        ],
        parallel: [{ kind: 'a' }, { kind: 'b' }],
        checkpoint: { data: { branch: { kind: 'then' } }, checkpoint: null },
      },
    });
  });

  it('supports authoring validate, preview, dry-run, publish, and catalog verification', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'sample.txt'), 'published content\n', 'utf8');
    const service = new WorkflowAuthoringService({ rootDir: root });
    const draft = await service.createDraft({
      prompt: 'read one file',
      provenance: { source: 'agent', agentId: 'codex_runtime_source-repair', runId: 'RUN-1' },
    });
    expect(draft.revision).toBe(1);
    const updated = await service.updateDraft({
      draftId: draft.draftId,
      expectedRevision: 1,
      spec: repoReadSpec('agent-read-file'),
    });
    expect(updated.validation.ok).toBe(true);
    expect(updated.draft.revision).toBe(2);

    const preview = await service.previewDraft(draft.draftId);
    expect(preview.ok).toBe(true);
    expect(preview.preview?.preview).toBe(true);

    const dryRun = await service.dryRunDraft(draft.draftId);
    expect(dryRun.ok).toBe(true);
    expect((dryRun.result as { result?: { output?: unknown } }).result?.output).toEqual({
      content: 'published content\n',
    });

    const published = await service.publishDraft({
      draftId: draft.draftId,
      expectedRevision: 2,
    });
    expect(published.workflowId).toBe('agent-read-file');
    expect(published.definitionLockDigest).toMatch(/^sha256:/);
    const catalog = await listWorkflowDefinitions(root);
    expect(catalog).toContainEqual(
      expect.objectContaining({
        workflowId: 'agent-read-file',
        status: 'valid',
        definitionLockDigest: published.definitionLockDigest,
      }),
    );
  });

  it('validates JSON Schema output subsets and rejects invalid payloads', () => {
    expect(
      validateJsonSchemaSubset(
        { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
        { ok: true },
      ),
    ).toEqual([]);
    expect(
      validateJsonSchemaSubset(
        { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
        { ok: 'yes' },
      )[0]?.message,
    ).toContain('expected type boolean');
  });

  it('rejects cycles, unknown node kinds, and non-upstream references', () => {
    const cycle = {
      ...repoReadSpec('cycle-test'),
      nodes: [
        {
          id: 'first',
          kind: 'aggregate',
          phase: 'read-phase',
          needs: ['second'],
          config: { fields: { value: { kind: 'literal', value: 1 } } },
        },
        {
          id: 'second',
          kind: 'aggregate',
          phase: 'read-phase',
          needs: ['first'],
          config: { fields: { value: { kind: 'literal', value: 2 } } },
        },
      ],
    };
    expect(validateWorkflowSpec(cycle).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_GRAPH_CYCLE' }),
    );

    const unknownKind = {
      ...repoReadSpec('unknown-kind'),
      nodes: [
        {
          id: 'mystery',
          kind: 'shell',
          phase: 'read-phase',
          config: { command: 'rm -rf' },
        },
      ],
    };
    expect(validateWorkflowSpec(unknownKind).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_NODE_KIND' }),
    );

    const forwardReference = {
      ...repoReadSpec('forward-ref'),
      nodes: [
        {
          id: 'output',
          kind: 'aggregate',
          phase: 'read-phase',
          config: {
            fields: {
              later: { kind: 'node', nodeId: 'read-file', path: ['data', 'content'] },
            },
          },
        },
        {
          id: 'read-file',
          kind: 'tool',
          phase: 'read-phase',
          needs: ['output'],
          config: {
            capability: 'repo.read',
            input: { path: { kind: 'literal', value: 'sample.txt' } },
          },
        },
      ],
    };
    const forwardDiagnostics = validateWorkflowSpec(forwardReference).diagnostics;
    expect(forwardDiagnostics).toContainEqual(
      expect.objectContaining({ code: 'WORKFLOW_SPEC_NODE_REFERENCE' }),
    );
  });

  it('blocks path traversal capabilities and invalid output schemas at execution time', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'sample.txt'), 'safe\n', 'utf8');
    const traversal = repoReadSpec('traversal-spec');
    (
      traversal.nodes[0] as { config: { input: { path: { value: string } } } }
    ).config.input.path.value = '../outside.txt';
    const traversalCompiled = compileWorkflowSpec(traversal);
    const runtime = createRuntime({
      runId: 'run-traversal-test',
      mode: 'dry-run',
      manifest: traversalCompiled.meta,
      args: {},
      rootDir: root,
      permissions: {
        declared: traversalCompiled.meta.permissions ?? {},
        granted: traversalCompiled.meta.permissions ?? {},
        trustLevel: 'trusted',
      },
    });
    await expect(runtime.runSpec?.(traversalCompiled.spec, {})).rejects.toThrow();
    await expect(runtime.tool?.('repo.apply_patch', {})).rejects.toThrow(
      /WORKFLOW_CAPABILITY_UNKNOWN/u,
    );

    const badOutput = {
      ...repoReadSpec('bad-output-schema'),
      outputSchema: {
        type: 'object',
        required: ['content'],
        properties: { content: { type: 'number' } },
      },
    };
    const badCompiled = compileWorkflowSpec(badOutput);
    const badRuntime = createRuntime({
      runId: 'run-output-schema-test',
      mode: 'dry-run',
      manifest: badCompiled.meta,
      args: {},
      rootDir: root,
      permissions: {
        declared: badCompiled.meta.permissions ?? {},
        granted: badCompiled.meta.permissions ?? {},
        trustLevel: 'trusted',
      },
    });
    await expect(badRuntime.runSpec?.(badCompiled.spec, {})).rejects.toThrow(
      /WORKFLOW_SPEC_OUTPUT_INVALID/u,
    );
  });

  it('keeps the checked-in contract manifest locked to exact schema and golden bytes', () => {
    const directory = fileURLToPath(new URL('../../contracts/workflow-spec/v1/', import.meta.url));
    const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as {
      artifacts: Record<string, { sha256: string; bytes: number }>;
    };
    for (const [name, expected] of Object.entries(manifest.artifacts)) {
      const bytes = readFileSync(join(directory, name));
      expect(bytes.byteLength).toBe(expected.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(expected.sha256);
    }
  });
});
