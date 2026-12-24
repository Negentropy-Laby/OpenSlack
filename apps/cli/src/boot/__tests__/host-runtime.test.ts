import { describe, expect, it } from 'vitest';
import { createOpenSlackCliContext, createWorkspacePluginOpenSlackCliContext } from '../context.js';

describe('OpenSlack CLI trusted host runtime', () => {
  it('keeps the default composition free of Cordis state', () => {
    const context = createOpenSlackCliContext({
      workspaceRoot: '.',
      openslackVersion: '0.2.0',
      hostRuntime: 'off',
    });
    expect(context.hostRuntime).toBeUndefined();
    expect(context.pluginHost.snapshot()).toMatchObject({ bound: true, sealed: true });
  });

  it('exposes the existing sealed services to trusted Cordis modules on opt-in', async () => {
    const context = createOpenSlackCliContext({
      workspaceRoot: '.',
      openslackVersion: '0.2.0',
      hostRuntime: 'cordis',
    });
    const runtime = context.hostRuntime;
    expect(runtime).toBeDefined();
    expect(runtime!.snapshot().services).toEqual([
      'actionRegistry',
      'conversationStore',
      'llmProviderRegistry',
      'pluginHost',
      'workspace',
    ]);

    let seenHost: unknown;
    let seenRoot: unknown;
    await runtime!.activate({
      id: 'openslack.test-bridge',
      version: '1.0.0',
      definition: {
        inject: ['pluginHost', 'workspace'],
        apply(ctx: any) {
          seenHost = ctx.pluginHost;
          seenRoot = ctx.workspace.root;
        },
      },
    });
    expect(seenHost).toBe(context.pluginHost);
    expect(seenRoot).toBe(context.workspaceRoot);
    expect(context.pluginHost.snapshot()).toMatchObject({ bound: true, sealed: true });
    await runtime!.dispose();

    const workspaceContext = await createWorkspacePluginOpenSlackCliContext({
      workspaceRoot: '.',
      openslackVersion: '0.2.0',
      hostRuntime: 'cordis',
    });
    expect(workspaceContext.hostRuntime).toBeDefined();
    expect(workspaceContext.pluginHost.snapshot()).toMatchObject({ bound: true, sealed: true });
    await workspaceContext.hostRuntime!.dispose();
  });

  it('fails closed on an unknown host-runtime flag and accepts the explicit cordis value', async () => {
    const previous = process.env.OPENSLACK_HOST_RUNTIME;
    try {
      process.env.OPENSLACK_HOST_RUNTIME = 'invalid-runtime';
      expect(() =>
        createOpenSlackCliContext({ workspaceRoot: '.', openslackVersion: '0.2.0' }),
      ).toThrow(/OPENSLACK_HOST_RUNTIME_INVALID/);
      process.env.OPENSLACK_HOST_RUNTIME = 'cordis';
      const context = createOpenSlackCliContext({
        workspaceRoot: '.',
        openslackVersion: '0.2.0',
      });
      expect(context.hostRuntime).toBeDefined();
      await context.hostRuntime!.dispose();
    } finally {
      if (previous === undefined) delete process.env.OPENSLACK_HOST_RUNTIME;
      else process.env.OPENSLACK_HOST_RUNTIME = previous;
    }
  });
});
