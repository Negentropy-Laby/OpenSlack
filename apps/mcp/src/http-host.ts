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
    | 'completed'
    | 'unavailable';
  readonly toolName?: string;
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
  ) => OpenSlackMcpServer;
  /** Receives metadata-only audit events; never receives arguments or credentials. */
  readonly audit?: (event: OpenSlackMcpHttpAuditEvent) => void | Promise<void>;
  /** Optional admission control; false returns 429 without creating a context. */
  readonly rateLimit?: (principal: OpenSlackMcpHttpPrincipal) => boolean | Promise<boolean>;
  /** Independent non-agent HTTPS surface, authenticated by its own handler. */
  readonly humanAttestation?: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<void>;
  readonly maxRequestBytes?: number;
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
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
      bucket = { tokens: options.capacity, updatedAt: at };
      buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, at - bucket.updatedAt) / 1000;
      bucket.tokens = Math.min(options.capacity, bucket.tokens + elapsed * options.refillPerSecond);
      bucket.updatedAt = at;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };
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
  const createMcpServer =
    options.createServer ??
    ((context: OpenSlackMcpContext, principal: OpenSlackMcpHttpPrincipal) =>
      createOpenSlackMcpServer(context, {
        authorizeTool: async (toolName, args) => {
          const allowed = await options.authorizeTool(principal, toolName, args);
          await audit(principal, allowed ? 'tool_authorized' : 'tool_denied', toolName);
          return allowed;
        },
      }));
  const audit = async (
    principal: OpenSlackMcpHttpPrincipal | undefined,
    outcome: OpenSlackMcpHttpAuditEvent['outcome'],
    toolName?: string,
    request?: IncomingMessage,
  ): Promise<void> => {
    if (!options.audit) return;
    try {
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
        method: request?.method ?? '',
        // Audit only the pathname: query strings can contain bearer material.
        path: auditRequestPath(request),
        outcome,
        ...(toolName === undefined ? {} : { toolName }),
      });
    } catch {
      // Audit availability is reported by the injected sink; it must not expose
      // request data or convert an unauthenticated request into success.
    }
  };
  return async (request, response) => {
    try {
      const route = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (route === '/human-attestations' || route.startsWith('/human-attestations/')) {
        if (!options.humanAttestation) {
          sendJson(response, 404, { error: 'MCP_HTTP_NOT_FOUND' });
          return;
        }
        await options.humanAttestation(request, response);
        return;
      }
    } catch {
      sendJson(response, 400, { error: 'MCP_HTTP_BODY_INVALID' });
      return;
    }
    let principal: OpenSlackMcpHttpPrincipal | undefined;
    try {
      principal = await options.authorize(request);
    } catch {
      await audit(undefined, 'unauthenticated', undefined, request);
      sendJson(response, 401, { error: 'MCP_HTTP_UNAUTHENTICATED' });
      return;
    }
    if (!validPrincipal(principal)) {
      await audit(undefined, 'unauthenticated', undefined, request);
      sendJson(response, 401, { error: 'MCP_HTTP_UNAUTHENTICATED' });
      return;
    }
    if (options.rateLimit && !(await options.rateLimit(principal))) {
      await audit(principal, 'rate_limited', undefined, request);
      sendJson(response, 429, { error: 'MCP_HTTP_RATE_LIMITED' });
      return;
    }
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (pathname !== '/mcp') {
      await audit(principal, 'not_found', undefined, request);
      sendJson(response, 404, { error: 'MCP_HTTP_NOT_FOUND' });
      return;
    }
    if (request.method !== 'POST') {
      await audit(principal, 'method_not_allowed', undefined, request);
      sendJson(response, 405, { error: 'MCP_HTTP_METHOD_NOT_ALLOWED' });
      return;
    }
    let body: unknown;
    try {
      body = await readJson(request, maxBytes);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === 'MCP_HTTP_REQUEST_TOO_LARGE';
      await audit(principal, tooLarge ? 'request_too_large' : 'body_invalid', undefined, request);
      sendJson(response, tooLarge ? 413 : 400, {
        error: tooLarge ? 'MCP_HTTP_REQUEST_TOO_LARGE' : 'MCP_HTTP_BODY_INVALID',
      });
      return;
    }
    let mcpServer: OpenSlackMcpServer | undefined;
    try {
      const context = await options.createContext(principal);
      mcpServer = createMcpServer(context, principal);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await mcpServer.sdkServer.connect(transport);
      await transport.handleRequest(request, response, body);
      await audit(principal, 'completed', undefined, request);
    } catch {
      await audit(principal, 'unavailable', undefined, request);
      sendJson(response, 503, { error: 'MCP_HTTP_UNAVAILABLE' });
    } finally {
      await mcpServer?.close().catch(() => undefined);
    }
  };
}

export function createOpenSlackMcpHttpServer(options: OpenSlackMcpHttpHostOptions): {
  readonly server: Server;
  close(): Promise<void>;
} {
  const handler = createOpenSlackMcpHttpHandler(options);
  const server = createServer((request, response) => {
    void handler(request, response);
  });
  return {
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
