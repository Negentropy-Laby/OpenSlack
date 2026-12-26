import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBoundEventAppender } from '@openslack/collaboration';
import { createDefaultOpenSlackReadModelPorts } from '../context.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function appendWorkflowEvent(root: string, id: string, summary: string): void {
  mkdirSync(join(root, '.openslack.local', 'collaboration'), { recursive: true });
  const appender = createBoundEventAppender(root);
  appender.append({
    schema: 'openslack.collaboration_event.v1',
    id,
    timestamp: new Date().toISOString(),
    type: 'workflow.started',
    actor: { id: 'agent-1', kind: 'agent' },
    object: { kind: 'workflow', id: 'workflow-room-1' },
    source: { kind: 'openslack', ref: 'state-root-test' },
    summary,
    visibility: 'workspace',
    redacted: true,
    containsSensitiveData: false,
  });
}

describe('MCP read models with a separate state root', () => {
  it('reads collaboration events and rooms from stateRoot while static config stays in workspaceRoot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openslack-state-root-read-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    const state = join(root, 'state');
    mkdirSync(join(workspace, '.openslack'), { recursive: true });
    mkdirSync(join(workspace, 'scenarios'), { recursive: true });
    mkdirSync(state, { recursive: true });
    writeFileSync(
      join(workspace, '.openslack', 'modules.yaml'),
      'schema: openslack.modules.v2\nvitest_tests: 1\nvitest_files: 1\nmodules: []\n',
    );
    appendWorkflowEvent(state, 'evt-state-1', 'state-root-event');
    const readers = createDefaultOpenSlackReadModelPorts(workspace, undefined, {
      stateRoot: state,
    });
    const activity = await readers.activity({ sinceHours: 1, limit: 10 });
    expect(JSON.stringify(activity)).toContain('state-root-event');
    const room = await readers.workRoom({ roomId: 'workflow:workflow-room-1', limit: 10 });
    expect(JSON.stringify(room)).toContain('state-root-event');
    const overview = await readers.executiveOverview({ sinceHours: 1, limit: 10 });
    expect(JSON.stringify(overview)).toContain('state-root-event');
  });
});
