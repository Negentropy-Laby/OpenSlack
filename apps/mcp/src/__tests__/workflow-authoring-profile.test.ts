import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OPENSLACK_READ_TOOL_NAMES,
  OPENSLACK_WORKFLOW_AUTHORING_COMPOSITION,
  OPENSLACK_WORKFLOW_AUTHORING_TOOL_NAMES,
  validateOpenSlackMcpResultV2,
} from '@openslack/qoder-adapter';
import { createOpenSlackMcpContext } from '../context.js';
import { OpenSlackMcpCore } from '../core.js';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openslack-mcp-authoring-'));
  roots.push(root);
  return root;
}

function repoReadSpec() {
  return {
    schema: 'openslack.workflow_spec.v1',
    id: 'mcp-read-file',
    version: '0.1.0',
    description: 'Read one file through a validated capability node.',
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

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('workflow-authoring MCP profile', () => {
  it('exposes exactly 12 read tools plus 9 authoring tools and never exposes trust or execution bypass', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'sample.txt'), 'mcp authored content\n', 'utf8');
    const context = createOpenSlackMcpContext({
      workspaceRoot: root,
      operator: Object.freeze({}) as never,
      workflowAuthoringPrincipal: 'agent-authoring-test',
    });
    const core = new OpenSlackMcpCore(context);
    const names = core.listTools().map((tool) => tool.name);
    expect(names).toEqual([
      ...OPENSLACK_READ_TOOL_NAMES,
      ...OPENSLACK_WORKFLOW_AUTHORING_TOOL_NAMES,
    ]);
    expect(names).toHaveLength(OPENSLACK_WORKFLOW_AUTHORING_COMPOSITION.profileTotal);

    const tools = await core.callTool('openslack_list_workflow_capabilities');
    expect(tools.isError).toBe(false);
    expect(validateOpenSlackMcpResultV2(tools.structuredContent)).toBe(true);
    const capabilities = (tools.structuredContent.data as { capabilities: unknown[] }).capabilities;
    expect(capabilities).toHaveLength(5);

    const created = await core.callTool('openslack_create_workflow_draft', {
      prompt: 'read one file',
    });
    expect(created.isError).toBe(false);
    const draft = created.structuredContent.data as { draftId: string; revision: number };
    expect(draft.revision).toBe(1);

    const updated = await core.callTool('openslack_update_workflow_draft', {
      draftId: draft.draftId,
      expectedRevision: 1,
      spec: repoReadSpec(),
    });
    expect(updated.isError).toBe(false);
    expect(updated.structuredContent.status).toBe('completed');
    expect(validateOpenSlackMcpResultV2(updated.structuredContent)).toBe(true);

    const preview = await core.callTool('openslack_preview_workflow_draft', {
      draftId: draft.draftId,
    });
    expect(preview.structuredContent.status).toBe('preview');
    expect(validateOpenSlackMcpResultV2(preview.structuredContent)).toBe(true);

    const dryRun = await core.callTool('openslack_dry_run_workflow_draft', {
      draftId: draft.draftId,
    });
    expect(dryRun.isError).toBe(false);
    expect(dryRun.structuredContent.status).toBe('completed');
    expect(validateOpenSlackMcpResultV2(dryRun.structuredContent)).toBe(true);

    const published = await core.callTool('openslack_publish_workflow_draft', {
      draftId: draft.draftId,
      expectedRevision: 2,
    });
    expect(published.isError).toBe(false);
    expect(published.structuredContent.status).toBe('completed');
    expect(validateOpenSlackMcpResultV2(published.structuredContent)).toBe(true);
    expect(existsSync(join(root, '.openslack', 'workflows', 'mcp-read-file.mjs'))).toBe(true);
    expect(existsSync(join(root, '.openslack', 'workflows', 'mcp-read-file.spec.json'))).toBe(true);
  });

  it('returns validation blockers for an invalid draft spec', async () => {
    const context = createOpenSlackMcpContext({
      workspaceRoot: tempRoot(),
      operator: Object.freeze({}) as never,
      workflowAuthoringPrincipal: 'agent-authoring-test',
    });
    const core = new OpenSlackMcpCore(context);
    const created = await core.callTool('openslack_create_workflow_draft', {
      prompt: 'invalid',
    });
    const draft = created.structuredContent.data as { draftId: string };
    const invalid = {
      ...repoReadSpec(),
      nodes: [
        {
          id: 'bad',
          kind: 'tool',
          phase: 'read',
          config: { capability: 'shell.arbitrary', input: {} },
        },
      ],
    };
    const updated = await core.callTool('openslack_update_workflow_draft', {
      draftId: draft.draftId,
      expectedRevision: 1,
      spec: invalid,
    });
    expect(updated.structuredContent.status).toBe('blocked');
    expect(validateOpenSlackMcpResultV2(updated.structuredContent)).toBe(true);
    const validation = await core.callTool('openslack_validate_workflow_draft', {
      draftId: draft.draftId,
    });
    expect(validation.structuredContent.status).toBe('blocked');
  });
});
