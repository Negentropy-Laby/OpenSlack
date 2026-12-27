import type { JsonWebKey } from 'node:crypto';
import type { OidcJwks, OidcJwksSource } from './http-oidc.js';

type FetchImplementation = (input: string, init?: RequestInit) => Promise<Response>;

export interface CreateOidcJwksProviderOptions {
  /** Exact HTTPS issuer; no trailing slash, query, fragment or userinfo. */
  readonly issuer: string;
  readonly fetch?: FetchImplementation;
  readonly now?: () => number;
  readonly cacheTtlMs?: number;
  readonly timeoutMs?: number;
  readonly maximumResponseBytes?: number;
}

const OIDC_ERROR = 'MCP_HTTP_OIDC_JWKS_UNAVAILABLE';
const SAFE_ALGORITHMS = new Set(['RS256', 'ES256']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function boundedJson(response: Response, maximumBytes: number): Promise<unknown> {
  if (response.status !== 200) throw new Error(OIDC_ERROR);
  const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json' && contentType !== 'application/jwk-set+json') {
    throw new Error(OIDC_ERROR);
  }
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    if (!/^[0-9]{1,12}$/u.test(declared) || Number(declared) > maximumBytes) {
      throw new Error(OIDC_ERROR);
    }
  }
  let bytes: Buffer;
  if (response.body !== null) {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maximumBytes) throw new Error(OIDC_ERROR);
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    bytes = Buffer.concat(chunks, total);
  } else {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maximumBytes) throw new Error(OIDC_ERROR);
    bytes = buffer;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new Error(OIDC_ERROR);
  }
}

function validateJwks(value: Record<string, unknown>): OidcJwks {
  const { keys } = value;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 1024) throw new Error(OIDC_ERROR);
  const validated: JsonWebKey[] = [];
  for (const candidate of keys) {
    if (!isRecord(candidate)) continue;
    if ('d' in candidate) throw new Error(OIDC_ERROR);
    const kid = candidate.kid;
    if (typeof kid !== 'string' || kid.length === 0 || kid.length > 256) continue;
    if (candidate.kty !== 'RSA' && candidate.kty !== 'EC') continue;
    if (candidate.kty === 'EC' && candidate.crv !== 'P-256') continue;
    if (candidate.use !== undefined && candidate.use !== 'sig') continue;
    if (candidate.alg !== undefined) {
      if (typeof candidate.alg !== 'string' || !SAFE_ALGORITHMS.has(candidate.alg)) continue;
    }
    validated.push(Object.freeze({ ...candidate }) as JsonWebKey);
  }
  if (validated.length === 0) throw new Error(OIDC_ERROR);
  return Object.freeze({ keys: Object.freeze(validated) });
}

/**
 * Fetches OIDC discovery and JWKS over HTTPS with bounded response bodies,
 * redirect rejection, TTL caching and single-flight refresh. The returned
 * function is directly consumable as createOidcMcpHttpAuthorizer(...).jwks.
 */
export function createOidcJwksProvider(options: CreateOidcJwksProviderOptions): OidcJwksSource {
  const fetchImplementation = options.fetch ?? globalThis.fetch.bind(globalThis);
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? 300_000;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maximumResponseBytes = options.maximumResponseBytes ?? 512 * 1024;
  let issuerUrl: URL;
  try {
    issuerUrl = new URL(options.issuer);
  } catch {
    throw new Error('MCP_HTTP_OIDC_PROVIDER_CONFIG_INVALID');
  }
  if (
    typeof options.issuer !== 'string' ||
    issuerUrl.protocol !== 'https:' ||
    issuerUrl.username !== '' ||
    issuerUrl.password !== '' ||
    issuerUrl.search !== '' ||
    issuerUrl.hash !== '' ||
    options.issuer.endsWith('/') ||
    (typeof options.fetch === 'function' && typeof fetchImplementation !== 'function') ||
    !Number.isInteger(cacheTtlMs) ||
    cacheTtlMs < 1_000 ||
    cacheTtlMs > 3_600_000 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > 30_000 ||
    !Number.isInteger(maximumResponseBytes) ||
    maximumResponseBytes < 1024 ||
    maximumResponseBytes > 4 * 1024 * 1024
  ) {
    throw new Error('MCP_HTTP_OIDC_PROVIDER_CONFIG_INVALID');
  }
  const discoveryUrl = `${options.issuer}/.well-known/openid-configuration`;
  let cached: { readonly expiresAt: number; readonly jwks: OidcJwks } | undefined;
  let inflight: Promise<OidcJwks> | undefined;

  async function requestJson(url: string, maximumBytes: number): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImplementation(url, {
        method: 'GET',
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      return await boundedJson(response, maximumBytes);
    } catch {
      throw new Error(OIDC_ERROR);
    } finally {
      clearTimeout(timer);
    }
  }

  async function load(): Promise<OidcJwks> {
    const discovery = await requestJson(discoveryUrl, maximumResponseBytes);
    if (
      !isRecord(discovery) ||
      discovery.issuer !== options.issuer ||
      typeof discovery.jwks_uri !== 'string'
    ) {
      throw new Error(OIDC_ERROR);
    }
    let jwksUrl: URL;
    try {
      jwksUrl = new URL(discovery.jwks_uri);
    } catch {
      throw new Error(OIDC_ERROR);
    }
    if (
      jwksUrl.protocol !== 'https:' ||
      jwksUrl.username !== '' ||
      jwksUrl.password !== '' ||
      jwksUrl.hash !== '' ||
      discovery.jwks_uri !== jwksUrl.href
    ) {
      throw new Error(OIDC_ERROR);
    }
    const raw = await requestJson(jwksUrl.href, maximumResponseBytes);
    if (!isRecord(raw)) throw new Error(OIDC_ERROR);
    const jwks = validateJwks(raw);
    const at = now();
    if (!Number.isFinite(at) || at < 0) throw new Error(OIDC_ERROR);
    cached = Object.freeze({ expiresAt: at + cacheTtlMs, jwks });
    return jwks;
  }

  async function refresh(): Promise<OidcJwks> {
    if (inflight !== undefined) return inflight;
    const operation = load();
    inflight = operation;
    try {
      return await operation;
    } finally {
      if (inflight === operation) inflight = undefined;
    }
  }

  const provider = async (): Promise<OidcJwks> => {
    const at = now();
    if (!Number.isFinite(at) || at < 0) throw new Error(OIDC_ERROR);
    if (cached !== undefined && at < cached.expiresAt) return cached.jwks;
    return refresh();
  };
  provider.refresh = refresh;
  return provider;
}
