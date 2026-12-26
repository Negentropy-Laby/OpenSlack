import {
  closeSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSqliteMcpHttpQuota, type SqliteMcpHttpQuota } from '../http-quota.js';
import type { OpenSlackMcpHttpPrincipal } from '../http-host.js';

const directories: string[] = [];
const quotas: SqliteMcpHttpQuota[] = [];

function quotaPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'openslack-mcp-quota-'));
  directories.push(directory);
  return join(directory, 'quota.sqlite');
}

function principal(subject = 'subject-1'): OpenSlackMcpHttpPrincipal {
  return { subject, workspaceId: 'workspace-1', tenantId: 'tenant-1', scopes: [] };
}

afterEach(() => {
  for (const quota of quotas.splice(0)) quota.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('shared SQLite MCP HTTP quota', () => {
  it('shares one bounded token bucket between independent instances and refills with time', async () => {
    const path = quotaPath();
    let now = 0;
    const first = openSqliteMcpHttpQuota({ path, capacity: 2, refillPerSecond: 1, now: () => now });
    const second = openSqliteMcpHttpQuota({
      path,
      capacity: 2,
      refillPerSecond: 1,
      now: () => now,
    });
    quotas.push(first, second);
    expect(first.path).toBe(path);
    expect(statSync(path).mode & 0o077).toBe(0);

    expect(await first.consume(principal())).toBe(true);
    expect(await second.consume(principal())).toBe(true);
    expect(await first.consume(principal())).toBe(false);
    expect(await second.consume(principal())).toBe(false);
    expect(await first.consume(principal('subject-2'))).toBe(true);

    now = 1000;
    expect(await second.consume(principal())).toBe(true);
    expect(await first.consume(principal())).toBe(false);
  });

  it('atomically admits at most capacity under a concurrent burst and persists across reopen', async () => {
    const path = quotaPath();
    let now = 5000;
    const first = openSqliteMcpHttpQuota({ path, capacity: 5, refillPerSecond: 1, now: () => now });
    quotas.push(first);
    const admitted = await Promise.all(
      Array.from({ length: 24 }, () => first.consume(principal())),
    );
    expect(admitted.filter(Boolean)).toHaveLength(5);
    first.close();

    const reopened = openSqliteMcpHttpQuota({
      path,
      capacity: 5,
      refillPerSecond: 1,
      now: () => now,
    });
    quotas.push(reopened);
    expect(await reopened.consume(principal())).toBe(false);
    now += 1000;
    expect(await reopened.consume(principal())).toBe(true);
    expect(await reopened.consume(principal())).toBe(false);
  });

  it('rejects symbolic links, hard links and invalid principals without losing quota state', async () => {
    const path = quotaPath();
    const target = `${path}.target`;
    writeFileSync(target, 'not a database', { mode: 0o600 });
    symlinkSync(target, path);
    expect(() => openSqliteMcpHttpQuota({ path, capacity: 1, refillPerSecond: 1 })).toThrow(
      'MCP_HTTP_QUOTA_FILE_UNSAFE',
    );
    rmSync(path, { force: true });

    const quota = openSqliteMcpHttpQuota({ path, capacity: 1, refillPerSecond: 1, now: () => 0 });
    quotas.push(quota);
    expect(await quota.consume(principal())).toBe(true);
    await expect(quota.consume({ ...principal(), subject: '' })).rejects.toThrow(
      'MCP_HTTP_QUOTA_PRINCIPAL_INVALID:subject',
    );
    expect(await quota.consume(principal())).toBe(false);
    quota.close();

    const descriptor = openSync(`${path}.alias`, 'w', 0o600);
    closeSync(descriptor);
    rmSync(`${path}.alias`);
    linkSync(path, `${path}.alias`);
    expect(() => openSqliteMcpHttpQuota({ path, capacity: 1, refillPerSecond: 1 })).toThrow(
      'MCP_HTTP_QUOTA_FILE_UNSAFE',
    );
    expect(readFileSync(path).byteLength).toBeGreaterThan(0);
  });

  it('validates configuration and rejects consumption after close', async () => {
    expect(() =>
      openSqliteMcpHttpQuota({ path: 'relative.sqlite', capacity: 1, refillPerSecond: 1 }),
    ).toThrow('MCP_HTTP_QUOTA_CONFIG_INVALID');
    expect(() =>
      openSqliteMcpHttpQuota({ path: quotaPath(), capacity: 0, refillPerSecond: 1 }),
    ).toThrow('MCP_HTTP_QUOTA_CONFIG_INVALID');
    const quota = openSqliteMcpHttpQuota({ path: quotaPath(), capacity: 1, refillPerSecond: 1 });
    quotas.push(quota);
    quota.close();
    quota.close();
    await expect(quota.consume(principal())).rejects.toThrow('MCP_HTTP_QUOTA_CLOSED');
  });

  it('never resets an exhausted principal by evicting it for a new principal', async () => {
    let now = 0;
    const quota = openSqliteMcpHttpQuota({
      path: quotaPath(),
      capacity: 1,
      refillPerSecond: 1,
      maxPrincipals: 2,
      now: () => now,
    });
    quotas.push(quota);
    expect(await quota.consume(principal('a'))).toBe(true);
    expect(await quota.consume(principal('a'))).toBe(false);
    expect(await quota.consume(principal('b'))).toBe(true);
    expect(await quota.consume(principal('b'))).toBe(false);
    expect(await quota.consume(principal('c'))).toBe(false);
    expect(await quota.consume(principal('a'))).toBe(false);
    now = 1000;
    expect(await quota.consume(principal('c'))).toBe(true);
  });
});
