import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { OpenSlackMcpHttpPrincipal } from './http-host.js';

const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const SAFE_SCOPE = /^[a-z][a-z0-9_.:-]{1,127}$/u;
const ALLOWED_ALGORITHMS = new Set(['RS256', 'ES256']);

export interface OidcJwks {
  readonly keys: readonly JsonWebKey[];
}

export interface OidcJwksSource {
  (): Promise<OidcJwks>;
  /** Optional out-of-band refresh for key rotation; must bypass positive TTL. */
  readonly refresh?: () => Promise<OidcJwks>;
}

export interface CreateOidcMcpHttpAuthorizerOptions {
  readonly issuer: string;
  readonly audience: string | readonly string[];
  /** Usually wraps cached discovery/JWKS loading; must return public keys only. */
  readonly jwks: OidcJwksSource;
  readonly now?: () => number;
  readonly clockSkewSeconds?: number;
  readonly maxTokenAgeSeconds?: number;
  readonly maxTokenBytes?: number;
  readonly tenantIdClaim?: string;
  readonly workspaceIdClaim?: string;
  readonly scopeClaim?: string;
  readonly unknownKeyRefreshCooldownMs?: number;
  readonly negativeKidTtlMs?: number;
  readonly maxNegativeKids?: number;
}

type JsonRecord = Record<string, unknown>;

function nonemptyBounded(value: unknown, maximum: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum
    ? value
    : undefined;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeSegment(segment: string, maxBytes: number): Buffer | undefined {
  if (!BASE64URL.test(segment)) return undefined;
  const decoded = Buffer.from(segment, 'base64url');
  if (decoded.length === 0 || decoded.length > maxBytes) return undefined;
  if (decoded.toString('base64url') !== segment) return undefined;
  return decoded;
}

function parseJsonSegment(segment: string, maxBytes: number): JsonRecord | undefined {
  const decoded = decodeSegment(segment, maxBytes);
  if (decoded === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(decoded.toString('utf8'));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function numericDate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function claimScopes(value: unknown): string[] | undefined {
  const values = typeof value === 'string' ? value.split(/\s+/u).filter(Boolean) : value;
  if (!Array.isArray(values) || values.length > 256) return undefined;
  const scopes: string[] = [];
  for (const scope of values) {
    if (typeof scope !== 'string' || !SAFE_SCOPE.test(scope)) return undefined;
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  return scopes;
}

function bearerToken(request: IncomingMessage, maxBytes: number): string | undefined {
  const header = request.headers?.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
  const token = header.slice(7);
  if (token.length === 0 || token.length > maxBytes || /\s/u.test(token)) return undefined;
  return token;
}

/**
 * Verifies compact OIDC JWTs using only asymmetric algorithms and derives MCP
 * principal scope from verified claims. The JWKS provider must fetch trusted
 * issuer metadata; malformed, unknown-key, expired and cross-issuer tokens all
 * fail closed without consulting request-supplied identity headers.
 */
export function createOidcMcpHttpAuthorizer(
  options: CreateOidcMcpHttpAuthorizerOptions,
): (request: IncomingMessage) => Promise<OpenSlackMcpHttpPrincipal | undefined> {
  const issuer = nonemptyBounded(options.issuer, 2048);
  if (issuer === undefined || !issuer.startsWith('https://')) {
    throw new Error('MCP_HTTP_OIDC_CONFIG_INVALID');
  }
  const audiences = typeof options.audience === 'string' ? [options.audience] : options.audience;
  if (
    !Array.isArray(audiences) ||
    audiences.length === 0 ||
    audiences.length > 32 ||
    !audiences.every((value) => nonemptyBounded(value, 512) !== undefined)
  ) {
    throw new Error('MCP_HTTP_OIDC_CONFIG_INVALID');
  }
  const now = options.now ?? Date.now;
  const clockSkewSeconds = options.clockSkewSeconds ?? 60;
  const maxTokenBytes = options.maxTokenBytes ?? 16 * 1024;
  const maxTokenAgeSeconds = options.maxTokenAgeSeconds;
  const tenantIdClaim = options.tenantIdClaim ?? 'tenant_id';
  const workspaceIdClaim = options.workspaceIdClaim ?? 'workspace_id';
  const scopeClaim = options.scopeClaim ?? 'scope';
  const refreshCooldownMs = options.unknownKeyRefreshCooldownMs ?? 5_000;
  const negativeKidTtlMs = options.negativeKidTtlMs ?? 5_000;
  const maxNegativeKids = options.maxNegativeKids ?? 1_024;
  if (
    typeof options.jwks !== 'function' ||
    !Number.isFinite(clockSkewSeconds) ||
    clockSkewSeconds < 0 ||
    clockSkewSeconds > 300 ||
    !Number.isInteger(maxTokenBytes) ||
    maxTokenBytes < 512 ||
    maxTokenBytes > 64 * 1024 ||
    (maxTokenAgeSeconds !== undefined &&
      (!Number.isFinite(maxTokenAgeSeconds) ||
        maxTokenAgeSeconds <= 0 ||
        maxTokenAgeSeconds > 86_400)) ||
    !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/u.test(tenantIdClaim) ||
    !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/u.test(workspaceIdClaim) ||
    !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/u.test(scopeClaim) ||
    !Number.isInteger(refreshCooldownMs) ||
    refreshCooldownMs < 0 ||
    refreshCooldownMs > 300_000 ||
    !Number.isInteger(negativeKidTtlMs) ||
    negativeKidTtlMs < 1 ||
    negativeKidTtlMs > 300_000 ||
    !Number.isInteger(maxNegativeKids) ||
    maxNegativeKids < 1 ||
    maxNegativeKids > 4_096
  ) {
    throw new Error('MCP_HTTP_OIDC_CONFIG_INVALID');
  }
  const negativeKids = new Map<string, number>();
  let lastRefreshAt = Number.NEGATIVE_INFINITY;
  let inflightRefresh: Promise<OidcJwks> | undefined;
  const hasNegativeKid = (key: string, at: number): boolean => {
    const expiresAt = negativeKids.get(key);
    if (expiresAt === undefined) return false;
    if (at >= expiresAt) {
      negativeKids.delete(key);
      return false;
    }
    negativeKids.delete(key);
    negativeKids.set(key, expiresAt);
    return true;
  };
  const rememberNegativeKid = (key: string, at: number): void => {
    if (negativeKids.size >= maxNegativeKids) {
      const oldest = negativeKids.keys().next().value;
      if (oldest !== undefined) negativeKids.delete(oldest);
    }
    negativeKids.set(key, at + negativeKidTtlMs);
  };
  return async (request) => {
    try {
      const token = bearerToken(request, maxTokenBytes);
      if (token === undefined) return undefined;
      const parts = token.split('.');
      if (parts.length !== 3) return undefined;
      const [encodedHeader, encodedClaims, encodedSignature] = parts as [string, string, string];
      const header = parseJsonSegment(encodedHeader, 2048);
      const claims = parseJsonSegment(encodedClaims, 8192);
      const signature = decodeSegment(encodedSignature, 1024);
      if (header === undefined || claims === undefined || signature === undefined) return undefined;
      const algorithm = header.alg;
      if (typeof algorithm !== 'string' || !ALLOWED_ALGORITHMS.has(algorithm)) return undefined;
      if (header.typ !== undefined) {
        if (
          typeof header.typ !== 'string' ||
          !['jwt', 'at+jwt'].includes(header.typ.toLowerCase())
        ) {
          return undefined;
        }
      }
      let kid: string | undefined;
      if (Object.hasOwn(header, 'kid')) {
        if (
          typeof header.kid !== 'string' ||
          header.kid.length === 0 ||
          header.kid.length > 256 ||
          /[\u0000-\u001f\u007f]/u.test(header.kid)
        ) {
          return undefined;
        }
        kid = header.kid;
      }
      const selectKey = async (
        jwks: OidcJwks,
      ): Promise<ReturnType<typeof createPublicKey> | undefined> => {
        if (
          !isRecord(jwks) ||
          !Array.isArray(jwks.keys) ||
          jwks.keys.length === 0 ||
          jwks.keys.length > 1024
        ) {
          return undefined;
        }
        const compatible = jwks.keys.filter((candidate) => {
          if (!isRecord(candidate) || 'd' in candidate) return false;
          if (candidate.kty !== (algorithm === 'RS256' ? 'RSA' : 'EC')) return false;
          if (algorithm === 'ES256' && candidate.crv !== 'P-256') return false;
          if (candidate.use !== undefined && candidate.use !== 'sig') return false;
          if (candidate.alg !== undefined && candidate.alg !== algorithm) return false;
          if (typeof candidate.kid !== 'string' || candidate.kid.length === 0) return false;
          return kid === undefined ? true : candidate.kid === kid;
        });
        if (compatible.length !== 1) return undefined;
        try {
          return createPublicKey({ key: compatible[0] as JsonWebKey, format: 'jwk' });
        } catch {
          return undefined;
        }
      };
      let publicKey = await selectKey(await options.jwks());
      if (publicKey === undefined && options.jwks.refresh !== undefined) {
        const refreshNow = now();
        const negativeKey = kid === undefined ? 'kidless' : `kid:${kid}`;
        if (
          Number.isFinite(refreshNow) &&
          refreshNow >= 0 &&
          !hasNegativeKid(negativeKey, refreshNow)
        ) {
          if (inflightRefresh !== undefined) {
            try {
              publicKey = await selectKey(await inflightRefresh);
            } catch {
              publicKey = undefined;
            }
          } else if (
            lastRefreshAt === Number.NEGATIVE_INFINITY ||
            refreshNow - lastRefreshAt >= refreshCooldownMs
          ) {
            lastRefreshAt = refreshNow;
            const operation = options.jwks.refresh();
            inflightRefresh = operation;
            try {
              const refreshed = await operation;
              publicKey = await selectKey(refreshed);
              if (publicKey === undefined) rememberNegativeKid(negativeKey, refreshNow);
            } catch {
              publicKey = undefined;
            } finally {
              if (inflightRefresh === operation) inflightRefresh = undefined;
            }
          }
        }
      }
      if (publicKey === undefined) return undefined;
      const signed = Buffer.from(`${encodedHeader}.${encodedClaims}`, 'ascii');
      let valid = false;
      try {
        valid =
          algorithm === 'RS256'
            ? verify('RSA-SHA256', signed, publicKey, signature)
            : verify('sha256', signed, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
      } catch {
        valid = false;
      }
      if (!valid) return undefined;

      const at = now();
      if (!Number.isFinite(at) || claims.iss !== issuer) return undefined;
      const audience = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
      if (
        !Array.isArray(audience) ||
        !audience.some((item) => typeof item === 'string' && audiences.includes(item))
      ) {
        return undefined;
      }
      const exp = numericDate(claims.exp);
      if (exp === undefined || at >= (exp + clockSkewSeconds) * 1000) return undefined;
      const nbf = claims.nbf === undefined ? undefined : numericDate(claims.nbf);
      if (claims.nbf !== undefined && nbf === undefined) return undefined;
      if (nbf !== undefined && at + clockSkewSeconds * 1000 < nbf * 1000) return undefined;
      const iat = claims.iat === undefined ? undefined : numericDate(claims.iat);
      if (claims.iat !== undefined && iat === undefined) return undefined;
      if (iat !== undefined && at + clockSkewSeconds * 1000 < iat * 1000) return undefined;
      if (
        maxTokenAgeSeconds !== undefined &&
        (iat === undefined || at - iat * 1000 > (maxTokenAgeSeconds + clockSkewSeconds) * 1000)
      ) {
        return undefined;
      }
      const subject = nonemptyBounded(claims.sub, 256);
      const tenantId = nonemptyBounded(claims[tenantIdClaim], 160);
      const workspaceId = nonemptyBounded(claims[workspaceIdClaim], 160);
      const scopes = claimScopes(claims[scopeClaim]);
      if (
        subject === undefined ||
        tenantId === undefined ||
        workspaceId === undefined ||
        scopes === undefined ||
        /[\u0000-\u001f]/u.test(subject) ||
        /[\u0000-\u001f]/u.test(tenantId) ||
        /[\u0000-\u001f]/u.test(workspaceId)
      ) {
        return undefined;
      }
      return Object.freeze({
        subject,
        tenantId,
        workspaceId,
        scopes: Object.freeze(scopes),
      });
    } catch {
      return undefined;
    }
  };
}
