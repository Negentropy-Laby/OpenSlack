import { describe, expect, it, vi } from 'vitest';
import { HostRuntime, HostRuntimeError } from '../runtime.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('HostRuntime lifecycle regressions', () => {
  it('reserves concurrent activate and replace requests without leaking fibers', async () => {
    const runtime = new HostRuntime();
    let applies = 0;
    let cleanups = 0;
    const module = {
      id: 'test.concurrent',
      version: '1.0.0',
      replaceable: true,
      definition: (ctx: any) => {
        applies += 1;
        ctx.effect(() => () => {
          cleanups += 1;
        });
      },
    };
    const activations = await Promise.allSettled([
      runtime.activate(module),
      runtime.activate(module),
    ]);
    expect(activations.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    const duplicate = activations[1] as PromiseRejectedResult;
    expect(duplicate.reason).toBeInstanceOf(HostRuntimeError);
    expect(duplicate.reason).toMatchObject({ code: 'HOST_RUNTIME_MODULE_DUPLICATE' });
    expect(applies).toBe(1);
    expect(runtime.snapshot().modules).toHaveLength(1);

    const replacements = await Promise.allSettled([
      runtime.replace('test.concurrent', {
        id: 'test.concurrent',
        version: '1.1.0',
        definition: () => {},
      }),
      runtime.replace('test.concurrent', {
        id: 'test.concurrent',
        version: '1.2.0',
        definition: () => {},
      }),
    ]);
    expect(replacements.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect((replacements[1] as PromiseRejectedResult).reason).toMatchObject({
      code: 'HOST_RUNTIME_MODULE_DUPLICATE',
    });
    expect(runtime.snapshot().modules[0]).toMatchObject({ version: '1.1.0', generation: 2 });
    expect(cleanups).toBe(1);
    await runtime.dispose();
    expect(cleanups).toBe(1);
  });

  it('cleans a module that finishes mounting after disposal begins', async () => {
    const runtime = new HostRuntime();
    const started = deferred();
    const mountGate = deferred();
    const cleanup: string[] = [];
    const activation = runtime.activate({
      id: 'test.dispose-race',
      version: '1.0.0',
      definition: async (ctx: any) => {
        ctx.effect(() => async () => {
          cleanup.push('cleanup:start');
          await Promise.resolve();
          cleanup.push('cleanup:end');
        });
        started.resolve();
        await mountGate.promise;
      },
    });
    await started.promise;
    const disposal = runtime.dispose();
    expect(runtime.disposed).toBe(true);
    mountGate.resolve();
    await expect(activation).rejects.toMatchObject({ code: 'HOST_RUNTIME_DISPOSED' });
    await disposal;
    expect(cleanup).toEqual(['cleanup:start', 'cleanup:end']);
    expect(runtime.snapshot()).toMatchObject({ disposed: true, modules: [], services: [] });
  });

  it('cleans a replacement fiber that finishes mounting after disposal begins', async () => {
    const runtime = new HostRuntime();
    let oldCleanups = 0;
    let nextCleanups = 0;
    const started = deferred();
    const mountGate = deferred();
    await runtime.activate({
      id: 'test.replace-race',
      version: '1.0.0',
      replaceable: true,
      definition: (ctx: any) => {
        ctx.effect(() => () => {
          oldCleanups += 1;
        });
      },
    });
    const replacement = runtime.replace('test.replace-race', {
      id: 'test.replace-race',
      version: '2.0.0',
      definition: async (ctx: any) => {
        ctx.effect(() => () => {
          nextCleanups += 1;
        });
        started.resolve();
        await mountGate.promise;
      },
    });
    await started.promise;
    const disposal = runtime.dispose();
    mountGate.resolve();
    await expect(replacement).rejects.toMatchObject({ code: 'HOST_RUNTIME_DISPOSED' });
    await disposal;
    expect(oldCleanups).toBe(1);
    expect(nextCleanups).toBe(1);
    expect(runtime.snapshot()).toMatchObject({ disposed: true, modules: [], services: [] });
  });

  it('cleans up a rollback mount when disposal begins during rollback', async () => {
    const runtime = new HostRuntime();
    let oldMounts = 0;
    let nextCleanups = 0;
    const rollbackStarted = deferred();
    const rollbackGate = deferred();
    const cleanupOrder: string[] = [];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runtime.activate({
        id: 'test.rollback-race',
        version: '1.0.0',
        replaceable: true,
        definition: async (ctx: any) => {
          oldMounts += 1;
          const mount = oldMounts;
          ctx.effect(() => () => {
            cleanupOrder.push(`old:${mount}`);
          });
          if (mount === 2) {
            rollbackStarted.resolve();
            await rollbackGate.promise;
          }
        },
      });
      const replacement = runtime.replace('test.rollback-race', {
        id: 'test.rollback-race',
        version: '2.0.0',
        definition: async (ctx: any) => {
          ctx.effect(() => async () => {
            await Promise.resolve();
            nextCleanups += 1;
            cleanupOrder.push('next');
          });
          throw new Error('next failed');
        },
      });
      await rollbackStarted.promise;
      const disposal = runtime.dispose();
      rollbackGate.resolve();
      await expect(replacement).rejects.toMatchObject({ code: 'HOST_RUNTIME_DISPOSED' });
      await disposal;
      expect(nextCleanups).toBe(1);
      expect(cleanupOrder).toEqual(['old:1', 'next', 'old:2']);
      expect(runtime.snapshot()).toMatchObject({ disposed: true, modules: [], services: [] });
    } finally {
      errors.mockRestore();
    }
  });

  it('rejects reserved, shadowed and inherited service names with typed errors', async () => {
    const names = [
      'logger',
      'events',
      'reflect',
      'registry',
      'fiber',
      'baseUrl',
      'on',
      'plugin',
      'inject',
      'effect',
      'provide',
      'get',
      'set',
      'toString',
      'constructor',
      'then',
      'prototype',
      '__proto__',
    ];
    for (const name of names) {
      let thrown: unknown;
      try {
        new HostRuntime({ services: { [name]: { value: name } } });
      } catch (error) {
        thrown = error;
      }
      expect(thrown, name).toBeInstanceOf(HostRuntimeError);
      expect(thrown, name).toMatchObject({ code: 'HOST_RUNTIME_SERVICE_INVALID' });
    }
    const runtime = new HostRuntime({ services: { allowed: { value: true } } });
    expect(runtime.snapshot().services).toEqual(['allowed']);
    await runtime.dispose();
  });

  it('shares one disposal promise until asynchronous module cleanup has finished', async () => {
    const runtime = new HostRuntime();
    const cleanupGate = deferred();
    let cleanupCalls = 0;
    await runtime.activate({
      id: 'test.idempotent-dispose',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.effect(() => async () => {
          cleanupCalls += 1;
          await cleanupGate.promise;
        });
      },
    });
    const first = runtime.dispose();
    const second = runtime.dispose();
    expect(second).toBe(first);
    let complete = false;
    void second.then(() => {
      complete = true;
    });
    await tick();
    expect(cleanupCalls).toBe(1);
    expect(complete).toBe(false);
    expect(runtime.snapshot().disposed).toBe(true);
    cleanupGate.resolve();
    await Promise.all([first, second]);
    expect(complete).toBe(true);
    expect(cleanupCalls).toBe(1);
  });

  it('exposes only a tracked provide facade and invalidates it after disposal', async () => {
    const runtime = new HostRuntime();
    const facade = runtime.context;
    expect(Object.isFrozen(facade)).toBe(true);
    expect(Object.keys(facade)).toEqual(['provide']);
    for (const key of [
      'on',
      'once',
      'plugin',
      'effect',
      'emit',
      'serial',
      'bail',
      'logger',
      'events',
    ]) {
      expect((facade as unknown as Record<string, unknown>)[key], key).toBeUndefined();
    }
    let calls = 0;
    await runtime.activate({
      id: 'test.facade',
      version: '1.0.0',
      definition: {
        inject: ['lateService'],
        apply() {
          calls += 1;
        },
      },
    });
    expect(calls).toBe(0);
    const removeFirst = facade.provide('lateService', { ready: 1 });
    await tick();
    expect(calls).toBe(1);
    expect(runtime.snapshot()).toMatchObject({
      services: ['lateService'],
      modules: [{ state: 'active' }],
    });
    expect(removeFirst()).toBe(true);
    expect(removeFirst()).toBe(false);
    await tick();
    expect(runtime.snapshot().services).toEqual([]);
    expect(runtime.snapshot().modules[0]?.state).toBe('pending');

    const removeSecond = facade.provide('lateService', { ready: 2 });
    await tick();
    expect(calls).toBe(2);
    await runtime.dispose();
    expect(removeSecond()).toBe(false);
    expect(runtime.snapshot()).toMatchObject({ disposed: true, services: [], modules: [] });
    expect(() => runtime.context).toThrowError(
      expect.objectContaining({ code: 'HOST_RUNTIME_DISPOSED' }),
    );
    expect(() => facade.provide('afterDispose', {})).toThrowError(
      expect.objectContaining({ code: 'HOST_RUNTIME_DISPOSED' }),
    );
  });

  it('awaits failed activation cleanup before rejecting and runs it once', async () => {
    const runtime = new HostRuntime();
    let cleanups = 0;
    let cleanupFinished = false;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        runtime.activate({
          id: 'test.failed-mount',
          version: '1.0.0',
          definition: (ctx: any) => {
            ctx.effect(() => async () => {
              cleanups += 1;
              await new Promise((resolve) => setTimeout(resolve, 10));
              cleanupFinished = true;
            });
            throw new Error('activation failed');
          },
        }),
      ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED' });
      expect(cleanupFinished).toBe(true);
      expect(cleanups).toBe(1);
      expect(runtime.snapshot().modules).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('awaits failed replacement cleanup before rollback and reports one rollback code', async () => {
    const runtime = new HostRuntime();
    let oldMounts = 0;
    let nextCleanups = 0;
    let nextCleanupFinished = false;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runtime.activate({
        id: 'test.failed-replacement',
        version: '1.0.0',
        replaceable: true,
        definition: () => {
          oldMounts += 1;
          if (oldMounts > 1) {
            throw Object.assign(new Error('rollback failed'), { code: 'PLUGIN_BOOT_FAILED' });
          }
        },
      });
      const result = await runtime.replace('test.failed-replacement', {
        id: 'test.failed-replacement',
        version: '2.0.0',
        definition: (ctx: any) => {
          ctx.effect(() => async () => {
            nextCleanups += 1;
            await new Promise((resolve) => setTimeout(resolve, 10));
            nextCleanupFinished = true;
          });
          throw Object.assign(new Error('replacement failed'), { code: 'NEXT_BOOT_FAILED' });
        },
      });
      expect(nextCleanupFinished).toBe(true);
      expect(nextCleanups).toBe(1);
      expect(result.outcome).toBe('failed');
      expect(result.errorCode).toBe('PLUGIN_BOOT_FAILED');
      expect(result.module.lastErrorCode).toBe('PLUGIN_BOOT_FAILED');
      expect(runtime.snapshot().modules[0]?.lastErrorCode).toBe('PLUGIN_BOOT_FAILED');
    } finally {
      errors.mockRestore();
    }
  });

  it('uses an immutable module snapshot for rollback and nested config isolation', async () => {
    const runtime = new HostRuntime();
    const appliedConfigs: unknown[] = [];
    let applications = 0;
    let replacementCalled = false;
    const caller: any = {
      id: 'test.immutable',
      version: '1.0.0',
      replaceable: true,
      config: { nested: { count: 1 }, list: ['a'] },
      definition: {
        apply(_ctx: any, config: unknown) {
          applications += 1;
          appliedConfigs.push(config);
        },
      },
    };
    await runtime.activate(caller);
    caller.id = 'changed';
    caller.version = '9.9.9';
    caller.replaceable = false;
    caller.definition = {
      apply() {
        replacementCalled = true;
      },
    };
    caller.config.nested.count = 99;
    caller.config.list.push('mutated');

    expect(runtime.snapshot().modules[0]).toMatchObject({
      id: 'test.immutable',
      version: '1.0.0',
      replaceable: true,
      generation: 1,
      state: 'active',
    });
    expect(appliedConfigs[0]).toEqual({ nested: { count: 1 }, list: ['a'] });
    expect(Object.isFrozen(appliedConfigs[0])).toBe(true);
    expect(Object.isFrozen((appliedConfigs[0] as any).nested)).toBe(true);

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runtime.replace('test.immutable', {
        id: 'test.immutable',
        version: '2.0.0',
        definition: () => {
          throw new Error('reject replacement');
        },
      });
      expect(result.outcome).toBe('rolled_back');
      expect(result.module).toMatchObject({
        id: 'test.immutable',
        version: '1.0.0',
        replaceable: true,
        generation: 1,
        state: 'active',
      });
      expect(applications).toBe(2);
      expect(replacementCalled).toBe(false);
      expect(appliedConfigs[1]).toEqual({ nested: { count: 1 }, list: ['a'] });
    } finally {
      errors.mockRestore();
    }
    await runtime.dispose();
  });

  it('captures descriptor and config fields synchronously before asynchronous mount', async () => {
    const runtime = new HostRuntime();
    const started = deferred();
    const mountGate = deferred();
    let observedConfig: any;
    const caller: any = {
      id: 'test.mount-snapshot',
      version: '1.0.0',
      config: { value: 'before' },
      definition: async (_ctx: any, config: unknown) => {
        observedConfig = config;
        started.resolve();
        await mountGate.promise;
      },
    };
    const activation = runtime.activate(caller);
    await started.promise;
    caller.id = 'mutated';
    caller.version = '9.9.9';
    caller.config.value = 'after';
    mountGate.resolve();
    const snapshot = await activation;
    expect(snapshot).toMatchObject({ id: 'test.mount-snapshot', version: '1.0.0' });
    expect(observedConfig).toEqual({ value: 'before' });
    expect(Object.isFrozen(observedConfig)).toBe(true);
    await runtime.dispose();
  });
});
