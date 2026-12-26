import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  WORKFLOW_AUTHORING_POSTGRES_SCHEMA_SQL,
  WorkflowAuthoringPostgresRepository,
} from '../workflow-authoring-postgres.js';
import { WorkflowAuthoringService } from '../workflow-authoring-service.js';
import type { WorkflowAuthoringDraft } from '../workflow-authoring-store.js';

const connectionString = process.env.OPENSLACK_TEST_POSTGRES_URL;
const describePostgres = connectionString === undefined ? describe.skip : describe;
const prefix = `scope-test-${randomUUID().slice(0, 8)}`;

function repoReadSpec() {
  return {
    schema: 'openslack.workflow_spec.v1',
    id: 'postgres-published-read',
    version: '0.1.0',
    description: 'Read one file from a read-only workspace.',
    phases: [{ id: 'read', title: 'Read', detail: 'Read one file.' }],
    inputs: {},
    nodes: [
      {
        id: 'read-file',
        kind: 'tool',
        phase: 'read',
        config: {
          capability: 'repo.read',
          input: { path: { kind: 'literal', value: 'sample.txt' } },
        },
      },
      {
        id: 'output',
        kind: 'aggregate',
        phase: 'read',
        needs: ['read-file'],
        config: {
          fields: {
            content: { kind: 'node', nodeId: 'read-file', path: ['data', 'content'] },
          },
        },
      },
    ],
  };
}

describe('WorkflowAuthoringPostgresRepository configuration', () => {
  it('rejects missing query capability and unsafe scope identifiers', () => {
    expect(
      () =>
        new WorkflowAuthoringPostgresRepository({
          pool: {} as never,
          scopeId: 'scope-test',
        }),
    ).toThrow('WORKFLOW_AUTHORING_POSTGRES_CONFIG_INVALID');
    expect(
      () =>
        new WorkflowAuthoringPostgresRepository({
          pool: { query: async () => ({ rows: [] }) } as never,
          scopeId: 'bad scope',
        }),
    ).toThrow('WORKFLOW_AUTHORING_POSTGRES_CONFIG_INVALID');
  });
});

describePostgres('WorkflowAuthoringPostgresRepository with real PostgreSQL', () => {
  const pool = new Pool({ connectionString, max: 4 });
  const scope = `${prefix}-a`;
  const otherScope = `${prefix}-b`;
  let repository: WorkflowAuthoringPostgresRepository;
  let otherRepository: WorkflowAuthoringPostgresRepository;
  let tick = 0;
  const baseTime = Date.parse('2026-08-15T00:00:00.000Z');
  const now = () => new Date(baseTime + tick++ * 1000);

  beforeAll(async () => {
    await pool.query(WORKFLOW_AUTHORING_POSTGRES_SCHEMA_SQL);
    await pool.query(WORKFLOW_AUTHORING_POSTGRES_SCHEMA_SQL);
    repository = new WorkflowAuthoringPostgresRepository({ pool, scopeId: scope, now });
    otherRepository = new WorkflowAuthoringPostgresRepository({
      pool,
      scopeId: otherScope,
      now,
    });
  });

  afterAll(async () => {
    await pool.query(
      'DELETE FROM workflow_authoring_published_definitions WHERE scope_id = $1 OR scope_id = $2',
      [scope, otherScope],
    );
    await pool.query('DELETE FROM workflow_authoring_drafts WHERE scope_id = $1 OR scope_id = $2', [
      scope,
      otherScope,
    ]);
    await pool.end();
  });

  it('creates, reads and updates JSONB drafts with durable timestamps and prompt preservation', async () => {
    const created = await repository.create({
      spec: { name: 'postgres-draft', phases: [{ title: 'Run' }], nested: { enabled: true } },
      prompt: 'initial prompt',
      provenance: { source: 'agent', agentId: 'agent-1', model: 'fixture-model' },
    });
    expect(created).toMatchObject({
      revision: 1,
      prompt: 'initial prompt',
      provenance: { source: 'agent', agentId: 'agent-1' },
      createdAt: '2026-08-15T00:00:00.000Z',
      updatedAt: '2026-08-15T00:00:00.000Z',
    });
    expect(await repository.get(created.draftId)).toEqual(created);

    const updated = await repository.update({
      draftId: created.draftId,
      expectedRevision: 1,
      spec: { name: 'postgres-draft', phases: [{ title: 'Updated' }] },
    });
    expect(updated).toMatchObject({
      draftId: created.draftId,
      revision: 2,
      prompt: 'initial prompt',
      createdAt: created.createdAt,
    });
    expect(updated.updatedAt).not.toBe(created.updatedAt);
    expect(updated.spec).toEqual({ name: 'postgres-draft', phases: [{ title: 'Updated' }] });

    const prompted = await repository.update({
      draftId: created.draftId,
      expectedRevision: 2,
      spec: { name: 'postgres-draft', phases: [{ title: 'Final' }] },
      prompt: 'changed prompt',
    });
    expect(prompted).toMatchObject({ revision: 3, prompt: 'changed prompt' });
    expect(await repository.get(created.draftId)).toEqual(prompted);

    const row = await pool.query<{ readonly scope_id: string; readonly revision: string }>(
      'SELECT scope_id, revision::text AS revision FROM workflow_authoring_drafts WHERE draft_id = $1 AND scope_id = $2',
      [created.draftId, scope],
    );
    expect(row.rows).toEqual([{ scope_id: scope, revision: '3' }]);
  });

  it('isolates scopes, reports missing drafts and enforces optimistic revision CAS under races', async () => {
    const created = await repository.create({
      spec: { name: 'concurrent-draft' },
      provenance: { source: 'cli' },
    });
    await expect(otherRepository.get(created.draftId)).rejects.toThrow('WORKFLOW_DRAFT_NOT_FOUND');
    await expect(
      otherRepository.update({
        draftId: created.draftId,
        expectedRevision: 1,
        spec: { name: 'cross-scope' },
      }),
    ).rejects.toThrow('WORKFLOW_DRAFT_NOT_FOUND');
    await expect(repository.get('draft-does-not-exist')).rejects.toThrow(
      'WORKFLOW_DRAFT_NOT_FOUND',
    );
    await expect(
      repository.update({
        draftId: 'draft-does-not-exist',
        expectedRevision: 1,
        spec: { name: 'missing' },
      }),
    ).rejects.toThrow('WORKFLOW_DRAFT_NOT_FOUND');

    const first = new WorkflowAuthoringPostgresRepository({ pool, scopeId: scope, now });
    const second = new WorkflowAuthoringPostgresRepository({ pool, scopeId: scope, now });
    const outcomes = await Promise.allSettled([
      first.update({
        draftId: created.draftId,
        expectedRevision: 1,
        spec: { name: 'winner-a' },
      }),
      second.update({
        draftId: created.draftId,
        expectedRevision: 1,
        spec: { name: 'winner-b' },
      }),
    ]);
    const fulfilled = outcomes.filter(
      (outcome): outcome is PromiseFulfilledResult<WorkflowAuthoringDraft> =>
        outcome.status === 'fulfilled',
    );
    const rejected = outcomes.filter(
      (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0]!.value.revision).toBe(2);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toContain('WORKFLOW_DRAFT_REVISION_CONFLICT');
    expect(String(rejected[0]!.reason)).toContain('expected 1, current 2');
    expect((await repository.get(created.draftId)).revision).toBe(2);
  });

  it('publishes immutable artifacts durably, idempotently and without cross-scope visibility', async () => {
    const service = new WorkflowAuthoringService({
      rootDir: '/nonexistent-read-only-workspace',
      repository,
      now,
    });
    const otherService = new WorkflowAuthoringService({
      rootDir: '/nonexistent-read-only-workspace',
      repository: otherRepository,
      now,
    });
    const draft = await service.createDraft({ prompt: 'publish from PostgreSQL' });
    await service.updateDraft({
      draftId: draft.draftId,
      expectedRevision: 1,
      spec: repoReadSpec(),
    });
    const published = await service.publishDraft({
      draftId: draft.draftId,
      expectedRevision: 2,
    });
    expect(published).toMatchObject({
      workflowId: 'postgres-published-read',
      version: '0.1.0',
      storage: 'postgres',
      specPath: 'workflow-artifact://published/postgres-published-read/0.1.0/spec.json',
      modulePath: 'workflow-artifact://published/postgres-published-read/0.1.0/module.mjs',
    });
    expect(Date.parse(published.createdAt ?? '')).toBeGreaterThanOrEqual(baseTime);
    expect(published.specDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(published.sourceHash).toMatch(/^[0-9a-f]{64}$/);
    const stored = await repository.getPublishedArtifact('postgres-published-read');
    expect(stored).toMatchObject({
      schema: 'openslack.workflow_authoring_published.v1',
      workflowId: published.workflowId,
      version: published.version,
      specDigest: published.specDigest,
      definitionLockDigest: published.definitionLockDigest,
      sourceHash: published.sourceHash,
      createdAt: published.createdAt,
    });
    expect(stored?.specContent).toContain('"id": "postgres-published-read"');
    expect(stored?.moduleContent).toContain('Deterministic OpenSlack WorkflowSpec v1 artifact');
    const repeated = await service.publishDraft({
      draftId: draft.draftId,
      expectedRevision: 2,
    });
    expect(repeated).toEqual(published);
    expect(await otherRepository.getPublishedArtifact('postgres-published-read')).toBeUndefined();
    await expect(
      otherService.publishDraft({ draftId: draft.draftId, expectedRevision: 2 }),
    ).rejects.toThrow('WORKFLOW_DRAFT_NOT_FOUND');

    const modified = repoReadSpec();
    modified.description = 'Changed compiled content under the same workflow id.';
    await service.updateDraft({
      draftId: draft.draftId,
      expectedRevision: 2,
      spec: modified,
    });
    await expect(
      service.publishDraft({ draftId: draft.draftId, expectedRevision: 3 }),
    ).rejects.toThrow('WORKFLOW_PUBLISH_CONFLICT');
    expect((await repository.getPublishedArtifact('postgres-published-read'))?.specContent).toBe(
      stored?.specContent,
    );
  });
});
