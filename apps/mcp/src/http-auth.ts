import type { IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';
import type { OpenSlackMcpHttpPrincipal } from './http-host.js';

const CERTIFICATE_SHA256 = /^[0-9a-f]{64}$/u;
const SAFE_SCOPE = /^[a-z][a-z0-9_.:-]{1,127}$/u;

export interface OpenSlackMcpMtlsBinding {
  /** Lowercase SHA-256 of the DER certificate, optionally prefixed by sha256:. */
  readonly certificateSha256: string;
  readonly principal: OpenSlackMcpHttpPrincipal;
}

function normalizeFingerprint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const lowered = value.toLowerCase();
  const normalized = (lowered.startsWith('sha256:') ? lowered.slice(7) : lowered).replaceAll(
    ':',
    '',
  );
  return CERTIFICATE_SHA256.test(normalized) ? normalized : undefined;
}

function validateBinding(binding: OpenSlackMcpMtlsBinding): {
  readonly fingerprint: string;
  readonly principal: OpenSlackMcpHttpPrincipal;
} {
  const fingerprint = normalizeFingerprint(binding.certificateSha256);
  const principal = binding.principal;
  if (
    fingerprint === undefined ||
    principal === null ||
    typeof principal !== 'object' ||
    typeof principal.subject !== 'string' ||
    principal.subject.length === 0 ||
    principal.subject.length > 256 ||
    typeof principal.workspaceId !== 'string' ||
    principal.workspaceId.length === 0 ||
    principal.workspaceId.length > 160 ||
    typeof principal.tenantId !== 'string' ||
    principal.tenantId.length === 0 ||
    principal.tenantId.length > 160 ||
    !Array.isArray(principal.scopes) ||
    principal.scopes.length > 256 ||
    !principal.scopes.every((scope) => typeof scope === 'string' && SAFE_SCOPE.test(scope))
  ) {
    throw new Error('MCP_HTTP_MTLS_BINDING_INVALID');
  }
  return {
    fingerprint,
    principal: Object.freeze({
      subject: principal.subject,
      workspaceId: principal.workspaceId,
      tenantId: principal.tenantId,
      scopes: Object.freeze([...new Set(principal.scopes)]),
    }),
  };
}

/**
 * Maps an already chain-verified mutual-TLS peer certificate to one static
 * server-side principal binding. The HTTP server must be configured with
 * requestCert=true and rejectUnauthorized=true against the trusted CA; this
 * function deliberately never reads a client-supplied identity header.
 */
export function createMtlsMcpHttpAuthorizer(
  bindings: readonly OpenSlackMcpMtlsBinding[],
): (request: IncomingMessage) => Promise<OpenSlackMcpHttpPrincipal | undefined> {
  if (!Array.isArray(bindings) || bindings.length > 10_000) {
    throw new Error('MCP_HTTP_MTLS_CONFIG_INVALID');
  }
  const byCertificate = new Map<string, OpenSlackMcpHttpPrincipal>();
  for (const binding of bindings) {
    const validated = validateBinding(binding);
    if (byCertificate.has(validated.fingerprint)) {
      throw new Error('MCP_HTTP_MTLS_BINDING_DUPLICATE');
    }
    byCertificate.set(validated.fingerprint, validated.principal);
  }
  return async (request) => {
    const socket = request.socket as Partial<TLSSocket> | undefined;
    if (
      socket === undefined ||
      socket.encrypted !== true ||
      socket.authorized !== true ||
      (socket.authorizationError !== null && socket.authorizationError !== undefined) ||
      typeof socket.getPeerCertificate !== 'function'
    ) {
      return undefined;
    }
    let fingerprint: string | undefined;
    try {
      const certificate = socket.getPeerCertificate(true);
      fingerprint = normalizeFingerprint(certificate?.fingerprint256);
    } catch {
      return undefined;
    }
    if (fingerprint === undefined) return undefined;
    const principal = byCertificate.get(fingerprint);
    if (principal === undefined) return undefined;
    return Object.freeze({ ...principal, scopes: Object.freeze([...principal.scopes]) });
  };
}
