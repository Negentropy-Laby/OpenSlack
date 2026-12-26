import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkflowAuthoringService } from '../workflow-authoring-service.js';

function repoReadSpec() {
  return {
    schema: 'openslack.workflow_spec.v1',
    id: 'read-only-workspace-dry-run',
    version: '0.1.0',
    description: 'Read a repository file from a read-only workspace mount.',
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

describe('workflow authoring dry-run scratch isolation', () => {
  it('runs a draft against a read-only workspace without writing inside it', async () => {
    const base = mkdtempSync(join(tmpdir(), 'openslack-authoring-scratch-'));
    const workspace = join(base, 'workspace');
    const scratch = join(base, 'scratch');
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'sample.txt'), 'remote dry-run content\n');
    const service = new WorkflowAuthoringService({ rootDir: workspace, scratchDir: scratch });
    try {
      const draft = await service.createDraft({ prompt: 'read one file' });
      const updated = await service.updateDraft({
        draftId: draft.draftId,
        expectedRevision: 1,
        spec: repoReadSpec(),
      });
      expect(updated.validation.ok).toBe(true);
      chmodSync(workspace, 0o555);
      const report = await service.dryRunDraft(draft.draftId);
      expect(report.ok).toBe(true);
      expect((report.result as { result?: { output?: unknown } }).result?.output).toEqual({
        content: 'remote dry-run content\n',
      });
      expect(existsSync(join(workspace, '.openslack.local', 'workflows', 'authoring', 'tmp'))).toBe(
        false,
      );
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      chmodSync(workspace, 0o700);
      rmSync(base, { recursive: true, force: true });
    }
  });
});
