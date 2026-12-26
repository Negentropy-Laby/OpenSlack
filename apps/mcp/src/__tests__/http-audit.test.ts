import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  openPersistentMcpHttpAuditSink,
  projectMcpHttpAuditEvent,
  type PersistentMcpHttpAuditSink,
} from '../http-audit.js';
import type { OpenSlackMcpHttpAuditEvent } from '../http-host.js';

const temporaryDirectories: string[] = [];
const openSinks: PersistentMcpHttpAuditSink[] = [];

function temporaryPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'openslack-mcp-audit-'));
  temporaryDirectories.push(directory);
  return join(directory, 'audit.jsonl');
}

afterEach(async () => {
  for (const sink of openSinks.splice(0)) await sink.close().catch(() => undefined);
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function event(overrides: Partial<OpenSlackMcpHttpAuditEvent> = {}): OpenSlackMcpHttpAuditEvent {
  return {
    at: '2026-08-15T00:00:00.000Z',
    principal: { subject: 'subject-1', workspaceId: 'workspace-1', tenantId: 'tenant-1' },
    method: 'POST',
    path: '/mcp',
    outcome: 'tool_denied',
    toolName: 'openslack_decide_workflow_approval',
    ...overrides,
  };
}

describe('persistent MCP HTTP audit sink', () => {
  it('appends owner-only JSONL in call order and never persists arguments or credentials', async () => {
    const path = temporaryPath();
    const sink = await openPersistentMcpHttpAuditSink({ path });
    openSinks.push(sink);
    const writes = Array.from({ length: 24 }, (_, index) =>
      sink.write({
        ...event({
          principal: {
            subject: `subject-${index}`,
            workspaceId: 'workspace-1',
            tenantId: 'tenant-1',
          },
        }),
        scopes: ['workflow:approve'],
        arguments: { secretArgument: 'argument-secret-value' },
        authorization: 'Bearer credential-secret-value',
      } as OpenSlackMcpHttpAuditEvent),
    );
    await Promise.all(writes);
    await sink.close();
    await sink.close();

    expect(statSync(path).mode & 0o077).toBe(0);
    const text = readFileSync(path, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(text).not.toContain('argument-secret-value');
    expect(text).not.toContain('credential-secret-value');
    expect(text).not.toContain('workflow:approve');
    const lines = text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(24);
    expect(lines.map((line) => line.principal)).toEqual(
      Array.from({ length: 24 }, (_, index) => ({
        subject: `subject-${index}`,
        workspaceId: 'workspace-1',
        tenantId: 'tenant-1',
      })),
    );
    expect(Object.keys(lines[0]!).sort()).toEqual([
      'at',
      'method',
      'outcome',
      'path',
      'principal',
      'toolName',
    ]);
  });

  it('rejects query-bearing paths and invalid outcomes without writing a partial line', async () => {
    const path = temporaryPath();
    const sink = await openPersistentMcpHttpAuditSink({ path });
    openSinks.push(sink);
    expect(() => projectMcpHttpAuditEvent(event({ path: '/mcp?access_token=secret' }))).toThrow(
      'MCP_HTTP_AUDIT_EVENT_INVALID:path',
    );
    expect(() =>
      projectMcpHttpAuditEvent(
        event({ outcome: 'forged' as OpenSlackMcpHttpAuditEvent['outcome'] }),
      ),
    ).toThrow('MCP_HTTP_AUDIT_EVENT_INVALID:outcome');
    await expect(sink.write(event({ path: '/mcp?access_token=secret' }))).rejects.toThrow(
      'MCP_HTTP_AUDIT_EVENT_INVALID:path',
    );
    expect(readFileSync(path, 'utf8')).toBe('');
    await sink.write(event());
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(event());
    expect(readFileSync(path, 'utf8').trimEnd().split('\n')).toHaveLength(1);
  });

  it('projects human-attestation metadata outcomes and challenge ids without secrets', () => {
    for (const outcome of ['conflict', 'expired'] as const) {
      expect(
        projectMcpHttpAuditEvent(
          event({
            path: '/human-attestations/human-attestation-1',
            outcome,
            challengeId: 'human-attestation-1',
            confirmation: 'APPROVE',
            reason: 'must-not-project',
          } as unknown as OpenSlackMcpHttpAuditEvent),
        ),
      ).toEqual({
        at: '2026-08-15T00:00:00.000Z',
        principal: { subject: 'subject-1', workspaceId: 'workspace-1', tenantId: 'tenant-1' },
        method: 'POST',
        path: '/human-attestations/human-attestation-1',
        outcome,
        toolName: 'openslack_decide_workflow_approval',
        challengeId: 'human-attestation-1',
      });
    }
    expect(() => projectMcpHttpAuditEvent(event({ challengeId: '../secret' }))).toThrow(
      'MCP_HTTP_AUDIT_EVENT_INVALID:challengeId',
    );
  });

  it('rejects hard-linked audit files and enforces owner-only permissions on reopening', async () => {
    const path = temporaryPath();
    const first = await openPersistentMcpHttpAuditSink({ path });
    await first.write(event());
    await first.close();
    chmodSync(path, 0o644);
    const reopened = await openPersistentMcpHttpAuditSink({ path });
    openSinks.push(reopened);
    expect(statSync(path).mode & 0o077).toBe(0);

    linkSync(path, `${path}.alias`);
    await expect(openPersistentMcpHttpAuditSink({ path })).rejects.toThrow(
      'MCP_HTTP_AUDIT_SINK_UNSAFE',
    );
  });

  it('rejects writes after close and enforces the per-event byte bound', async () => {
    const path = temporaryPath();
    const sink = await openPersistentMcpHttpAuditSink({ path, maxEventBytes: 256 });
    openSinks.push(sink);
    await expect(sink.write(event({ path: `/${'x'.repeat(500)}` }))).rejects.toThrow(
      'MCP_HTTP_AUDIT_EVENT_TOO_LARGE',
    );
    await sink.close();
    await expect(sink.write(event())).rejects.toThrow('MCP_HTTP_AUDIT_SINK_CLOSED');
    expect(readFileSync(path, 'utf8')).toBe('');
  });
});
