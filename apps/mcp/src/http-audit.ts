import { constants, type Stats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { isAbsolute, normalize, resolve } from 'node:path';
import type { OpenSlackMcpHttpAuditEvent } from './http-host.js';

const OUTCOMES = new Set<OpenSlackMcpHttpAuditEvent['outcome']>([
  'unauthenticated',
  'not_found',
  'method_not_allowed',
  'request_too_large',
  'body_invalid',
  'tool_authorized',
  'tool_denied',
  'rate_limited',
  'conflict',
  'expired',
  'completed',
  'unavailable',
]);
const BOUNDED_METHOD = /^[A-Z]{1,16}$/u;
const BOUNDED_CHALLENGE_ID = /^[A-Za-z0-9-]{1,128}$/u;

export interface PersistentMcpHttpAuditSinkOptions {
  /** Existing owner-only file location; the sink appends and never rewrites history. */
  readonly path: string;
  /** Maximum serialized size of one event, including its LF frame. */
  readonly maxEventBytes?: number;
}

/** Durable local audit projection. It does not provide cross-replica quotas. */
export interface PersistentMcpHttpAuditSink {
  readonly path: string;
  write(event: OpenSlackMcpHttpAuditEvent): Promise<void>;
  close(): Promise<void>;
}

function bounded(value: unknown, name: string, maximum: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maximum ||
    /[\u0000-\u001f]/u.test(value)
  ) {
    throw new Error(`MCP_HTTP_AUDIT_EVENT_INVALID:${name}`);
  }
  return value;
}

/** Keep only metadata fields; request bodies, arguments and credentials are never projected. */
export function projectMcpHttpAuditEvent(
  event: OpenSlackMcpHttpAuditEvent,
): OpenSlackMcpHttpAuditEvent {
  if (!event || typeof event !== 'object' || !OUTCOMES.has(event.outcome)) {
    throw new Error('MCP_HTTP_AUDIT_EVENT_INVALID:outcome');
  }
  const at = bounded(event.at, 'at', 64);
  if (!Number.isFinite(Date.parse(at))) throw new Error('MCP_HTTP_AUDIT_EVENT_INVALID:at');
  const method = bounded(event.method, 'method', 16);
  if (!BOUNDED_METHOD.test(method)) throw new Error('MCP_HTTP_AUDIT_EVENT_INVALID:method');
  const path = bounded(event.path, 'path', 2048);
  if (!path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw new Error('MCP_HTTP_AUDIT_EVENT_INVALID:path');
  }
  if (
    event.challengeId !== undefined &&
    (typeof event.challengeId !== 'string' || !BOUNDED_CHALLENGE_ID.test(event.challengeId))
  ) {
    throw new Error('MCP_HTTP_AUDIT_EVENT_INVALID:challengeId');
  }
  return Object.freeze({
    at,
    method,
    path,
    outcome: event.outcome,
    ...(event.principal === undefined
      ? {}
      : {
          principal: Object.freeze({
            subject: bounded(event.principal.subject, 'principal.subject', 256),
            workspaceId: bounded(event.principal.workspaceId, 'principal.workspaceId', 160),
            tenantId: bounded(event.principal.tenantId, 'principal.tenantId', 160),
          }),
        }),
    ...(event.toolName === undefined ? {} : { toolName: bounded(event.toolName, 'toolName', 256) }),
    ...(event.challengeId === undefined ? {} : { challengeId: event.challengeId }),
  });
}

async function assertOwnerOnlyRegularFile(handle: FileHandle, path: string): Promise<void> {
  const stats: Stats = await handle.stat();
  if (!stats.isFile() || stats.nlink !== 1 || (stats.mode & 0o077) !== 0) {
    throw new Error(`MCP_HTTP_AUDIT_SINK_UNSAFE:${path}`);
  }
}

/**
 * Creates a single-writer, fsync-backed JSONL audit sink. Events are validated
 * and projected before entering the serial queue, so an invalid event cannot
 * consume a sequence position or write partial data.
 */
export async function openPersistentMcpHttpAuditSink(
  options: PersistentMcpHttpAuditSinkOptions,
): Promise<PersistentMcpHttpAuditSink> {
  const maxEventBytes = options.maxEventBytes ?? 64 * 1024;
  if (
    typeof options.path !== 'string' ||
    !isAbsolute(options.path) ||
    normalize(options.path) !== options.path ||
    options.path.includes('\0') ||
    !Number.isInteger(maxEventBytes) ||
    maxEventBytes < 256 ||
    maxEventBytes > 1024 * 1024
  ) {
    throw new Error('MCP_HTTP_AUDIT_SINK_CONFIG_INVALID');
  }
  const path = resolve(options.path);
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.chmod(0o600);
    await assertOwnerOnlyRegularFile(handle, path);
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  let tail: Promise<void> = Promise.resolve();
  let closed = false;
  let closeTask: Promise<void> | undefined;
  return Object.freeze({
    path,
    async write(event: OpenSlackMcpHttpAuditEvent): Promise<void> {
      if (closed) throw new Error('MCP_HTTP_AUDIT_SINK_CLOSED');
      const projected = projectMcpHttpAuditEvent(event);
      const body = Buffer.from(`${JSON.stringify(projected)}\n`, 'utf8');
      if (body.byteLength > maxEventBytes) throw new Error('MCP_HTTP_AUDIT_EVENT_TOO_LARGE');
      const operation = tail.then(async () => {
        if (closed) throw new Error('MCP_HTTP_AUDIT_SINK_CLOSED');
        let offset = 0;
        while (offset < body.byteLength) {
          const { bytesWritten } = await handle.write(body, offset, body.byteLength - offset);
          if (bytesWritten <= 0) throw new Error('MCP_HTTP_AUDIT_SINK_SHORT_WRITE');
          offset += bytesWritten;
        }
        await handle.sync();
      });
      tail = operation.catch(() => undefined);
      return operation;
    },
    close(): Promise<void> {
      closeTask ??= (async () => {
        await tail;
        closed = true;
        await handle.close();
      })();
      return closeTask;
    },
  });
}
