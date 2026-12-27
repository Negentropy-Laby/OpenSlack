import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import type { OpenSlackMcpHttpPrincipal } from './http-host.js';

const TABLE = 'mcp_http_postgres_quota_buckets';
const SAFE_SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;

export interface PostgresMcpHttpQuotaOptionsBase {
  readonly capacity: number;
  readonly refillPerSecond: number;
  readonly maxPrincipals?: number;
}

export type PostgresMcpHttpQuotaOptions =
  | (PostgresMcpHttpQuotaOptionsBase & {
      readonly pool: Pick<Pool, 'query' | 'connect'>;
      readonly connectionString?: never;
    })
  | (PostgresMcpHttpQuotaOptionsBase & {
      readonly connectionString: string;
      readonly pool?: never;
    });

export interface PostgresMcpHttpQuota {
  consume(principal: OpenSlackMcpHttpPrincipal): Promise<boolean>;
  close(): Promise<void>;
}

/** Explicit migration SQL; also executed idempotently by openPostgresMcpHttpQuota. */
export const MCP_HTTP_POSTGRES_QUOTA_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  tenant_id TEXT NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'),
  workspace_id TEXT NOT NULL CHECK (workspace_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 256 AND subject !~ '[[:cntrl:]]'),
  tokens DOUBLE PRECISION NOT NULL CHECK (tokens >= 0),
  updated_at BIGINT NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (tenant_id, workspace_id, subject)
)`;

interface BucketRow extends QueryResultRow {
  readonly tokens: number;
  readonly updated_at: string;
}

interface ClockRow extends QueryResultRow {
  readonly now_ms: string;
}

interface CandidateRow extends BucketRow {
  readonly tenant_id: string;
  readonly workspace_id: string;
  readonly subject: string;
}

function keyPart(value: unknown, name: string, maximum: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maximum ||
    !SAFE_SCOPE.test(value)
  ) {
    throw new Error(`MCP_HTTP_QUOTA_PRINCIPAL_INVALID:${name}`);
  }
  return value;
}

function subjectPart(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error('MCP_HTTP_QUOTA_PRINCIPAL_INVALID:subject');
  }
  return value;
}

/**
 * Multi-node MCP token bucket stored in PostgreSQL. A per-principal advisory
 * transaction lock makes the read/refill/consume/upsert one serialized unit
 * across independent processes and nodes without relying on a shared volume.
 */
export async function openPostgresMcpHttpQuota(
  options: PostgresMcpHttpQuotaOptions,
): Promise<PostgresMcpHttpQuota> {
  const maxPrincipals = options.maxPrincipals ?? 100_000;
  if (
    !Number.isInteger(options.capacity) ||
    options.capacity < 1 ||
    options.capacity > 100_000 ||
    !Number.isFinite(options.refillPerSecond) ||
    options.refillPerSecond <= 0 ||
    options.refillPerSecond > 100_000 ||
    !Number.isInteger(maxPrincipals) ||
    maxPrincipals < 1 ||
    maxPrincipals > 1_000_000
  ) {
    throw new Error('MCP_HTTP_QUOTA_CONFIG_INVALID');
  }
  const suppliedPool = options.pool;
  const connectionString = options.connectionString;
  let pool: Pick<Pool, 'query' | 'connect'>;
  let ownedPool: Pool | undefined;
  if (suppliedPool !== undefined && connectionString === undefined) {
    if (typeof suppliedPool.connect !== 'function' || typeof suppliedPool.query !== 'function') {
      throw new Error('MCP_HTTP_QUOTA_CONFIG_INVALID');
    }
    pool = suppliedPool;
  } else if (suppliedPool === undefined && typeof connectionString === 'string') {
    let parsed: URL;
    try {
      parsed = new URL(connectionString);
    } catch {
      throw new Error('MCP_HTTP_QUOTA_CONFIG_INVALID');
    }
    if (
      !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
      parsed.hostname === '' ||
      parsed.username === '' ||
      parsed.pathname.length < 2
    ) {
      throw new Error('MCP_HTTP_QUOTA_CONFIG_INVALID');
    }
    ownedPool = new Pool({ connectionString, max: 4, connectionTimeoutMillis: 5_000 });
    ownedPool.on('error', () => undefined);
    pool = ownedPool;
  } else {
    throw new Error('MCP_HTTP_QUOTA_CONFIG_INVALID');
  }
  try {
    await pool.query(MCP_HTTP_POSTGRES_QUOTA_SCHEMA_SQL);
  } catch {
    await ownedPool?.end().catch(() => undefined);
    throw new Error('MCP_HTTP_QUOTA_UNAVAILABLE');
  }
  let closed = false;
  let closeTask: Promise<void> | undefined;
  return Object.freeze({
    async consume(principal: OpenSlackMcpHttpPrincipal): Promise<boolean> {
      if (closed) throw new Error('MCP_HTTP_QUOTA_CLOSED');
      const tenantId = keyPart(principal?.tenantId, 'tenantId', 160);
      const workspaceId = keyPart(principal?.workspaceId, 'workspaceId', 160);
      const subject = subjectPart(principal?.subject);
      let client: PoolClient | undefined;
      try {
        client = await pool.connect();
        await client.query('BEGIN');
        try {
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
            JSON.stringify([tenantId, workspaceId, subject]),
          ]);
          const clock = await client.query<ClockRow>(
            'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now_ms',
          );
          const atInteger = Number(clock.rows[0]!.now_ms);
          if (!Number.isSafeInteger(atInteger) || atInteger < 0) {
            throw new Error('MCP_HTTP_QUOTA_CLOCK_INVALID');
          }
          const at = atInteger;
          const current = await client.query<BucketRow>(
            `SELECT tokens, updated_at::text AS updated_at FROM ${TABLE}
             WHERE tenant_id = $1 AND workspace_id = $2 AND subject = $3
             FOR UPDATE`,
            [tenantId, workspaceId, subject],
          );
          let tokens: number;
          let admitted: boolean;
          if (current.rows.length === 0) {
            await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
              'openslack:mcp-http-quota:capacity',
            ]);
            const count = await client.query<{ count: string }>(
              `SELECT count(*)::text AS count FROM ${TABLE}`,
            );
            if (Number(count.rows[0]!.count) >= maxPrincipals) {
              const candidate = await client.query<CandidateRow>(
                `SELECT tenant_id, workspace_id, subject, tokens, updated_at::text AS updated_at
                 FROM ${TABLE}
                 WHERE LEAST($1::double precision, tokens + GREATEST(0, $2::double precision - updated_at::double precision) / 1000.0 * $3::double precision) >= $1::double precision
                 ORDER BY ${TABLE}.updated_at ASC, ${TABLE}.subject ASC
                 LIMIT 1
                 FOR UPDATE SKIP LOCKED`,
                [options.capacity, at, options.refillPerSecond],
              );
              const evict = candidate.rows[0];
              if (evict === undefined) {
                await client.query('COMMIT');
                return false;
              }
              // The capacity lock excludes competing admissions; the row lock
              // excludes an existing principal's concurrent SELECT FOR UPDATE.
              // Recheck occupancy after locking before evicting the candidate.
              const lockedCount = await client.query<{ count: string }>(
                `SELECT count(*)::text AS count FROM ${TABLE}`,
              );
              if (Number(lockedCount.rows[0]!.count) >= maxPrincipals) {
                await client.query(
                  `DELETE FROM ${TABLE} WHERE tenant_id = $1 AND workspace_id = $2 AND subject = $3`,
                  [evict.tenant_id, evict.workspace_id, evict.subject],
                );
              }
            }
            tokens = options.capacity;
            admitted = tokens >= 1;
            if (admitted) tokens -= 1;
          } else {
            const row = current.rows[0]!;
            const elapsed = Math.max(0, at - Number(row.updated_at)) / 1000;
            tokens = Math.min(options.capacity, row.tokens + elapsed * options.refillPerSecond);
            admitted = tokens >= 1;
            if (admitted) tokens -= 1;
          }
          await client.query(
            `INSERT INTO ${TABLE} (tenant_id, workspace_id, subject, tokens, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (tenant_id, workspace_id, subject)
             DO UPDATE SET tokens = EXCLUDED.tokens, updated_at = EXCLUDED.updated_at`,
            [tenantId, workspaceId, subject, tokens, atInteger],
          );
          await client.query('COMMIT');
          return admitted;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      } finally {
        client?.release();
      }
    },
    close(): Promise<void> {
      closeTask ??= (async () => {
        closed = true;
        await ownedPool?.end().catch(() => undefined);
      })();
      return closeTask;
    },
  });
}
