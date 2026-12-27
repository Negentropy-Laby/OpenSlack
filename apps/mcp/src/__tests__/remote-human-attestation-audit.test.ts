import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  createRemoteHumanAttestationBroker,
  createRemoteHumanAttestationRoute,
  type RemoteHumanAttestationBroker,
} from '../remote-human-attestation.js';
import type { OpenSlackMcpHttpAuditEvent } from '../http-host.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function request(options: {
  method: string;
  url: string;
  body?: string;
  authorized?: boolean;
  human?: boolean;
}): IncomingMessage {
  const stream = new PassThrough();
  if (options.body !== undefined) stream.end(options.body);
  else stream.end();
  return Object.assign(stream, {
    method: options.method,
    url: options.url,
    headers: {},
    socket: {
      encrypted: options.authorized !== false,
      authorized: options.authorized !== false,
      authorizationError: null,
    },
  }) as unknown as IncomingMessage;
}

function response(): ServerResponse & { readBody(): string; readStatus(): number } {
  let body = '';
  let status = 0;
  let headersSent = false;
  const target = {
    destroyed: false,
    get headersSent() {
      return headersSent;
    },
    setHeader: () => undefined,
    writeHead(next: number) {
      status = next;
      headersSent = true;
    },
    end(chunk?: string | Buffer) {
      body += chunk === undefined ? '' : chunk.toString();
    },
    destroy() {
      target.destroyed = true;
    },
    readBody: () => body,
    readStatus: () => status,
  };
  return target as unknown as ServerResponse & { readBody(): string; readStatus(): number };
}

async function challenge(
  broker: RemoteHumanAttestationBroker,
  nowMs: () => number,
  ttlMs = 60_000,
): Promise<{ id: string; pending: Promise<unknown> }> {
  const controller = new AbortController();
  const pending = broker.attest({
    runId: 'run-1',
    approvalId: 'approval-1',
    decision: 'approved',
    reason: 'reviewed',
    reasonHash: createHash('sha256').update('reviewed', 'utf8').digest('hex'),
    requiredCapability: 'workflow.effect.decide',
    correlationId: 'corr-1',
    approvalExpiresAt: new Date(nowMs() + 120_000).toISOString(),
    signal: controller.signal,
    deadlineAt: new Date(nowMs() + ttlMs).toISOString(),
  });
  void pending.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const listed = broker.list();
  const first = listed[0];
  if (!first) throw new Error('missing challenge');
  return { id: first.challengeId, pending };
}

describe('remote human attestation HTTP audit', () => {
  it('audits every outcome with metadata only and keeps challenges pending on audit failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openslack-human-audit-'));
    roots.push(root);
    let now = Date.now();
    let failAudit = false;
    const events: OpenSlackMcpHttpAuditEvent[] = [];
    const broker = createRemoteHumanAttestationBroker({
      stateRoot: root,
      workspaceId: 'workspace-1',
      humanPrincipalId: 'human-1',
      now: () => now,
    });
    const route = createRemoteHumanAttestationRoute({
      broker,
      authorizeHuman: async (incoming) =>
        incoming.socket && (incoming.socket as { authorized?: boolean }).authorized === true
          ? { subject: 'human-1', workspaceId: 'workspace-1', tenantId: 'tenant-1' }
          : undefined,
      audit: (event) => {
        if (failAudit) throw new Error('audit sink unavailable');
        events.push(event);
      },
    });
    try {
      const active = await challenge(broker, () => now);
      const path = `/human-attestations/${active.id}`;
      const run = async (incoming: IncomingMessage) => {
        const out = response();
        await route(incoming, out);
        return out;
      };

      expect(
        (
          await run(
            request({
              method: 'POST',
              url: path,
              body: '{"confirmation":"APPROVE"}',
              authorized: false,
            }),
          )
        ).readStatus(),
      ).toBe(401);
      expect(events.at(-1)).toMatchObject({
        outcome: 'unauthenticated',
        method: 'POST',
        path,
        challengeId: active.id,
      });
      expect(events.at(-1)?.principal).toBeUndefined();

      const wrong = await run(
        request({ method: 'POST', url: path, body: '{"confirmation":"REJECT"}' }),
      );
      expect(wrong.readStatus()).toBe(409);
      expect(events.at(-1)).toMatchObject({
        outcome: 'conflict',
        challengeId: active.id,
        principal: { subject: 'human-1', tenantId: 'tenant-1' },
      });
      expect(broker.get(active.id)).toBeDefined();

      const invalidJson = await run(request({ method: 'POST', url: path, body: '{not-json' }));
      expect(invalidJson.readStatus()).toBe(400);
      expect(events.at(-1)?.outcome).toBe('body_invalid');

      const tooLarge = await run(
        request({ method: 'POST', url: path, body: 'x'.repeat(9 * 1024) }),
      );
      expect(tooLarge.readStatus()).toBe(413);
      expect(events.at(-1)?.outcome).toBe('request_too_large');

      expect((await run(request({ method: 'GET', url: '/human-attestations' }))).readStatus()).toBe(
        200,
      );
      expect(events.at(-1)?.outcome).toBe('completed');
      expect(
        (await run(request({ method: 'POST', url: '/human-attestations' }))).readStatus(),
      ).toBe(405);
      expect(events.at(-1)?.outcome).toBe('method_not_allowed');

      expect(
        (
          await run(
            request({
              method: 'POST',
              url: '/human-attestations/human-attestation-missing',
              body: '{"confirmation":"APPROVE"}',
            }),
          )
        ).readStatus(),
      ).toBe(404);
      expect(events.at(-1)).toMatchObject({
        outcome: 'not_found',
        challengeId: 'human-attestation-missing',
      });

      failAudit = true;
      const auditFailed = await run(
        request({ method: 'POST', url: path, body: '{"confirmation":"APPROVE"}' }),
      );
      expect(auditFailed.readStatus()).toBe(503);
      expect(broker.get(active.id)).toBeDefined();
      failAudit = false;

      const success = await run(
        request({ method: 'POST', url: path, body: '{"confirmation":"APPROVE"}' }),
      );
      expect(success.readStatus(), success.readBody()).toBe(200);
      expect(events.at(-1)).toMatchObject({
        outcome: 'completed',
        challengeId: active.id,
        principal: { subject: 'human-1', workspaceId: 'workspace-1' },
      });
      expect(JSON.stringify(events)).not.toContain('APPROVE');
      expect(JSON.stringify(events)).not.toContain('reviewed');

      const expiring = await challenge(broker, () => now, 10_000);
      now += 20_000;
      const expired = await run(
        request({
          method: 'POST',
          url: `/human-attestations/${expiring.id}`,
          body: '{"confirmation":"APPROVE"}',
        }),
      );
      expect(expired.readStatus()).toBe(410);
      expect(events.at(-1)).toMatchObject({ outcome: 'expired', challengeId: expiring.id });
    } finally {
      await broker.close();
    }
  });
});
