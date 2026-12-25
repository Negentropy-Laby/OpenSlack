import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createMtlsMcpHttpAuthorizer } from '../http-auth.js';

const fingerprint = 'ab'.repeat(32);

function requestWithSocket(socket: Record<string, unknown>): IncomingMessage {
  return {
    socket,
    headers: {
      authorization: 'Bearer attacker-supplied',
      'x-forwarded-client-cert': 'subject=admin;scopes=workflow:approve',
      'x-client-subject': 'admin',
    },
  } as unknown as IncomingMessage;
}

function verifiedSocket(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const colonFingerprint = fingerprint.toUpperCase().match(/../gu)!.join(':');
  return {
    encrypted: true,
    authorized: true,
    authorizationError: null,
    getPeerCertificate: () => ({ fingerprint256: colonFingerprint }),
    ...overrides,
  };
}

describe('MCP HTTP mutual-TLS principal binding', () => {
  it('maps a verified peer certificate fingerprint to a frozen server-side principal', async () => {
    const authorize = createMtlsMcpHttpAuthorizer([
      {
        certificateSha256: `sha256:${fingerprint}`,
        principal: {
          subject: 'workload-1',
          workspaceId: 'workspace-1',
          tenantId: 'tenant-1',
          scopes: ['workflow:read', 'workflow:read'],
        },
      },
    ]);
    const principal = await authorize(requestWithSocket(verifiedSocket()));
    expect(principal).toEqual({
      subject: 'workload-1',
      workspaceId: 'workspace-1',
      tenantId: 'tenant-1',
      scopes: ['workflow:read'],
    });
    expect(Object.isFrozen(principal)).toBe(true);
    expect(Object.isFrozen(principal?.scopes)).toBe(true);
  });

  it('fails closed for plain TCP, unauthorized or errored TLS and missing certificates', async () => {
    const authorize = createMtlsMcpHttpAuthorizer([
      {
        certificateSha256: fingerprint,
        principal: {
          subject: 'workload-1',
          workspaceId: 'workspace-1',
          tenantId: 'tenant-1',
          scopes: ['workflow:read'],
        },
      },
    ]);
    await expect(
      authorize(
        requestWithSocket({
          encrypted: false,
          authorized: true,
          getPeerCertificate: verifiedSocket().getPeerCertificate,
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      authorize(requestWithSocket(verifiedSocket({ authorized: false }))),
    ).resolves.toBeUndefined();
    await expect(
      authorize(
        requestWithSocket(verifiedSocket({ authorizationError: new Error('untrusted issuer') })),
      ),
    ).resolves.toBeUndefined();
    await expect(
      authorize(requestWithSocket(verifiedSocket({ getPeerCertificate: () => ({}) }))),
    ).resolves.toBeUndefined();
    await expect(
      authorize(
        requestWithSocket(
          verifiedSocket({
            getPeerCertificate: () => {
              throw new Error('peer gone');
            },
          }),
        ),
      ),
    ).resolves.toBeUndefined();
  });

  it('ignores all self-reported identity headers and rejects unknown certificates', async () => {
    const authorize = createMtlsMcpHttpAuthorizer([
      {
        certificateSha256: '11'.repeat(32),
        principal: {
          subject: 'workload-1',
          workspaceId: 'workspace-1',
          tenantId: 'tenant-1',
          scopes: ['workflow:read'],
        },
      },
    ]);
    await expect(authorize(requestWithSocket(verifiedSocket()))).resolves.toBeUndefined();
    await expect(
      authorize(
        requestWithSocket({
          encrypted: true,
          authorized: true,
          getPeerCertificate: verifiedSocket().getPeerCertificate,
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it('rejects duplicate normalized bindings and unsafe scope configuration at startup', () => {
    const base = {
      certificateSha256: fingerprint,
      principal: {
        subject: 'workload-1',
        workspaceId: 'workspace-1',
        tenantId: 'tenant-1',
        scopes: ['workflow:read'],
      },
    };
    expect(() =>
      createMtlsMcpHttpAuthorizer([
        base,
        { ...base, certificateSha256: `sha256:${fingerprint.toUpperCase()}` },
      ]),
    ).toThrow('MCP_HTTP_MTLS_BINDING_DUPLICATE');
    expect(() =>
      createMtlsMcpHttpAuthorizer([{ ...base, certificateSha256: 'not-a-fingerprint' }]),
    ).toThrow('MCP_HTTP_MTLS_BINDING_INVALID');
    expect(() =>
      createMtlsMcpHttpAuthorizer([
        { ...base, principal: { ...base.principal, scopes: ['WORKFLOW:APPROVE'] } },
      ]),
    ).toThrow('MCP_HTTP_MTLS_BINDING_INVALID');
  });
});
