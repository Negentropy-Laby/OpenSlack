import { closeSync, constants, lstatSync, openSync, chmodSync, statSync } from 'node:fs';
import { isAbsolute, normalize, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpenSlackMcpHttpPrincipal } from './http-host.js';

export interface SqliteMcpHttpQuotaOptions {
  /** Shared owner-only SQLite file. Replicas must mount the same filesystem. */
  readonly path: string;
  readonly capacity: number;
  readonly refillPerSecond: number;
  readonly maxPrincipals?: number;
  readonly now?: () => number;
  readonly busyTimeoutMs?: number;
}

/**
 * Cross-instance per-principal token bucket backed by SQLite transactions.
 * It is shared across processes using the same file, not across independent nodes
 * on an unsynchronised local filesystem. The deployment must provide a shared
 * POSIX-locking volume with owner-only access.
 */
export interface SqliteMcpHttpQuota {
  readonly path: string;
  /** Async-compatible admission callback for createOpenSlackMcpHttpHostOptions.rateLimit. */
  consume(principal: OpenSlackMcpHttpPrincipal): Promise<boolean>;
  close(): void;
}

interface BucketRow {
  readonly tenantId?: string;
  readonly workspaceId?: string;
  readonly subject?: string;
  readonly tokens: number;
  readonly updatedAt: number;
}

function keyPart(value: unknown, name: string, maximum: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maximum ||
    /[\u0000-\u001f]/u.test(value)
  ) {
    throw new Error(`MCP_HTTP_QUOTA_PRINCIPAL_INVALID:${name}`);
  }
  return value;
}

function securePath(input: string): string {
  if (
    typeof input !== 'string' ||
    input.length === 0 ||
    !isAbsolute(input) ||
    normalize(input) !== input ||
    input.includes('\0')
  ) {
    throw new Error('MCP_HTTP_QUOTA_CONFIG_INVALID');
  }
  const path = resolve(input);
  let existed = false;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error('MCP_HTTP_QUOTA_FILE_UNSAFE');
    existed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const descriptor = openSync(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    chmodSync(path, 0o600);
    const current = statSync(path);
    if (!current.isFile() || current.nlink !== 1 || (current.mode & 0o077) !== 0) {
      throw new Error('MCP_HTTP_QUOTA_FILE_UNSAFE');
    }
  } finally {
    closeSync(descriptor);
  }
  return path;
}

export function openSqliteMcpHttpQuota(options: SqliteMcpHttpQuotaOptions): SqliteMcpHttpQuota {
  const maxPrincipals = options.maxPrincipals ?? 100_000;
  const now = options.now ?? Date.now;
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
  if (
    !Number.isInteger(options.capacity) ||
    options.capacity < 1 ||
    options.capacity > 100_000 ||
    !Number.isFinite(options.refillPerSecond) ||
    options.refillPerSecond <= 0 ||
    options.refillPerSecond > 100_000 ||
    !Number.isInteger(maxPrincipals) ||
    maxPrincipals < 1 ||
    maxPrincipals > 1_000_000 ||
    !Number.isInteger(busyTimeoutMs) ||
    busyTimeoutMs < 0 ||
    busyTimeoutMs > 60_000
  ) {
    throw new Error('MCP_HTTP_QUOTA_CONFIG_INVALID');
  }
  const path = securePath(options.path);
  const database = new DatabaseSync(path);
  let closed = false;
  try {
    database.exec('PRAGMA busy_timeout = ' + String(busyTimeoutMs));
    database.exec('PRAGMA synchronous = FULL');
    database.exec(`CREATE TABLE IF NOT EXISTS mcp_http_quota_buckets (
      tenant_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      tokens REAL NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, workspace_id, subject)
    ) WITHOUT ROWID`);
    chmodSync(path, 0o600);
    const current = statSync(path);
    if (!current.isFile() || current.nlink !== 1 || (current.mode & 0o077) !== 0) {
      throw new Error('MCP_HTTP_QUOTA_FILE_UNSAFE');
    }
  } catch (error) {
    database.close();
    throw error;
  }
  const selectBucket = database.prepare(
    'SELECT tokens, updated_at AS updatedAt FROM mcp_http_quota_buckets WHERE tenant_id = ? AND workspace_id = ? AND subject = ?',
  );
  const upsertBucket = database.prepare(
    'INSERT INTO mcp_http_quota_buckets (tenant_id, workspace_id, subject, tokens, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(tenant_id, workspace_id, subject) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at',
  );
  const countBuckets = database.prepare('SELECT count(*) AS count FROM mcp_http_quota_buckets');
  const selectEvictable = database.prepare(
    `SELECT tenant_id AS tenantId, workspace_id AS workspaceId, subject, tokens, updated_at AS updatedAt
     FROM mcp_http_quota_buckets
     WHERE tokens + ((CASE WHEN ? > updated_at THEN ? - updated_at ELSE 0 END) / 1000.0) * ? >= ?
     ORDER BY updated_at ASC, subject ASC
     LIMIT 1`,
  );
  const deleteBucket = database.prepare(
    'DELETE FROM mcp_http_quota_buckets WHERE tenant_id = ? AND workspace_id = ? AND subject = ?',
  );
  return Object.freeze({
    path,
    async consume(principal: OpenSlackMcpHttpPrincipal): Promise<boolean> {
      if (closed) throw new Error('MCP_HTTP_QUOTA_CLOSED');
      const tenantId = keyPart(principal?.tenantId, 'tenantId', 160);
      const workspaceId = keyPart(principal?.workspaceId, 'workspaceId', 160);
      const subject = keyPart(principal?.subject, 'subject', 256);
      const at = now();
      if (!Number.isFinite(at) || at < 0) throw new Error('MCP_HTTP_QUOTA_CLOCK_INVALID');
      database.exec('BEGIN IMMEDIATE');
      try {
        const row = selectBucket.get(tenantId, workspaceId, subject) as BucketRow | undefined;
        let tokens: number;
        let admitted: boolean;
        if (row === undefined) {
          const count = (countBuckets.get() as { readonly count: number }).count;
          if (count >= maxPrincipals) {
            const candidate = selectEvictable.get(
              at,
              at,
              options.refillPerSecond,
              options.capacity,
            ) as
              | (BucketRow & {
                  readonly tenantId: string;
                  readonly workspaceId: string;
                  readonly subject: string;
                })
              | undefined;
            if (candidate === undefined) {
              database.exec('COMMIT');
              return false;
            }
            deleteBucket.run(candidate.tenantId, candidate.workspaceId, candidate.subject);
          }
          tokens = options.capacity;
          admitted = tokens >= 1;
          if (admitted) tokens -= 1;
        } else {
          const elapsed = Math.max(0, at - row.updatedAt) / 1000;
          tokens = Math.min(options.capacity, row.tokens + elapsed * options.refillPerSecond);
          admitted = tokens >= 1;
          if (admitted) tokens -= 1;
        }
        upsertBucket.run(tenantId, workspaceId, subject, tokens, at);
        database.exec('COMMIT');
        return admitted;
      } catch (error) {
        try {
          database.exec('ROLLBACK');
        } catch {}
        throw error;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      database.close();
    },
  });
}
