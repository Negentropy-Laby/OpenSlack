import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  createOidcMcpHttpAuthorizer,
  type CreateOidcMcpHttpAuthorizerOptions,
  type OidcJwks,
} from '../http-oidc.js';

const nowSeconds = 1_800_000_000;
const now = () => nowSeconds * 1000;
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaNext = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsaJwk = {
  ...rsa.publicKey.export({ format: 'jwk' }),
  kid: 'rsa-1',
  alg: 'RS256',
  use: 'sig',
};
const ecJwk = { ...ec.publicKey.export({ format: 'jwk' }), kid: 'ec-1', alg: 'ES256', use: 'sig' };

function encoded(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function token(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  key: KeyObject,
  algorithm: 'RS256' | 'ES256' = 'RS256',
): string {
  const input = `${encoded(header)}.${encoded(claims)}`;
  const signature =
    algorithm === 'RS256'
      ? sign('RSA-SHA256', Buffer.from(input), key)
      : sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: 'https://issuer.example',
    aud: ['openslack-mcp', 'other-client'],
    sub: 'workload-1',
    tenant_id: 'tenant-1',
    workspace_id: 'workspace-1',
    scope: 'workflow:read workflow:read mcp:tools',
    exp: nowSeconds + 300,
    iat: nowSeconds - 10,
    nbf: nowSeconds - 10,
    ...overrides,
  };
}

function request(authorization?: string): IncomingMessage {
  return {
    headers: authorization === undefined ? {} : { authorization },
    socket: { encrypted: false, authorized: false },
  } as unknown as IncomingMessage;
}

function options(
  jwks: () => Promise<OidcJwks> = async () => ({ keys: [rsaJwk, ecJwk] }),
  overrides: Partial<CreateOidcMcpHttpAuthorizerOptions> = {},
): CreateOidcMcpHttpAuthorizerOptions {
  return {
    issuer: 'https://issuer.example',
    audience: 'openslack-mcp',
    jwks,
    now,
    ...overrides,
  };
}

describe('MCP HTTP OIDC JWT authorizer', () => {
  it('verifies RS256 and ES256 tokens and derives a frozen claims-bound principal', async () => {
    const jwks = vi.fn(async () => ({ keys: [rsaJwk, ecJwk] }));
    const authorize = createOidcMcpHttpAuthorizer(options(jwks));
    const rs = await authorize(
      request(
        `Bearer ${token({ alg: 'RS256', kid: 'rsa-1', typ: 'JWT' }, claims(), rsa.privateKey)}`,
      ),
    );
    expect(rs).toEqual({
      subject: 'workload-1',
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      scopes: ['workflow:read', 'mcp:tools'],
    });
    expect(Object.isFrozen(rs)).toBe(true);
    expect(Object.isFrozen(rs?.scopes)).toBe(true);

    const es = await authorize(
      request(
        `Bearer ${token({ alg: 'ES256', kid: 'ec-1' }, claims({ aud: 'openslack-mcp' }), ec.privateKey, 'ES256')}`,
      ),
    );
    expect(es?.subject).toBe('workload-1');
    expect(jwks).toHaveBeenCalledTimes(2);
  });

  it('rejects tampering, none/HS-algorithm confusion, unknown keys and private JWKS material', async () => {
    const authorize = createOidcMcpHttpAuthorizer(options());
    const valid = token({ alg: 'RS256', kid: 'rsa-1' }, claims(), rsa.privateKey);
    const [header, , signature] = valid.split('.');
    const tampered = `${header}.${encoded(claims({ scope: 'workflow:approve' }))}.${signature}`;
    await expect(authorize(request(`Bearer ${tampered}`))).resolves.toBeUndefined();

    const none = `${encoded({ alg: 'none', kid: 'rsa-1' })}.${encoded(claims())}.`;
    await expect(authorize(request(`Bearer ${none}`))).resolves.toBeUndefined();
    const hsHeader = encoded({ alg: 'HS256', kid: 'rsa-1' });
    const hs = `${hsHeader}.${encoded(claims())}.${Buffer.from('signature').toString('base64url')}`;
    await expect(authorize(request(`Bearer ${hs}`))).resolves.toBeUndefined();

    await expect(
      authorize(
        request(`Bearer ${token({ alg: 'RS256', kid: 'unknown' }, claims(), rsa.privateKey)}`),
      ),
    ).resolves.toBeUndefined();
    await expect(
      authorize(
        request(
          `Bearer ${token({ alg: 'ES256', kid: 'rsa-1' }, claims(), rsa.privateKey, 'ES256')}`,
        ),
      ),
    ).resolves.toBeUndefined();

    const privateAuthorize = createOidcMcpHttpAuthorizer(
      options(async () => ({ keys: [{ ...rsaJwk, d: 'private-material' }] })),
    );
    await expect(
      privateAuthorize(
        request(`Bearer ${token({ alg: 'RS256', kid: 'rsa-1' }, claims(), rsa.privateKey)}`),
      ),
    ).resolves.toBeUndefined();
  });

  it('refreshes JWKS once on an unknown kid during key rotation', async () => {
    let cachedKeys = [rsaJwk];
    let latestKeys = cachedKeys;
    let refreshes = 0;
    const source = Object.assign(async () => ({ keys: cachedKeys }), {
      refresh: async () => {
        refreshes += 1;
        cachedKeys = latestKeys;
        return { keys: cachedKeys };
      },
    });
    const authorize = createOidcMcpHttpAuthorizer(options(source));
    await expect(
      authorize(
        request(`Bearer ${token({ alg: 'RS256', kid: 'rsa-1' }, claims(), rsa.privateKey)}`),
      ),
    ).resolves.toMatchObject({ subject: 'workload-1' });
    expect(refreshes).toBe(0);

    latestKeys = [
      rsaJwk,
      { ...rsaNext.publicKey.export({ format: 'jwk' }), kid: 'rsa-2', alg: 'RS256', use: 'sig' },
    ];
    await expect(
      authorize(
        request(`Bearer ${token({ alg: 'RS256', kid: 'rsa-2' }, claims(), rsaNext.privateKey)}`),
      ),
    ).resolves.toMatchObject({ subject: 'workload-1' });
    expect(refreshes).toBe(1);

    await expect(
      authorize(
        request(
          `Bearer ${token({ alg: 'RS256', kid: 'still-unknown' }, claims(), rsaNext.privateKey)}`,
        ),
      ),
    ).resolves.toBeUndefined();
    expect(refreshes).toBe(1);
  });

  it('coalesces unknown-kid refreshes, negative-caches misses, and allows rotation after cooldown', async () => {
    let clock = nowSeconds * 1000;
    let cachedKeys = [rsaJwk];
    let latestKeys = cachedKeys;
    let refreshes = 0;
    const source = Object.assign(async () => ({ keys: cachedKeys }), {
      refresh: async () => {
        refreshes += 1;
        cachedKeys = latestKeys;
        return { keys: cachedKeys };
      },
    });
    const authorize = createOidcMcpHttpAuthorizer(
      options(source, {
        now: () => clock,
        unknownKeyRefreshCooldownMs: 5_000,
        negativeKidTtlMs: 5_000,
        maxNegativeKids: 1_024,
      }),
    );
    await expect(
      authorize(
        request(`Bearer ${token({ alg: 'RS256', kid: 'rsa-1' }, claims(), rsa.privateKey)}`),
      ),
    ).resolves.toMatchObject({ subject: 'workload-1' });
    for (let index = 0; index < 100; index += 1) {
      await expect(
        authorize(
          request(
            `Bearer ${token({ alg: 'RS256', kid: `bogus-${index}` }, claims(), rsa.privateKey)}`,
          ),
        ),
      ).resolves.toBeUndefined();
    }
    expect(refreshes).toBe(1);
    await expect(
      authorize(
        request(`Bearer ${token({ alg: 'RS256', kid: 'bogus-0' }, claims(), rsa.privateKey)}`),
      ),
    ).resolves.toBeUndefined();
    expect(refreshes).toBe(1);

    clock += 5_000;
    latestKeys = [
      rsaJwk,
      { ...rsaNext.publicKey.export({ format: 'jwk' }), kid: 'rsa-2', alg: 'RS256', use: 'sig' },
    ];
    await expect(
      authorize(
        request(`Bearer ${token({ alg: 'RS256', kid: 'rsa-2' }, claims(), rsaNext.privateKey)}`),
      ),
    ).resolves.toMatchObject({ subject: 'workload-1' });
    expect(refreshes).toBe(2);
  });

  it('bounds the negative kid cache and shares one refresh across concurrent key rotations', async () => {
    const cachedKeys = [rsaJwk];
    let refreshes = 0;
    const boundedSource = Object.assign(async () => ({ keys: cachedKeys }), {
      refresh: async () => {
        refreshes += 1;
        return { keys: cachedKeys };
      },
    });
    const bounded = createOidcMcpHttpAuthorizer(
      options(boundedSource, {
        unknownKeyRefreshCooldownMs: 0,
        negativeKidTtlMs: 60_000,
        maxNegativeKids: 2,
      }),
    );
    const unknown = (kid: string) =>
      bounded(request(`Bearer ${token({ alg: 'RS256', kid }, claims(), rsa.privateKey)}`));
    await unknown('a');
    expect(refreshes).toBe(1);
    await unknown('a');
    expect(refreshes).toBe(1);
    await unknown('b');
    expect(refreshes).toBe(2);
    await unknown('c');
    expect(refreshes).toBe(3);
    await unknown('a');
    expect(refreshes).toBe(4);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve;
    });
    let sharedRefreshes = 0;
    const rotating = Object.assign(async () => ({ keys: [rsaJwk] }), {
      refresh: async () => {
        sharedRefreshes += 1;
        markRefreshStarted();
        await gate;
        return {
          keys: [
            rsaJwk,
            {
              ...rsaNext.publicKey.export({ format: 'jwk' }),
              kid: 'rsa-2',
              alg: 'RS256',
              use: 'sig',
            },
          ],
        };
      },
    });
    const authorize = createOidcMcpHttpAuthorizer(options(rotating));
    const nextToken = request(
      `Bearer ${token({ alg: 'RS256', kid: 'rsa-2' }, claims(), rsaNext.privateKey)}`,
    );
    const first = authorize(nextToken);
    await refreshStarted;
    const second = authorize(nextToken);
    await Promise.resolve();
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ subject: 'workload-1' }),
      expect.objectContaining({ subject: 'workload-1' }),
    ]);
    expect(sharedRefreshes).toBe(1);
  });

  it('enforces issuer, audience, exp, nbf, iat, token age and required identity claims', async () => {
    const authorize = createOidcMcpHttpAuthorizer(options(undefined, { maxTokenAgeSeconds: 120 }));
    const signClaims = (overrides: Record<string, unknown>) =>
      request(`Bearer ${token({ alg: 'RS256', kid: 'rsa-1' }, claims(overrides), rsa.privateKey)}`);
    await expect(
      authorize(signClaims({ iss: 'https://attacker.example' })),
    ).resolves.toBeUndefined();
    await expect(authorize(signClaims({ aud: ['unrelated'] }))).resolves.toBeUndefined();
    await expect(authorize(signClaims({ exp: nowSeconds - 61 }))).resolves.toBeUndefined();
    await expect(authorize(signClaims({ nbf: nowSeconds + 61 }))).resolves.toBeUndefined();
    await expect(authorize(signClaims({ iat: nowSeconds + 61 }))).resolves.toBeUndefined();
    await expect(authorize(signClaims({ iat: nowSeconds - 181 }))).resolves.toBeUndefined();
    await expect(authorize(signClaims({ iat: undefined }))).resolves.toBeUndefined();
    await expect(authorize(signClaims({ tenant_id: undefined }))).resolves.toBeUndefined();
    await expect(authorize(signClaims({ workspace_id: '' }))).resolves.toBeUndefined();
    await expect(authorize(signClaims({ sub: undefined }))).resolves.toBeUndefined();
    await expect(
      authorize(signClaims({ scope: ['workflow:read', 'INVALID SCOPE'] })),
    ).resolves.toBeUndefined();
    await expect(
      authorize(signClaims({ exp: nowSeconds + 1, nbf: nowSeconds, iat: nowSeconds })),
    ).resolves.toMatchObject({
      subject: 'workload-1',
    });
  });

  it('ignores non-Bearer or malformed requests without fetching keys and validates configuration', async () => {
    const jwks = vi.fn(async () => ({ keys: [rsaJwk] }));
    const authorize = createOidcMcpHttpAuthorizer(options(jwks));
    await expect(authorize(request())).resolves.toBeUndefined();
    await expect(authorize(request('Basic dXNlcjpwYXNz'))).resolves.toBeUndefined();
    await expect(authorize(request('Bearer not-a-jwt'))).resolves.toBeUndefined();
    await expect(authorize(request(`Bearer ${'a'.repeat(20_000)}`))).resolves.toBeUndefined();
    await expect(authorize(request('Bearer a.b.c'))).resolves.toBeUndefined();
    expect(jwks).not.toHaveBeenCalled();
    expect(() =>
      createOidcMcpHttpAuthorizer(options(undefined, { issuer: 'http://issuer.example' })),
    ).toThrow('MCP_HTTP_OIDC_CONFIG_INVALID');
    expect(() => createOidcMcpHttpAuthorizer(options(undefined, { audience: [] }))).toThrow(
      'MCP_HTTP_OIDC_CONFIG_INVALID',
    );
    expect(() =>
      createOidcMcpHttpAuthorizer(options(undefined, { clockSkewSeconds: 301 })),
    ).toThrow('MCP_HTTP_OIDC_CONFIG_INVALID');
    expect(() =>
      createOidcMcpHttpAuthorizer(options(undefined, { tenantIdClaim: 'bad claim' })),
    ).toThrow('MCP_HTTP_OIDC_CONFIG_INVALID');
    expect(() =>
      createOidcMcpHttpAuthorizer(options(undefined, { unknownKeyRefreshCooldownMs: -1 })),
    ).toThrow('MCP_HTTP_OIDC_CONFIG_INVALID');
    expect(() => createOidcMcpHttpAuthorizer(options(undefined, { maxNegativeKids: 0 }))).toThrow(
      'MCP_HTTP_OIDC_CONFIG_INVALID',
    );
  });
});
