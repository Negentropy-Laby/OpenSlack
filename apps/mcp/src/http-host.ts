import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { OpenSlackMcpContext } from './context.js';
import { createOpenSlackMcpServer, type OpenSlackMcpServer } from './server.js';

const MAX_REQUEST_BYTES = 1024 * 1024;

export interface OpenSlackMcpHttpPrincipal {
  readonly subject: string;
  readonly workspaceId: string;
  readonly tenantId: string;
  readonly scopes: readonly string[];
}

export interface OpenSlackMcpHttpAuditEvent {
  readonly at: string;
  readonly principal?: Pick<OpenSlackMcpHttpPrincipal, 'subject' | 'workspaceId' | 'tenantId'>;
  readonly method: string;
  readonly path: string;
  readonly outcome:
    | 'unauthenticated'
    | 'not_found'
    | 'method_not_allowed'
    | 'request_too_large'
    | 'body_invalid'
    | 'tool_authorized'
    | 'tool_denied'
    | 'rate_limited'
    | 'conflict'
    | 'expired'
    | 'decision_pending'
    | 'completed'
    | 'unavailable';
  readonly toolName?: string;
  readonly challengeId?: string;
}

export interface OpenSlackMcpHttpHostOptions {
  /** Must verify OIDC/mTLS/service identity and bind tenant/workspace server-side. */
  readonly authorize: (request: IncomingMessage) => Promise<OpenSlackMcpHttpPrincipal | undefined>;
  readonly createContext: (principal: OpenSlackMcpHttpPrincipal) => Promise<OpenSlackMcpContext>;
  /** Required scope/policy decision for every MCP tool invocation. */
  readonly authorizeTool: (
    principal: OpenSlackMcpHttpPrincipal,
    toolName: string,
    args: unknown,
  ) => boolean | Promise<boolean>;
  readonly createServer?: (
    context: OpenSlackMcpContext,
    principal: OpenSlackMcpHttpPrincipal,
    request?: IncomingMessage,
  ) => OpenSlackMcpServer;
  /** Receives metadata-only audit events; never receives arguments or credentials. */
  readonly audit?: (event: OpenSlackMcpHttpAuditEvent) => void | Promise<void>;
  /** Optional admission control; false returns 429 without creating a context. */
  readonly rateLimit?: (principal: OpenSlackMcpHttpPrincipal) => boolean | Promise<boolean>;
  readonly workflowApprovalTimeoutMs?: number;
  readonly workflowAuthoringTimeoutMs?: number;
  /** Independent non-agent HTTPS surface, authenticated by its own handler. */
  readonly humanAttestation?: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  readonly maxRequestBytes?: number;
  /** Best-effort operator diagnostics for sampled/dropped rejection telemetry or post-commit audit failure. */
  readonly onAuditDiagnostic?: (diagnostic: {
    readonly kind: 'rejection_audit_dropped' | 'post_commit_audit_failed';
  }) => void;
}

const SCOPE_PATTERN = /^[a-z][a-z0-9_.:-]{1,127}$/u;

/**
 * Builds a deny-by-default exact-tool policy. A tool call is allowed only when
 * the principal carries at least one scope listed for that exact tool name.
 */
export function createScopedToolAuthorizer(
  policy: Readonly<Record<string, readonly string[]>>,
): (principal: OpenSlackMcpHttpPrincipal, toolName: string, args: unknown) => boolean {
  const required = new Map<string, ReadonlySet<string>>();
  for (const [toolName, scopes] of Object.entries(policy)) {
    if (toolName.length === 0 || scopes.length === 0) {
      throw new Error('MCP_HTTP_SCOPE_POLICY_INVALID');
    }
    for (const scope of scopes) {
      if (!SCOPE_PATTERN.test(scope)) throw new Error('MCP_HTTP_SCOPE_POLICY_INVALID');
    }
    required.set(toolName, new Set(scopes));
  }
  return (principal, toolName) => {
    const allowed = required.get(toolName);
    return allowed !== undefined && principal.scopes.some((scope) => allowed.has(scope));
  };
}

export interface OpenSlackMcpRateLimiterOptions {
  readonly capacity: number;
  readonly refillPerSecond: number;
  readonly maxPrincipals?: number;
  readonly now?: () => number;
}

/** Process-local per-principal token bucket; not a distributed quota store. */
export function createMcpHttpRateLimiter(
  options: OpenSlackMcpRateLimiterOptions,
): (principal: OpenSlackMcpHttpPrincipal) => boolean {
  const maxPrincipals = options.maxPrincipals ?? 10_000;
  if (
    !Number.isInteger(options.capacity) ||
    options.capacity < 1 ||
    options.capacity > 100_000 ||
    !Number.isFinite(options.refillPerSecond) ||
    options.refillPerSecond <= 0 ||
    options.refillPerSecond > 100_000 ||
    !Number.isInteger(maxPrincipals) ||
    maxPrincipals < 1 ||
    maxPrincipals > 100_000
  ) {
    throw new Error('MCP_HTTP_RATE_LIMIT_CONFIG_INVALID');
  }
  const now = options.now ?? Date.now;
  const buckets = new Map<string, { tokens: number; updatedAt: number }>();
  return (principal) => {
    const key = `${principal.tenantId}\u0000${principal.workspaceId}\u0000${principal.subject}`;
    const at = now();
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      if (buckets.size >= maxPrincipals) {
        let evict: string | undefined;
        for (const [candidateKey, candidate] of buckets) {
          const available = Math.min(
            options.capacity,
            candidate.tokens +
              (Math.max(0, at - candidate.updatedAt) / 1000) * options.refillPerSecond,
          );
          if (available >= options.capacity) {
            evict = candidateKey;
            break;
          }
        }
        if (evict === undefined) return false;
        buckets.delete(evict);
      }
      bucket = { tokens: options.capacity, updatedAt: at };
      buckets.set(key, bucket);
    } else {
      buckets.delete(key);
      buckets.set(key, bucket);
      const elapsed = Math.max(0, at - bucket.updatedAt) / 1000;
      bucket.tokens = Math.min(options.capacity, bucket.tokens + elapsed * options.refillPerSecond);
      bucket.updatedAt = at;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };
}

function createTokenBudget(capacity: number, refillPerSecond: number): (key?: string) => boolean {
  let tokens = capacity;
  let updatedAt = Date.now();
  return (_key?: string): boolean => {
    const now = Date.now();
    const elapsed = Math.max(0, now - updatedAt) / 1000;
    tokens = Math.min(capacity, tokens + elapsed * refillPerSecond);
    updatedAt = Math.max(updatedAt, now);
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

function peerAuditKey(request: IncomingMessage): string {
  const socket = request.socket as {
    remoteAddress?: string;
    encrypted?: boolean;
    getPeerCertificate?: (detailed?: boolean) => { fingerprint256?: string; fingerprint?: string };
  };
  try {
    const certificate = socket.getPeerCertificate?.(true);
    const fingerprint = certificate?.fingerprint256 ?? certificate?.fingerprint;
    if (typeof fingerprint === 'string' && fingerprint.length > 0) return `cert:${fingerprint}`;
  } catch {
    // Fall back to the transport peer address.
  }
  return `addr:${socket.remoteAddress ?? 'unknown'}`;
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function auditRequestPath(request: IncomingMessage | undefined): string {
  try {
    return new URL(request?.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

function validPrincipal(
  value: OpenSlackMcpHttpPrincipal | undefined,
): value is OpenSlackMcpHttpPrincipal {
  return (
    value !== undefined &&
    typeof value.subject === 'string' &&
    value.subject.length > 0 &&
    value.subject.length <= 256 &&
    typeof value.workspaceId === 'string' &&
    value.workspaceId.length > 0 &&
    value.workspaceId.length <= 160 &&
    typeof value.tenantId === 'string' &&
    value.tenantId.length > 0 &&
    value.tenantId.length <= 160 &&
    Array.isArray(value.scopes) &&
    value.scopes.every((scope) => typeof scope === 'string' && scope.length > 0)
  );
}

async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new Error('MCP_HTTP_REQUEST_TOO_LARGE');
    chunks.push(bytes);
  }
  if (size === 0) throw new Error('MCP_HTTP_BODY_REQUIRED');
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Stateless Streamable HTTP adapter. It has no fallback authorization and
 * creates a fresh MCP server for each authenticated request.
 */
export function createOpenSlackMcpHttpHandler(
  options: OpenSlackMcpHttpHostOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const maxBytes = options.maxRequestBytes ?? MAX_REQUEST_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 16 * 1024 * 1024) {
    throw new Error('MCP_HTTP_CONFIG_INVALID');
  }
  const audit = async (
    principal: OpenSlackMcpHttpPrincipal | undefined,
    outcome: OpenSlackMcpHttpAuditEvent['outcome'],
    request: IncomingMessage,
    toolName?: string,
    challengeId?: string,
  ): Promise<void> => {
    if (!options.audit) return;
    await options.audit({
      at: new Date().toISOString(),
      ...(principal === undefined
        ? {}
        : {
            principal: {
              subject: principal.subject,
              workspaceId: principal.workspaceId,
              tenantId: principal.tenantId,
            },
          }),
      method: /^[A-Z]{1,16}$/u.test(request.method ?? '') ? request.method! : 'OTHER',
      // Audit only the pathname: query strings can contain bearer material.
      path: auditRequestPath(request).slice(0, 2048),
      outcome,
      ...(toolName === undefined ? {} : { toolName }),
      ...(challengeId === undefined ? {} : { challengeId }),
    });
  };
  const createMcpServer = (
    context: OpenSlackMcpContext,
    principal: OpenSlackMcpHttpPrincipal,
    request: IncomingMessage,
  ): OpenSlackMcpServer =>
    options.createServer?.(context, principal, request) ??
    createOpenSlackMcpServer(context, {
      ...(options.workflowApprovalTimeoutMs === undefined
        ? {}
        : { workflowApprovalTimeoutMs: options.workflowApprovalTimeoutMs }),
      ...(options.workflowAuthoringTimeoutMs === undefined
        ? {}
        : { workflowAuthoringTimeoutMs: options.workflowAuthoringTimeoutMs }),
      authorizeTool: async (toolName, args) => {
        const allowed = await options.authorizeTool(principal, toolName, args);
        await audit(principal, allowed ? 'tool_authorized' : 'tool_denied', request, toolName);
        return allowed;
      },
    });
  const failUnavailableRequest = (response: ServerResponse): void => {
    if (!response.headersSent) {
      sendJson(response, 503, { error: 'MCP_HTTP_UNAVAILABLE' });
    } else if (!response.destroyed) {
      response.destroy();
    }
  };
  const rejectionBudget = createTokenBudget(64, 10);
  const preAuthLimiter = createMcpHttpRateLimiter({
    capacity: 128,
    refillPerSecond: 8,
    maxPrincipals: 4_096,
  });
  const sampleAudit = (
    principal: OpenSlackMcpHttpPrincipal | undefined,
    outcome: OpenSlackMcpHttpAuditEvent['outcome'],
    request: IncomingMessage,
  ): void => {
    if (!rejectionBudget()) {
      options.onAuditDiagnostic?.({ kind: 'rejection_audit_dropped' });
      return;
    }
    void audit(principal, outcome, request).catch(() => {
      options.onAuditDiagnostic?.({ kind: 'rejection_audit_dropped' });
    });
  };
  return async (request, response) => {
    try {
      let route: string;
      try {
        route = new URL(request.url ?? '/', 'http://localhost').pathname;
      } catch {
        sendJson(response, 400, { error: 'MCP_HTTP_BODY_INVALID' });
        return;
      }
      if (route === '/human-attestations' || route.startsWith('/human-attestations/')) {
        if (!options.humanAttestation) {
          sendJson(response, 404, { error: 'MCP_HTTP_NOT_FOUND' });
          return;
        }
        try {
          await options.humanAttestation(request, response);
        } catch {
          if (!response.headersSent) {
            sendJson(response, 503, { error: 'MCP_HTTP_UNAVAILABLE' });
          }
        }
        return;
      }
      const peerKey = peerAuditKey(request);
      if (
        !preAuthLimiter({
          subject: peerKey,
          workspaceId: 'preauth',
          tenantId: 'preauth',
          scopes: [],
        })
      ) {
        sampleAudit(undefined, 'rate_limited', request);
        response.setHeader('Retry-After', '1');
        sendJson(response, 429, { error: 'MCP_HTTP_RATE_LIMITED' });
        return;
      }
      let principal: OpenSlackMcpHttpPrincipal | undefined;
      try {
        principal = await options.authorize(request);
      } catch {
        sampleAudit(undefined, 'unauthenticated', request);
        sendJson(response, 401, { error: 'MCP_HTTP_UNAUTHENTICATED' });
        return;
      }
      if (!validPrincipal(principal)) {
        sampleAudit(undefined, 'unauthenticated', request);
        sendJson(response, 401, { error: 'MCP_HTTP_UNAUTHENTICATED' });
        return;
      }
      if (options.rateLimit) {
        let admitted: boolean;
        try {
          admitted = await options.rateLimit(principal);
        } catch {
          await audit(principal, 'unavailable', request);
          sendJson(response, 503, { error: 'MCP_HTTP_UNAVAILABLE' });
          return;
        }
        if (!admitted) {
          sampleAudit(principal, 'rate_limited', request);
          response.setHeader('Retry-After', '1');
          sendJson(response, 429, { error: 'MCP_HTTP_RATE_LIMITED' });
          return;
        }
      }
      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (pathname !== '/mcp') {
        sampleAudit(principal, 'not_found', request);
        sendJson(response, 404, { error: 'MCP_HTTP_NOT_FOUND' });
        return;
      }
      if (request.method !== 'POST') {
        sampleAudit(principal, 'method_not_allowed', request);
        sendJson(response, 405, { error: 'MCP_HTTP_METHOD_NOT_ALLOWED' });
        return;
      }
      let body: unknown;
      try {
        body = await readJson(request, maxBytes);
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'MCP_HTTP_REQUEST_TOO_LARGE';
        await audit(principal, tooLarge ? 'request_too_large' : 'body_invalid', request);
        sendJson(response, tooLarge ? 413 : 400, {
          error: tooLarge ? 'MCP_HTTP_REQUEST_TOO_LARGE' : 'MCP_HTTP_BODY_INVALID',
        });
        return;
      }
      let mcpServer: OpenSlackMcpServer | undefined;
      let executed = false;
      try {
        const context = await options.createContext(principal);
        mcpServer = createMcpServer(context, principal, request);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await mcpServer.sdkServer.connect(transport);
        await transport.handleRequest(request, response, body);
        executed = true;
      } catch {
        try {
          await audit(principal, 'unavailable', request);
        } catch {
          // The primary execution failure still maps to the unavailable response.
        }
        failUnavailableRequest(response);
      } finally {
        await mcpServer?.close().catch(() => undefined);
      }
      if (executed) {
        try {
          await audit(principal, 'completed', request);
        } catch {
          // The response is already delivered. Never destroy it or emit a false
          // unavailable event after the governed tool may have mutated state.
          options.onAuditDiagnostic?.({ kind: 'post_commit_audit_failed' });
        }
      }
    } catch {
      failUnavailableRequest(response);
    }
  };
}

export function createOpenSlackMcpHttpServer(options: OpenSlackMcpHttpHostOptions): {
  readonly server: Server;
  close(): Promise<void>;
} {
  const handler = createOpenSlackMcpHttpHandler(options);
  const server = createServer((request, response) => {
    void handler(request, response).catch(() => {
      if (!response.headersSent) {
        sendJson(response, 503, { error: 'MCP_HTTP_UNAVAILABLE' });
      } else if (!response.destroyed) {
        response.destroy();
      }
    });
  });
  return {
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
