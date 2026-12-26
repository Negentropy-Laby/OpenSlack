import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import type { OpenSlackMcpHttpPrincipal } from '../http-host.js';
import {
  MCP_HTTP_POSTGRES_QUOTA_SCHEMA_SQL,
  openPostgresMcpHttpQuota,
} from '../http-quota-postgres.js';

const connectionString = process.env.OPENSLACK_TEST_POSTGRES_URL;
const describePostgres = connectionString === undefined ? describe.skip : describe;
const pgUrl = connectionString ?? '';
const tenant = `quota-test-${randomUUID().slice(0, 8)}`;

function principal(subject = 'subject-1', workspaceId = 'workspace-1'): OpenSlackMcpHttpPrincipal {
  return { subject, workspaceId, tenantId: tenant, scopes: [] };
}
const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

describe('PostgreSQL MCP HTTP quota configuration', () => {
  it('rejects missing credentials and invalid limits before opening a pool', async () => {
    await expect(
      openPostgresMcpHttpQuota({ capacity: 1, refillPerSecond: 1 } as never),
    ).rejects.toThrow('MCP_HTTP_QUOTA_CONFIG_INVALID');
    await expect(
      openPostgresMcpHttpQuota({
        connectionString: 'http://database.example/workflow',
        capacity: 1,
        refillPerSecond: 1,
      }),
    ).rejects.toThrow('MCP_HTTP_QUOTA_CONFIG_INVALID');
    await expect(
      openPostgresMcpHttpQuota({
        connectionString: 'postgresql://user@database.example/workflow',
        capacity: 0,
        refillPerSecond: 1,
      }),
    ).rejects.toThrow('MCP_HTTP_QUOTA_CONFIG_INVALID');
  });
});

describePostgres('PostgreSQL MCP HTTP quota with real PostgreSQL', () => {
  const admin = new Pool({ connectionString: pgUrl, max: 2 });

  it('serializes independent clients with advisory locks, database clock, and durable refill', async () => {
    const first = await openPostgresMcpHttpQuota({
      connectionString: pgUrl,
      capacity: 2,
      refillPerSecond: 1,
    });
    const second = await openPostgresMcpHttpQuota({
      connectionString: pgUrl,
      capacity: 2,
      refillPerSecond: 1,
    });
    try {
      expect(await first.consume(principal())).toBe(true);
      expect(await second.consume(principal())).toBe(true);
      expect(await first.consume(principal())).toBe(false);
      expect(await second.consume(principal())).toBe(false);
      expect(await first.consume(principal('subject-2', 'workspace-2'))).toBe(true);
      await expect(first.consume({ ...principal(), subject: '' })).rejects.toThrow(
        'MCP_HTTP_QUOTA_PRINCIPAL_INVALID:subject',
      );
      await sleep(1100);
      expect(await second.consume(principal())).toBe(true);
      expect(await first.consume(principal())).toBe(false);
    } finally {
      await first.close();
      await second.close();
    }
    const reopened = await openPostgresMcpHttpQuota({
      connectionString: pgUrl,
      capacity: 2,
      refillPerSecond: 1,
    });
    try {
      expect(await reopened.consume(principal())).toBe(false);
      await sleep(1100);
      expect(await reopened.consume(principal())).toBe(true);
    } finally {
      await reopened.close();
      await reopened.close();
    }
    await expect(reopened.consume(principal())).rejects.toThrow('MCP_HTTP_QUOTA_CLOSED');
  }, 15_000);

  it('atomically admits only capacity tokens under a 24-request cross-client burst', async () => {
    const first = await openPostgresMcpHttpQuota({
      connectionString: pgUrl,
      capacity: 5,
      refillPerSecond: 1,
    });
    const second = await openPostgresMcpHttpQuota({
      connectionString: pgUrl,
      capacity: 5,
      refillPerSecond: 1,
    });
    try {
      const target = principal('burst-subject', 'burst-workspace');
      const outcomes = await Promise.all(
        Array.from({ length: 24 }, (_, index) =>
          index % 2 === 0 ? first.consume(target) : second.consume(target),
        ),
      );
      expect(outcomes.filter(Boolean)).toHaveLength(5);
      await sleep(1100);
      expect(await first.consume(target)).toBe(true);
      expect(await second.consume(target)).toBe(false);
      const stored = await admin.query<{
        readonly tokens: number;
        readonly updated_at: string;
        readonly now_ms: string;
      }>(
        `SELECT tokens, updated_at::text AS updated_at,
                floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now_ms
         FROM mcp_http_postgres_quota_buckets
         WHERE tenant_id=$1 AND workspace_id=$2 AND subject=$3`,
        [tenant, 'burst-workspace', 'burst-subject'],
      );
      expect(stored.rows).toHaveLength(1);
      expect(stored.rows[0]!.tokens).toBeGreaterThanOrEqual(0);
      expect(stored.rows[0]!.tokens).toBeLessThan(1);
      expect(
        Math.abs(Number(stored.rows[0]!.now_ms) - Number(stored.rows[0]!.updated_at)),
      ).toBeLessThan(5_000);
    } finally {
      await first.close();
      await second.close();
    }
  }, 15_000);

  it('never resets an exhausted principal when evicting at capacity', async () => {
    const quota = await openPostgresMcpHttpQuota({
      connectionString: pgUrl,
      capacity: 1,
      refillPerSecond: 0.001,
      maxPrincipals: 2,
    });
    try {
      const exhausted = principal('evict-a', 'evict-workspace');
      const other = principal('evict-b', 'evict-workspace');
      const third = principal('evict-c', 'evict-workspace');
      expect(await quota.consume(exhausted)).toBe(true);
      expect(await quota.consume(exhausted)).toBe(false);
      expect(await quota.consume(other)).toBe(true);
      expect(await quota.consume(other)).toBe(false);
      expect(await quota.consume(third)).toBe(false);
      expect(await quota.consume(exhausted)).toBe(false);
    } finally {
      await quota.close();
    }
  }, 15_000);

  it('initializes the explicit schema idempotently and removes its test rows', async () => {
    await admin.query(MCP_HTTP_POSTGRES_QUOTA_SCHEMA_SQL);
    await admin.query(MCP_HTTP_POSTGRES_QUOTA_SCHEMA_SQL);
    await admin.query('DELETE FROM mcp_http_postgres_quota_buckets WHERE tenant_id=$1', [tenant]);
    const remaining = await admin.query<{ readonly count: string }>(
      'SELECT count(*)::text AS count FROM mcp_http_postgres_quota_buckets WHERE tenant_id=$1',
      [tenant],
    );
    expect(remaining.rows[0]!.count).toBe('0');
    await admin.end();
  });
});
