import { describe, expect, it, vi } from 'vitest';
import { HostRuntime, HostRuntimeError } from '../runtime.js';
import { Context, Service, symbols } from '../vendor/cordis/index.js';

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

describe('HostRuntime round-four lifecycle and schema boundaries', () => {
  it('keeps nested teardown contexts for two runtimes awaiting each other', async () => {
    const first = new HostRuntime();
    const second = new HostRuntime();
    const events: string[] = [];
    await first.activate({
      id: 'test.first',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.effect(() => async () => {
          await second.dispose();
          events.push('first-clean');
        });
      },
    });
    await second.activate({
      id: 'test.second',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.effect(() => async () => {
          await first.dispose();
          events.push('second-clean');
        });
      },
    });
    const outcome = await Promise.race([
      first.dispose().then(() => 'disposed'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 150)),
    ]);
    expect(outcome).toBe('disposed');
    await expect(second.dispose()).resolves.toBeUndefined();
    expect(events).toEqual(['second-clean', 'first-clean']);
  });

  it('allows disposable cleanup during replace or manual service removal to request dispose', async () => {
    const runtime = new HostRuntime();
    const events: string[] = [];
    const remove = runtime.provide('manualService', { ready: true });
    await runtime.activate({
      id: 'test.service-disposer',
      version: '1.0.0',
      definition: {
        inject: ['manualService'],
        apply(ctx: any) {
          ctx.effect(() => async () => {
            await runtime.dispose();
            events.push('service-dependent-cleaned');
          });
        },
      },
    });
    expect(remove()).toBe(true);
    await tick();
    expect(events).toEqual(['service-dependent-cleaned']);
    await runtime.dispose();

    const replacing = new HostRuntime();
    let replaceCleaned = false;
    await replacing.activate({
      id: 'test.replace-disposer',
      version: '1.0.0',
      replaceable: true,
      definition: (ctx: any) => {
        ctx.effect(() => async () => {
          await replacing.dispose();
          replaceCleaned = true;
        });
      },
    });
    const replacement = replacing.replace('test.replace-disposer', {
      id: 'test.replace-disposer',
      version: '2.0.0',
      definition: () => {},
    });
    await expect(replacement).rejects.toMatchObject({ code: 'HOST_RUNTIME_DISPOSED' });
    expect(replaceCleaned).toBe(true);
  });

  it('waits for an obsolete apply before starting the next dependency generation', async () => {
    const ctx = new Context() as any;
    const gate = deferred();
    let attempts = 0;
    let lateEffectError: unknown;
    const applied: number[] = [];
    const firstRemove = ctx.provide('switchable', { version: 1 });
    const fiber = ctx.plugin({
      inject: ['switchable'],
      async apply(pluginCtx: any) {
        attempts += 1;
        const generation = attempts;
        applied.push(generation);
        if (generation === 1) {
          await gate.promise;
          try {
            pluginCtx.effect(() => () => {});
          } catch (error) {
            lateEffectError = error;
          }
        }
      },
    });
    await tick();
    expect(applied).toEqual([1]);
    await firstRemove();
    ctx.provide('switchable', { version: 2 });
    await tick();
    expect(applied).toEqual([1]);
    expect(fiber.state).not.toBe(2);
    gate.resolve();
    await tick();
    await tick();
    expect(applied).toEqual([1, 2]);
    expect(lateEffectError).toMatchObject({ code: 'INACTIVE_EFFECT' });
    expect(fiber.state).toBe(2);
  });

  it('waits for a disposer returned by a Promise effect whose setup requested disposal reentrantly', async () => {
    const ctx = new Context() as any;
    const gate = deferred();
    let released = 0;
    let requested: Promise<void> | undefined;
    const effect = ctx.effect(() => {
      const current = [...ctx.fiber._disposables].at(-1) as () => Promise<void>;
      requested = current();
      return gate.promise.then(() => async () => {
        released += 1;
        await Promise.resolve();
      });
    });
    expect(requested).toBeDefined();
    let completed = false;
    void requested!.then(() => {
      completed = true;
    });
    await tick();
    expect(completed).toBe(false);
    gate.resolve();
    await requested;
    expect(completed).toBe(true);
    expect(released).toBe(1);
    expect(effect).toBeTypeOf('function');
  });

  it('rejects nested activate and replace calls from an active operation', async () => {
    const runtime = new HostRuntime();
    let activateError: unknown;
    let replaceError: unknown;
    await runtime.activate({
      id: 'test.reentrant-call',
      version: '1.0.0',
      replaceable: true,
      definition: async (ctx: any) => {
        try {
          await runtime.activate({
            id: 'test.nested',
            version: '1.0.0',
            definition: () => {},
          });
        } catch (error) {
          activateError = error;
        }
        try {
          await runtime.replace('test.reentrant-call', {
            id: 'test.reentrant-call',
            version: '2.0.0',
            definition: () => {},
          });
        } catch (error) {
          replaceError = error;
        }
        ctx.effect(() => () => {});
      },
    });
    expect(activateError).toMatchObject({ code: 'HOST_RUNTIME_LIFECYCLE_REENTRANT' });
    expect(replaceError).toMatchObject({ code: 'HOST_RUNTIME_LIFECYCLE_REENTRANT' });
    await runtime.dispose();
  });

  it('tracks a fiber before synchronous plugin observers can dispose the runtime', async () => {
    const runtime = new HostRuntime();
    let triggered = false;
    await runtime.activate({
      id: 'test.dispose-observer',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.on(
          'internal/plugin',
          () => {
            if (triggered) return;
            triggered = true;
            void runtime.dispose();
          },
          { global: true },
        );
      },
    });
    const pending = runtime.activate({
      id: 'test.sync-observer',
      version: '1.0.0',
      definition: async () => {
        await new Promise(() => {});
      },
    });
    const outcome = await Promise.race([
      pending.then(
        () => 'resolved',
        (error) => error.code,
      ),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 150)),
    ]);
    expect(outcome).toBe('HOST_RUNTIME_DISPOSED');
    await runtime.dispose();
    expect(runtime.snapshot().modules).toEqual([]);
  });

  it('awaits constructor-failure cleanup before reporting activation failure', async () => {
    const runtime = new HostRuntime();
    const cleanupStarted = deferred();
    const cleanupGate = deferred();
    let cleaned = false;
    let targetSeen = false;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runtime.activate({
        id: 'test.publish-observer',
        version: '1.0.0',
        definition: (ctx: any) => {
          ctx.on(
            'internal/plugin',
            (fiber: any) => {
              if (targetSeen) return;
              targetSeen = true;
              fiber.effect(() => async () => {
                cleanupStarted.resolve();
                await cleanupGate.promise;
                cleaned = true;
              });
            },
            { global: true, prepend: true },
          );
          ctx.on(
            'internal/plugin',
            () => {
              if (targetSeen) throw new Error('publication failed');
            },
            { global: true },
          );
        },
      });
      let settled = false;
      const activation = runtime.activate({
        id: 'test.constructor-failure',
        version: '1.0.0',
        definition: () => {},
      });
      void activation.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await cleanupStarted.promise;
      await tick();
      expect(settled).toBe(false);
      expect(cleaned).toBe(false);
      cleanupGate.resolve();
      await expect(activation).rejects.toMatchObject({
        code: 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED',
      });
      expect(cleaned).toBe(true);
    } finally {
      errors.mockRestore();
      await runtime.dispose();
    }
  });

  it('rejects replace when snapshot getters dispose the runtime', async () => {
    const runtime = new HostRuntime();
    await runtime.activate({
      id: 'test.getter-dispose',
      version: '1.0.0',
      replaceable: true,
      definition: () => {},
    });
    const next = {
      get id() {
        void runtime.dispose();
        return 'test.getter-dispose';
      },
      version: '2.0.0',
      definition() {},
    };
    await expect(runtime.replace('test.getter-dispose', next)).rejects.toMatchObject({
      code: 'HOST_RUNTIME_DISPOSED',
    });
    await runtime.dispose();
  });

  it('rolls back a service registered while a notify observer disposes the runtime', async () => {
    const runtime = new HostRuntime();
    await runtime.activate({
      id: 'test.provide-race',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.on(
          'internal/service',
          (name: string) => {
            if (name === 'racingService') void runtime.dispose();
          },
          { global: true },
        );
      },
    });
    expect(() => runtime.provide('racingService', { value: true })).toThrowError(
      expect.objectContaining({ code: 'HOST_RUNTIME_DISPOSED' }),
    );
    await runtime.dispose();
    expect(runtime.snapshot().services).toEqual([]);
  });

  it('bounds inject prototypes and accepts decorated parents declared as arrays', async () => {
    const runtime = new HostRuntime({ services: { a: { value: 1 }, b: { value: 2 } } });
    const hostile: object = new Proxy(
      { inject: {} },
      {
        getPrototypeOf() {
          return hostile;
        },
      },
    );
    await expect(
      runtime.activate({
        id: 'test.cyclic-inject',
        version: '1.0.0',
        definition: { inject: hostile as never, apply() {} },
      }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_INVALID' });

    const parentArray = ['a'];
    const derived = Object.create(parentArray);
    Object.defineProperty(derived, symbols.checkProto, { value: true });
    derived.b = null;
    await expect(
      runtime.activate({
        id: 'test.decorated-array-parent',
        version: '1.0.0',
        definition: { inject: derived, apply() {} },
      }),
    ).resolves.toMatchObject({ state: 'active' });
    await runtime.dispose();
  });

  it('accepts inject null and enforces bounded version and service names before regex', async () => {
    const runtime = new HostRuntime();
    await expect(
      runtime.activate({
        id: 'test.null-inject',
        version: '1.0.0',
        definition: { inject: null, apply() {} },
      }),
    ).resolves.toMatchObject({ state: 'active' });
    await expect(
      runtime.activate({
        id: 'test.long-version',
        version: `1.0.0-${'a'.repeat(200)}`,
        definition: () => {},
      }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_INVALID' });
    expect(() => runtime.provide(`a${'b'.repeat(200)}`, 1)).toThrowError(
      expect.objectContaining({ code: 'HOST_RUNTIME_SERVICE_INVALID' }),
    );
    await runtime.dispose();
  });

  it('captures a plain schema receiver once and keeps rollback validation on the snapshot', async () => {
    const runtime = new HostRuntime();
    const standard = {
      version: 1 as const,
      vendor: 'test',
      limit: 10,
      validate(value: unknown) {
        return (value as number) <= this.limit
          ? { value: (value as number) + 1 }
          : { issues: [{ message: 'limit exceeded' }] };
      },
    };
    const applied: unknown[] = [];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runtime.activate({
        id: 'test.schema-receiver',
        version: '1.0.0',
        replaceable: true,
        config: 5,
        definition: {
          Config: { '~standard': standard },
          apply(_ctx: unknown, config: unknown) {
            applied.push(config);
          },
        },
      });
      standard.limit = 20;
      const result = await runtime.replace('test.schema-receiver', {
        id: 'test.schema-receiver',
        version: '2.0.0',
        definition: () => {
          throw new Error('force rollback');
        },
      });
      expect(result.outcome).toBe('rolled_back');
      expect(applied).toEqual([6, 6]);
    } finally {
      errors.mockRestore();
      await runtime.dispose();
    }
  });

  it('handles malformed schema issues and null paths without raw TypeError', async () => {
    const ctx = new Context() as any;
    const nullPath = {
      apply() {},
      Config: {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate: () => ({ issues: [{ message: 'null path', path: [null] }] }),
        },
      },
    };
    await expect(ctx.plugin(nullPath, {})).rejects.toThrow(/null path/);
    const malformed = {
      apply() {},
      Config: {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate: () => ({ issues: 'not-an-array' }),
        },
      },
    };
    await expect(ctx.plugin(malformed, {})).rejects.toThrow('malformed schema issues');
  });
});
