import { describe, expect, it } from 'vitest';
import { createOidcJwksProvider } from '../oidc-jwks.js';

const issuer = 'https://issuer.example';
const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
const jwksUrl = `${issuer}/keys`;
const publicJwk = { kty: 'RSA', kid: 'rsa-1', alg: 'RS256', use: 'sig', n: 'example', e: 'AQAB' };

function json(value: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

function discovery(): Record<string, unknown> {
  return { issuer, jwks_uri: jwksUrl };
}

function provider(
  fetch: (input: string, init?: RequestInit) => Promise<Response>,
  overrides: Partial<Parameters<typeof createOidcJwksProvider>[0]> = {},
) {
  return createOidcJwksProvider({ issuer, fetch, now: () => 0, cacheTtlMs: 1000, ...overrides });
}

describe('OIDC discovery and JWKS provider', () => {
  it('fetches discovery and JWKS over HTTPS, caches until TTL and returns frozen public keys', async () => {
    let at = 0;
    const requests: Array<{ url: string; redirect: string | undefined }> = [];
    const jwks = provider(
      async (url, init) => {
        requests.push({ url, redirect: init?.redirect });
        return json(url === discoveryUrl ? discovery() : { keys: [publicJwk] });
      },
      { now: () => at },
    );
    const first = await jwks();
    expect(first.keys).toEqual([publicJwk]);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.keys)).toBe(true);
    expect(Object.isFrozen(first.keys[0])).toBe(true);
    expect(requests).toEqual([
      { url: discoveryUrl, redirect: 'error' },
      { url: jwksUrl, redirect: 'error' },
    ]);

    await jwks();
    expect(requests).toHaveLength(2);
    at = 999;
    await jwks();
    expect(requests).toHaveLength(2);
    at = 1000;
    await jwks();
    expect(requests).toHaveLength(4);
  });

  it('single-flights concurrent refreshes and retries after failures without caching errors', async () => {
    let calls = 0;
    let fail = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const jwks = provider(async (url) => {
      calls += 1;
      if (fail)
        return new Response('unavailable', {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      if (calls === 1) await gate;
      return json(url === discoveryUrl ? discovery() : { keys: [publicJwk] });
    });
    const pending = Array.from({ length: 12 }, () => jwks());
    release();
    const results = await Promise.all(pending);
    expect(results.every((value) => value.keys.length === 1)).toBe(true);
    expect(calls).toBe(2);

    fail = true;
    const jwksAfterExpiry = provider(
      async (url) => {
        calls += 1;
        if (fail) return new Response('unavailable', { status: 503 });
        return json(url === discoveryUrl ? discovery() : { keys: [publicJwk] });
      },
      { cacheTtlMs: 1000 },
    );
    await expect(jwksAfterExpiry()).rejects.toThrow('MCP_HTTP_OIDC_JWKS_UNAVAILABLE');
    fail = false;
    await expect(jwksAfterExpiry()).resolves.toMatchObject({ keys: [publicJwk] });
  });

  it('forces a single-flight refresh outside the TTL and replaces the positive cache', async () => {
    let calls = 0;
    let keys = [publicJwk];
    const jwks = provider(async (url) => {
      calls += 1;
      return json(url === discoveryUrl ? discovery() : { keys });
    });
    expect((await jwks()).keys[0]?.kid).toBe('rsa-1');
    expect((await jwks()).keys[0]?.kid).toBe('rsa-1');
    expect(calls).toBe(2);

    const next = { ...publicJwk, kid: 'rsa-2' };
    keys = [next];
    const refreshed = await Promise.all([
      jwks.refresh?.() ?? Promise.reject(new Error('missing refresh')),
      jwks.refresh?.() ?? Promise.reject(new Error('missing refresh')),
    ]);
    expect(refreshed.map((value) => value.keys[0]?.kid)).toEqual(['rsa-2', 'rsa-2']);
    expect(calls).toBe(4);
    expect((await jwks()).keys[0]?.kid).toBe('rsa-2');
    expect(calls).toBe(4);
  });

  it('skips unusable public keys in mixed JWKS sets but rejects private material anywhere', async () => {
    const mixed = [
      { ...publicJwk, kid: 'enc-1', use: 'enc', alg: 'RSA-OAEP-256' },
      { kty: 'OKP', kid: 'ed-1', crv: 'Ed25519', alg: 'EdDSA', use: 'sig' },
      { ...publicJwk, kid: 'ps-1', alg: 'PS256', use: 'sig' },
      publicJwk,
    ];
    const jwks = provider(async (url) =>
      json(url === discoveryUrl ? discovery() : { keys: mixed }),
    );
    expect((await jwks()).keys).toEqual([publicJwk]);

    const withPrivate = provider(async (url) =>
      json(
        url === discoveryUrl
          ? discovery()
          : { keys: [publicJwk, { ...publicJwk, kid: 'private', d: 'private-material' }] },
      ),
    );
    await expect(withPrivate()).rejects.toThrow('MCP_HTTP_OIDC_JWKS_UNAVAILABLE');
  });

  it('rejects wrong issuer, insecure JWKS URI, bad content type, oversized bodies and private keys', async () => {
    const cases: Array<(url: string) => Response> = [
      () => json({ issuer: 'https://attacker.example', jwks_uri: jwksUrl }),
      () => json({ issuer, jwks_uri: 'http://issuer.example/keys' }),
      (url) =>
        url === discoveryUrl
          ? json(discovery())
          : new Response(JSON.stringify({ keys: [publicJwk] }), {
              headers: { 'content-type': 'text/plain' },
            }),
      () => json(discovery(), { headers: { 'content-length': '999999' } }),
      () => new Response('not-json', { headers: { 'content-type': 'application/json' } }),
      (url) =>
        json(
          url === discoveryUrl ? discovery() : { keys: [{ ...publicJwk, d: 'private-material' }] },
        ),
      (url) => json(url === discoveryUrl ? discovery() : { keys: [{ ...publicJwk, use: 'enc' }] }),
      (url) =>
        json(url === discoveryUrl ? discovery() : { keys: [{ ...publicJwk, alg: 'HS256' }] }),
      (url) => json(url === discoveryUrl ? discovery() : { keys: [{ ...publicJwk, kid: '' }] }),
    ];
    for (const fetcher of cases) {
      const jwks = provider(async (url) => fetcher(url), { maximumResponseBytes: 1024 });
      await expect(jwks()).rejects.toThrow('MCP_HTTP_OIDC_JWKS_UNAVAILABLE');
    }
    const oversized = provider(
      async (url) =>
        url === discoveryUrl
          ? json(discovery())
          : new Response(JSON.stringify({ keys: [publicJwk], padding: 'x'.repeat(2000) }), {
              headers: { 'content-type': 'application/json' },
            }),
      { maximumResponseBytes: 1024 },
    );
    await expect(oversized()).rejects.toThrow('MCP_HTTP_OIDC_JWKS_UNAVAILABLE');
  });

  it('rejects unsafe provider configuration before any network request', () => {
    const fetch = async () => json({});
    expect(() => createOidcJwksProvider({ issuer: 'http://issuer.example', fetch })).toThrow(
      'MCP_HTTP_OIDC_PROVIDER_CONFIG_INVALID',
    );
    expect(() => createOidcJwksProvider({ issuer: 'https://issuer.example/', fetch })).toThrow(
      'MCP_HTTP_OIDC_PROVIDER_CONFIG_INVALID',
    );
    expect(() => createOidcJwksProvider({ issuer, fetch, cacheTtlMs: 999 })).toThrow(
      'MCP_HTTP_OIDC_PROVIDER_CONFIG_INVALID',
    );
    expect(() => createOidcJwksProvider({ issuer, fetch, timeoutMs: 1 })).toThrow(
      'MCP_HTTP_OIDC_PROVIDER_CONFIG_INVALID',
    );
    expect(() => createOidcJwksProvider({ issuer, fetch, maximumResponseBytes: 100 })).toThrow(
      'MCP_HTTP_OIDC_PROVIDER_CONFIG_INVALID',
    );
  });
});
