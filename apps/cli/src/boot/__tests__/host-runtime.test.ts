import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HostRuntimeError } from '@openslack/host-runtime';
import { describe, expect, it } from 'vitest';
import {
  createOpenSlackCliContext,
  createWorkspacePluginOpenSlackCliContext,
  HostRuntimeSelectionError,
  isHostRuntimeBootstrapError,
  isHostRuntimeSelectionError,
  resolveCliHostRuntimeMode,
  resolveHostRuntimeMode,
} from '../context.js';

describe('OpenSlack CLI trusted host runtime', () => {
  it('keeps the default composition free of Cordis state', () => {
    const context = createOpenSlackCliContext({
      workspaceRoot: '.',
      openslackVersion: '0.2.0',
      hostRuntime: 'off',
    });
    expect(context.hostRuntime).toBeUndefined();
    expect(context.hostModuleController).toBeUndefined();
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
    expect(context.hostModuleController).toBeUndefined();
    expect(context.hostModules).toBeUndefined();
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
    expect(workspaceContext.hostModules).toBeUndefined();
    expect(workspaceContext.pluginHost.snapshot()).toMatchObject({ bound: true, sealed: true });
    await workspaceContext.hostRuntime!.dispose();
  });

  it('constructs host modules only from explicit trusted composition and classifies partial config', async () => {
    const previous = process.env.OPENSLACK_HOST_MODULE_CONTROL_URL;
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'openslack-cli-host-'));
    try {
      process.env.OPENSLACK_HOST_MODULE_CONTROL_URL = 'http://127.0.0.1:8080';
      let partial: unknown;
      try {
        createOpenSlackCliContext({
          workspaceRoot: '.',
          openslackVersion: '0.2.0',
          hostRuntime: 'cordis',
        });
      } catch (error) {
        partial = error;
      }
      expect(isHostRuntimeBootstrapError(partial)).toBe(true);
      delete process.env.OPENSLACK_HOST_MODULE_CONTROL_URL;

      const context = createOpenSlackCliContext({
        workspaceRoot,
        openslackVersion: '0.2.0',
        hostRuntime: 'cordis',
        hostModuleHost: {
          registrations: [
            {
              descriptor: {
                id: 'openslack.test-module',
                version: '1.0.0',
                description: 'Trusted test module',
                digest: `sha256:${'a'.repeat(64)}`,
                replaceable: false,
                requiresApproval: true,
                requiredCapabilities: [],
                effects: [],
                risk: 'low',
              },
              module: {
                id: 'openslack.test-module',
                version: '1.0.0',
                definition: () => undefined,
                replaceable: false,
              },
            },
          ],
          approvalPort: { authorize: async () => ({ approved: false }) },
        },
      });
      expect(context.hostModuleController).toBeDefined();
      expect(context.hostModules?.inspectModule).toBeTypeOf('function');
      expect(context.initializeHostModules).toBeTypeOf('function');
      await context.initializeHostModules?.();
      await context.disposeHostRuntime?.();
    } finally {
      if (previous === undefined) delete process.env.OPENSLACK_HOST_MODULE_CONTROL_URL;
      else process.env.OPENSLACK_HOST_MODULE_CONTROL_URL = previous;
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('keeps shared factories independent of the environment while CLI resolution validates it', async () => {
    const previous = process.env.OPENSLACK_HOST_RUNTIME;
    try {
      process.env.OPENSLACK_HOST_RUNTIME = 'invalid-runtime';
      const context = createOpenSlackCliContext({
        workspaceRoot: '.',
        openslackVersion: '0.2.0',
      });
      expect(context.hostRuntime).toBeUndefined();
      expect(resolveHostRuntimeMode({})).toBe('off');
      expect(() =>
        resolveCliHostRuntimeMode({}, { OPENSLACK_HOST_RUNTIME: 'invalid-runtime' }),
      ).toThrow(HostRuntimeSelectionError);
      const invalid = (() => {
        try {
          resolveCliHostRuntimeMode({}, { OPENSLACK_HOST_RUNTIME: 'invalid-runtime' });
        } catch (error) {
          return error;
        }
      })();
      expect(invalid).toBeInstanceOf(HostRuntimeSelectionError);
      expect(invalid).toMatchObject({
        name: 'HostRuntimeSelectionError',
        code: 'OPENSLACK_HOST_RUNTIME_INVALID',
      });
      process.env.OPENSLACK_HOST_RUNTIME = 'cordis';
      expect(resolveCliHostRuntimeMode({}, { OPENSLACK_HOST_RUNTIME: 'cordis' })).toBe('cordis');
    } finally {
      if (previous === undefined) delete process.env.OPENSLACK_HOST_RUNTIME;
      else process.env.OPENSLACK_HOST_RUNTIME = previous;
    }
  });

  it('lets an explicit host option win over the environment and rejects invalid explicit values', async () => {
    const previous = process.env.OPENSLACK_HOST_RUNTIME;
    try {
      process.env.OPENSLACK_HOST_RUNTIME = 'invalid-runtime';
      expect(resolveHostRuntimeMode({ hostRuntime: 'off' })).toBe('off');
      expect(resolveHostRuntimeMode({ hostRuntime: 'cordis' })).toBe('cordis');
      const offContext = createOpenSlackCliContext({
        workspaceRoot: '.',
        openslackVersion: '0.2.0',
        hostRuntime: 'off',
      });
      expect(offContext.hostRuntime).toBeUndefined();
      expect(offContext.pluginHost.snapshot()).toMatchObject({ bound: true, sealed: true });
      const cordisContext = createOpenSlackCliContext({
        workspaceRoot: '.',
        openslackVersion: '0.2.0',
        hostRuntime: 'cordis',
      });
      expect(cordisContext.hostRuntime).toBeDefined();
      expect(cordisContext.disposeHostRuntime).toBeTypeOf('function');
      await cordisContext.disposeHostRuntime!();
      expect(cordisContext.hostRuntime!.disposed).toBe(true);
      expect(() =>
        createOpenSlackCliContext({
          workspaceRoot: '.',
          openslackVersion: '0.2.0',
          hostRuntime: 'invalid-runtime' as never,
        }),
      ).toThrowError(HostRuntimeSelectionError);
      await expect(
        createWorkspacePluginOpenSlackCliContext({
          workspaceRoot: '.',
          openslackVersion: '0.2.0',
          hostRuntime: 'invalid-runtime' as never,
        }),
      ).rejects.toBeInstanceOf(HostRuntimeSelectionError);
    } finally {
      if (previous === undefined) delete process.env.OPENSLACK_HOST_RUNTIME;
      else process.env.OPENSLACK_HOST_RUNTIME = previous;
    }
  });

  it('prints a clean invalid-runtime diagnostic for regular and self-plugin CLI entrypoints', () => {
    const cli = fileURLToPath(new URL('../../../dist/index.js', import.meta.url));
    const expected = 'OPENSLACK_HOST_RUNTIME_INVALID: expected off or cordis.';
    const env = { ...process.env, OPENSLACK_HOST_RUNTIME: 'invalid-runtime' };
    for (const args of [['--help'], ['self', 'plugin', 'run', 'a', 'b']]) {
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: process.cwd(),
        env,
        encoding: 'utf8',
        timeout: 25_000,
      });
      expect(result.error, args.join(' ')).toBeUndefined();
      expect((result.error as NodeJS.ErrnoException | undefined)?.code, args.join(' ')).not.toBe(
        'ETIMEDOUT',
      );
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr.trim(), args.join(' ')).toBe(expected);
      expect(result.stderr, args.join(' ')).not.toContain('    at ');
      expect(result.stderr, args.join(' ')).not.toContain('PLUGIN_ACTION_WORKSPACE_LOAD_FAILED');
      expect(result.stdout, args.join(' ')).toBe('');
    }
  }, 60_000);

  it('classifies hostile caught values without invoking throwing property checks', () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('prototype trap exploded');
        },
        has() {
          throw new Error('has trap exploded');
        },
        getOwnPropertyDescriptor() {
          throw new Error('descriptor trap exploded');
        },
      },
    );
    const getter = Object.defineProperty({}, 'code', {
      get() {
        throw new Error('code getter exploded');
      },
    });
    expect(isHostRuntimeSelectionError(hostile)).toBe(false);
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expect(isHostRuntimeSelectionError(revocable.proxy)).toBe(false);
    expect(isHostRuntimeSelectionError(getter)).toBe(false);
    expect(isHostRuntimeSelectionError(new HostRuntimeSelectionError())).toBe(true);
    expect(isHostRuntimeBootstrapError(new HostRuntimeSelectionError())).toBe(true);
    expect(isHostRuntimeBootstrapError(new HostRuntimeError('HOST_RUNTIME_TEST'))).toBe(true);
    expect(isHostRuntimeBootstrapError(new Error('ordinary'))).toBe(false);
    expect(
      isHostRuntimeSelectionError(
        Object.defineProperty({}, 'code', {
          value: 'OPENSLACK_HOST_RUNTIME_INVALID',
          enumerable: true,
        }),
      ),
    ).toBe(true);
  });
});
