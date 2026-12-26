import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkflowAuthoringService } from '../workflow-authoring-service.js';
import { WorkflowAuthoringStore } from '../workflow-authoring-store.js';
import { loadWorkflow } from '../loader.js';

const roots: string[] = [];
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openslack-authoring-concurrency-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function spec(workflowId: string, description: string) {
  return {
    schema: 'openslack.workflow_spec.v1',
    id: workflowId,
    version: '0.1.0',
    description,
    phases: [{ id: 'phase-1', title: 'Main', detail: 'Main.' }],
    inputs: {},
    nodes: [
      {
        id: 'output',
        kind: 'aggregate',
        phase: 'phase-1',
        config: { fields: { value: { kind: 'literal', value: description } } },
      },
    ],
  };
}

describe('workflow authoring local concurrency', () => {
  it('allows only one different concurrent local publish and keeps spec/module paired', async () => {
    const root = tempRoot();
    const first = new WorkflowAuthoringService({ rootDir: root });
    const second = new WorkflowAuthoringService({ rootDir: root });
    const draftA = await first.createDraft({ spec: spec('publish-race', 'publisher A') });
    const draftB = await second.createDraft({ spec: spec('publish-race', 'publisher B') });
    const outcomes = await Promise.allSettled([
      first.publishDraft({ draftId: draftA.draftId, expectedRevision: 1 }),
      second.publishDraft({ draftId: draftB.draftId, expectedRevision: 1 }),
    ]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toContain('WORKFLOW_PUBLISH_CONFLICT');
    const specPath = join(root, '.openslack', 'workflows', 'publish-race.spec.json');
    const modulePath = join(root, '.openslack', 'workflows', 'publish-race.mjs');
    const finalSpec = JSON.parse(readFileSync(specPath, 'utf8')) as { description: string };
    const loaded = await loadWorkflow(modulePath);
    expect(loaded.meta.description).toBe(finalSpec.description);
    expect(['publisher A', 'publisher B']).toContain(finalSpec.description);
  });

  it('treats identical concurrent publication as idempotent', async () => {
    const root = tempRoot();
    const first = new WorkflowAuthoringService({ rootDir: root });
    const second = new WorkflowAuthoringService({ rootDir: root });
    const draft = await first.createDraft({ spec: spec('publish-same', 'same content') });
    const outcomes = await Promise.all([
      first.publishDraft({ draftId: draft.draftId, expectedRevision: 1 }),
      second.publishDraft({ draftId: draft.draftId, expectedRevision: 1 }),
    ]);
    expect(outcomes.map((outcome) => outcome.workflowId)).toEqual(['publish-same', 'publish-same']);
  });

  it('refuses a partial existing publication without creating or deleting the other half', async () => {
    const root = tempRoot();
    const service = new WorkflowAuthoringService({ rootDir: root });
    const draft = await service.createDraft({ spec: spec('partial-publish', 'complete') });
    const workflowsDir = join(root, '.openslack', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    const modulePath = join(workflowsDir, 'partial-publish.mjs');
    const specPath = join(workflowsDir, 'partial-publish.spec.json');
    writeFileSync(modulePath, 'existing-module-content', 'utf8');
    await expect(
      service.publishDraft({ draftId: draft.draftId, expectedRevision: 1 }),
    ).rejects.toThrow('WORKFLOW_PUBLISH_CONFLICT');
    expect(existsSync(specPath)).toBe(false);
    expect(readFileSync(modulePath, 'utf8')).toBe('existing-module-content');
  });

  it('enforces optimistic revision CAS across independent store instances', async () => {
    const root = tempRoot();
    const first = new WorkflowAuthoringStore({ rootDir: root });
    const second = new WorkflowAuthoringStore({ rootDir: root });
    const draft = await first.create({
      spec: spec('cas-draft', 'initial'),
      provenance: { source: 'cli' },
    });
    const outcomes = await Promise.allSettled([
      first.update({
        draftId: draft.draftId,
        expectedRevision: 1,
        spec: spec('cas-draft', 'first update'),
      }),
      second.update({
        draftId: draft.draftId,
        expectedRevision: 1,
        spec: spec('cas-draft', 'second update'),
      }),
    ]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toContain('WORKFLOW_DRAFT_REVISION_CONFLICT');
    const finalDraft = await first.get(draft.draftId);
    expect(finalDraft.revision).toBe(2);
    const winner = fulfilled[0] as PromiseFulfilledResult<
      Awaited<ReturnType<WorkflowAuthoringStore['update']>>
    >;
    expect(finalDraft.spec).toEqual(winner.value.spec);
  });

  it('retries create collisions with a fresh draft id and path', async () => {
    const root = tempRoot();
    const draftsDir = join(root, '.openslack.local', 'workflows', 'authoring', 'drafts');
    mkdirSync(draftsDir, { recursive: true, mode: 0o700 });
    const collidingId = '11111111-1111-4111-8111-111111111111';
    const freshId = '22222222-2222-4222-8222-222222222222';
    writeFileSync(join(draftsDir, `draft-${collidingId}.json`), '{"existing":true}\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    const ids = [collidingId, freshId];
    const store = new WorkflowAuthoringStore({
      rootDir: root,
      generateDraftId: () => ids.shift()!,
    });
    const created = await store.create({
      spec: spec('collision', 'second path'),
      provenance: { source: 'cli' },
    });
    expect(created.draftId).toBe(`draft-${freshId}`);
    expect(existsSync(join(draftsDir, `draft-${freshId}.json`))).toBe(true);
    expect((await store.get(created.draftId)).spec).toEqual(spec('collision', 'second path'));
  });

  it('aborts an already-cancelled dry-run without leaving a scratch directory', async () => {
    const root = tempRoot();
    const scratchDir = join(root, 'scratch');
    mkdirSync(scratchDir, { recursive: true });
    const service = new WorkflowAuthoringService({ rootDir: root, scratchDir });
    const draft = await service.createDraft({ spec: spec('cancel-dryrun', 'cancel') });
    const controller = new AbortController();
    controller.abort();
    await expect(
      service.dryRunDraft(draft.draftId, {}, { signal: controller.signal }),
    ).rejects.toThrow('WORKFLOW_AUTHORING_ABORTED');
    expect(readdirSync(scratchDir)).toEqual([]);
  });
});
