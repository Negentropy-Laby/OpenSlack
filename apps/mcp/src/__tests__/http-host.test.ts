import { describe, expect, it } from 'vitest';
import {
  createMcpHttpRateLimiter,
  createOpenSlackMcpHttpServer,
  createScopedToolAuthorizer,
} from '../http-host.js';
import { createOpenSlackMcpContext, type OperatorApplicationContextPort } from '../context.js';
import { OpenSlackMcpCore } from '../core.js';

describe('OpenSlack MCP stateless HTTP host', () => {
  it('fails closed without an injected authenticator decision', async () => {
    const events: Array<{ outcome: string; principal?: unknown; toolName?: string }> = [];
    const host = createOpenSlackMcpHttpServer({
      authorize: async () => undefined,
      authorizeTool: () => true,
      audit: (event) => {
        events.push(event);
      },
      createContext: async () => {
        throw new Error('must not create context');
      },
    });
    await new Promise<void>((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    try {
      const address = host.server.address();
      if (address === null || typeof address === 'string') throw new Error('missing address');
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'MCP_HTTP_UNAUTHENTICATED' });
      expect(events).toMatchObject([{ outcome: 'unauthenticated', method: 'POST', path: '/mcp' }]);
      expect(events[0]?.principal).toBeUndefined();
    } finally {
      await host.close();
    }
  });

  it('audits only the pathname and never observes a query credential', async () => {
    const events: Array<{ path: string }> = [];
    const host = createOpenSlackMcpHttpServer({
      authorize: async () => undefined,
      authorizeTool: () => true,
      audit: (event) => {
        events.push({ path: event.path });
      },
      createContext: async () => {
        throw new Error('must not create context');
      },
    });
    await new Promise<void>((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    try {
      const address = host.server.address();
      if (address === null || typeof address === 'string') throw new Error('missing address');
      const response = await fetch(
        `http://127.0.0.1:${address.port}/mcp?access_token=must-not-be-audited`,
        { method: 'POST', body: '{}' },
      );
      expect(response.status).toBe(401);
      expect(events).toEqual([{ path: '/mcp' }]);
      expect(JSON.stringify(events)).not.toContain('must-not-be-audited');
    } finally {
      await host.close();
    }
  });

  it('rejects non-POST transport requests before creating a workspace context', async () => {
    const host = createOpenSlackMcpHttpServer({
      authorize: async () => ({
        subject: 'subject-1',
        workspaceId: 'workspace-1',
        tenantId: 'tenant-1',
        scopes: ['workflow:read'],
      }),
      authorizeTool: () => true,
      createContext: async () => {
        throw new Error('must not create context');
      },
    });
    await new Promise<void>((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    try {
      const address = host.server.address();
      if (address === null || typeof address === 'string') throw new Error('missing address');
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`);
      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({ error: 'MCP_HTTP_METHOD_NOT_ALLOWED' });
    } finally {
      await host.close();
    }
  });

  it('serves a real stateless initialize and tools/list exchange over HTTP', async () => {
    const host = createOpenSlackMcpHttpServer({
      authorize: async () => ({
        subject: 'subject-1',
        workspaceId: 'workspace-1',
        tenantId: 'tenant-1',
        scopes: ['workflow:read'],
      }),
      authorizeTool: () => true,
      createContext: async () =>
        createOpenSlackMcpContext({
          workspaceRoot: process.cwd(),
          operator: {} as OperatorApplicationContextPort,
        }),
    });
    await new Promise<void>((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    try {
      const address = host.server.address();
      if (address === null || typeof address === 'string') throw new Error('missing address');
      const origin = `http://127.0.0.1:${address.port}/mcp`;
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      const initialize = await fetch(origin, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'http-host-test', version: '1.0.0' },
          },
        }),
      });
      expect(initialize.status).toBe(200);
      const initialized = (await initialize.json()) as {
        result?: { serverInfo?: { name?: string }; capabilities?: { tools?: unknown } };
      };
      expect(initialized.result?.serverInfo?.name).toBe('openslack-mcp');
      expect(initialized.result?.capabilities?.tools).toBeDefined();

      const tools = await fetch(origin, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(tools.status).toBe(200);
      const listed = (await tools.json()) as { result?: { tools?: Array<{ name?: string }> } };
      expect(listed.result?.tools?.length).toBeGreaterThan(0);
    } finally {
      await host.close();
    }
  });

  it('denies a tool before argument validation or execution when host authorization fails', async () => {
    const context = createOpenSlackMcpContext({
      workspaceRoot: process.cwd(),
      operator: {} as OperatorApplicationContextPort,
    });
    let checked = '';
    const core = new OpenSlackMcpCore(context, {
      authorizeTool: (name) => {
        checked = name;
        return false;
      },
    });
    const tool = core.listTools()[0];
    if (!tool) throw new Error('missing MCP tool');
    await expect(core.callTool(tool.name, {})).rejects.toThrow('Tool not authorized');
    expect(checked).toBe(tool.name);
  });

  it('maps exact tool names to required scopes with deny-by-default behavior', () => {
    const authorizeTool = createScopedToolAuthorizer({
      openslack_list_workflows: ['workflow:read'],
      openslack_decide_workflow_approval: ['workflow:approve'],
    });
    const principal = {
      subject: 'subject-1',
      workspaceId: 'workspace-1',
      tenantId: 'tenant-1',
      scopes: ['workflow:read'],
    };
    expect(authorizeTool(principal, 'openslack_list_workflows', {})).toBe(true);
    expect(authorizeTool(principal, 'openslack_decide_workflow_approval', {})).toBe(false);
    expect(authorizeTool(principal, 'openslack_unlisted_tool', {})).toBe(false);
    expect(() => createScopedToolAuthorizer({ tool: [] })).toThrow('MCP_HTTP_SCOPE_POLICY_INVALID');
    expect(() => createScopedToolAuthorizer({ tool: ['INVALID SCOPE'] })).toThrow(
      'MCP_HTTP_SCOPE_POLICY_INVALID',
    );
  });

  it('rate limits independently per principal with token refill and bounded buckets', () => {
    let now = 0;
    const consume = createMcpHttpRateLimiter({
      capacity: 1,
      refillPerSecond: 1,
      maxPrincipals: 2,
      now: () => now,
    });
    const principal = {
      subject: 'subject-1',
      workspaceId: 'workspace-1',
      tenantId: 'tenant-1',
      scopes: ['workflow:read'],
    };
    expect(consume(principal)).toBe(true);
    expect(consume(principal)).toBe(false);
    now = 1000;
    expect(consume(principal)).toBe(true);
    expect(consume({ ...principal, subject: 'subject-2' })).toBe(true);
    expect(consume({ ...principal, subject: 'subject-3' })).toBe(false);
    now = 2000;
    expect(consume({ ...principal, subject: 'subject-3' })).toBe(true);
    expect(() => createMcpHttpRateLimiter({ capacity: 0, refillPerSecond: 1 })).toThrow(
      'MCP_HTTP_RATE_LIMIT_CONFIG_INVALID',
    );
  });

  it('never refreshes an exhausted principal by evicting it for a new principal', () => {
    let now = 0;
    const consume = createMcpHttpRateLimiter({
      capacity: 1,
      refillPerSecond: 1,
      maxPrincipals: 2,
      now: () => now,
    });
    const principal = (subject: string) => ({
      subject,
      workspaceId: 'workspace-1',
      tenantId: 'tenant-1',
      scopes: ['workflow:read'],
    });
    expect(consume(principal('a'))).toBe(true);
    expect(consume(principal('a'))).toBe(false);
    expect(consume(principal('b'))).toBe(true);
    expect(consume(principal('b'))).toBe(false);
    expect(consume(principal('c'))).toBe(false);
    expect(consume(principal('a'))).toBe(false);
    now = 1000;
    expect(consume(principal('c'))).toBe(true);
  });

  it('returns 503 and audits unavailable when quota admission rejects, then keeps serving', async () => {
    const events: Array<{ outcome: string; method: string; path: string }> = [];
    let rejectQuota = true;
    const host = createOpenSlackMcpHttpServer({
      authorize: async () => ({
        subject: 'subject-1',
        workspaceId: 'workspace-1',
        tenantId: 'tenant-1',
        scopes: ['workflow:read'],
      }),
      authorizeTool: () => true,
      audit: (event) => {
        events.push({ outcome: event.outcome, method: event.method, path: event.path });
      },
      rateLimit: async () => {
        if (rejectQuota) throw new Error('quota backend unavailable');
        return true;
      },
      createContext: async () =>
        createOpenSlackMcpContext({
          workspaceRoot: process.cwd(),
          operator: {} as OperatorApplicationContextPort,
        }),
    });
    await new Promise<void>((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    try {
      const address = host.server.address();
      if (address === null || typeof address === 'string') throw new Error('missing address');
      const url = `http://127.0.0.1:${address.port}/mcp`;
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      const failed = await fetch(url, { method: 'POST', headers, body: '{}' });
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ error: 'MCP_HTTP_UNAVAILABLE' });
      expect(events.at(-1)).toEqual({ outcome: 'unavailable', method: 'POST', path: '/mcp' });
      rejectQuota = false;
      const listed = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(listed.status).toBe(200);
      expect(events.at(-1)?.outcome).toBe('completed');
    } finally {
      await host.close();
    }
  });

  it('records tool authorization with the real request method/path and denies execution on audit failure', async () => {
    const events: Array<{
      outcome: string;
      method: string;
      path: string;
      toolName?: string;
    }> = [];
    let allowed = false;
    let failToolAudit = false;
    const host = createOpenSlackMcpHttpServer({
      authorize: async () => ({
        subject: 'subject-1',
        workspaceId: 'workspace-1',
        tenantId: 'tenant-1',
        scopes: ['workflow:read'],
      }),
      authorizeTool: () => allowed,
      audit: (event) => {
        if (failToolAudit && event.outcome.startsWith('tool_')) {
          throw new Error('audit sink unavailable');
        }
        events.push({
          outcome: event.outcome,
          method: event.method,
          path: event.path,
          ...(event.toolName === undefined ? {} : { toolName: event.toolName }),
        });
      },
      createContext: async () =>
        createOpenSlackMcpContext({
          workspaceRoot: process.cwd(),
          operator: {} as OperatorApplicationContextPort,
        }),
    });
    await new Promise<void>((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    try {
      const address = host.server.address();
      if (address === null || typeof address === 'string') throw new Error('missing address');
      const url = `http://127.0.0.1:${address.port}/mcp`;
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      const call = () =>
        fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'openslack_list_work_items',
              arguments: { sinceHours: 1, limit: 1 },
            },
          }),
        });
      await call();
      expect(events).toContainEqual({
        outcome: 'tool_denied',
        method: 'POST',
        path: '/mcp',
        toolName: 'openslack_list_work_items',
      });
      allowed = true;
      await call();
      expect(events).toContainEqual({
        outcome: 'tool_authorized',
        method: 'POST',
        path: '/mcp',
        toolName: 'openslack_list_work_items',
      });
      failToolAudit = true;
      const before = events.filter((event) => event.outcome === 'tool_authorized').length;
      const failed = await call();
      const body = await failed.text();
      expect(
        failed.status === 503 || body.includes('error') || body.includes('"isError":true'),
      ).toBe(true);
      expect(events.filter((event) => event.outcome === 'tool_authorized')).toHaveLength(before);
    } finally {
      await host.close();
    }
  });
});
