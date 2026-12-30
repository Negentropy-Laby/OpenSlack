import { describe, expect, it, vi } from 'vitest';
import { HostRuntime } from '../runtime.js';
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

describe('HostRuntime round-five timing and shadow boundaries', () => {
  it('wakes a pending apply unload when dispose has the same INACTIVE epoch', async () => {
    const ctx = new Context() as any;
    const started = deferred();
    const never = deferred();
    const remove = ctx.provide('switchable', { value: 1 });
    const fiber = ctx.plugin({
      inject: ['switchable'],
      async apply() {
        started.resolve();
        await never.promise;
      },
    });
    await started.promise;
    await remove();
    await tick();
    const outcome = await Promise.race([
      fiber.dispose().then(() => 'disposed'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 150)),
    ]);
    expect(outcome).toBe('disposed');
  });

  it('provides a teardown token to disposers invoked through a service notification', async () => {
    const runtime = new HostRuntime();
    const events: string[] = [];
    await runtime.activate({
      id: 'test.notify-disposer',
      version: '1.0.0',
      definition: (ctx: any) => {
        const cleanup = ctx.effect(() => async () => {
          await runtime.dispose();
          events.push('clean-disposed');
        });
        ctx.on(
          'internal/service',
          (name: string) => {
            if (name === 'triggerService') void cleanup();
          },
          { global: true },
        );
      },
    });
    expect(() => runtime.provide('triggerService', { value: 1 })).toThrowError(
      expect.objectContaining({ code: 'HOST_RUNTIME_DISPOSED' }),
    );
    await tick();
    expect(events).toEqual(['clean-disposed']);
    await runtime.dispose();
  });

  it('publishes the shared dispose promise before synchronous disposer callbacks run', async () => {
    const runtime = new HostRuntime({ services: { hostService: { value: true } } });
    const gate = deferred();
    let nestedDispose: Promise<void> | undefined;
    let servicesDuringCleanup: readonly string[] = [];
    await runtime.activate({
      id: 'test.dispose-publication',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.on(
          'internal/plugin',
          (fiber: any) => {
            if (fiber.uid === null && !nestedDispose) nestedDispose = runtime.dispose();
          },
          { global: true },
        );
        ctx.effect(() => async () => {
          servicesDuringCleanup = runtime.snapshot().services;
          await gate.promise;
        });
      },
    });
    const outer = runtime.dispose();
    await tick();
    expect(nestedDispose).toBeDefined();
    await nestedDispose;
    expect(servicesDuringCleanup).toContain('hostService');
    let outerDone = false;
    void outer.then(() => {
      outerDone = true;
    });
    await tick();
    expect(outerDone).toBe(false);
    gate.resolve();
    await outer;
  });

  it('does not leak operation or teardown context into detached timers', async () => {
    const runtime = new HostRuntime();
    const timerActivations: string[] = [];
    const timerDisposals: Promise<void>[] = [];
    await runtime.activate({
      id: 'test.timer-lease',
      version: '1.0.0',
      definition: (ctx: any) => {
        setTimeout(() => {
          void runtime
            .activate({
              id: 'test.timer-activation',
              version: '1.0.0',
              definition: () => {},
            })
            .then(
              () => timerActivations.push('active'),
              (error) => timerActivations.push(String(error?.code)),
            );
        }, 20);
        ctx.effect(() => () => {
          setTimeout(() => {
            timerDisposals.push(runtime.dispose());
            void runtime
              .activate({
                id: 'test.after-timer',
                version: '1.0.0',
                definition: () => {},
              })
              .catch((error) => timerActivations.push(String(error?.code)));
          }, 20);
        });
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(timerActivations).toEqual(['active']);
    const disposal = runtime.dispose();
    await disposal;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(timerDisposals[0]).toBe(disposal);
    expect(timerActivations).toEqual(['active', 'HOST_RUNTIME_DISPOSED']);
  });

  it('publishes inFlight before the first disposer can re-enter the wrapper', async () => {
    const ctx = new Context() as any;
    const gate = deferred();
    let wrapper!: () => Promise<void>;
    let reentrant: Promise<void> | undefined;
    let first = true;
    await ctx.plugin((pluginCtx: any) => {
      wrapper = pluginCtx.effect(() => async () => {
        if (first) {
          first = false;
          reentrant = wrapper();
        }
        await gate.promise;
      });
    });
    const pending = wrapper();
    await tick();
    expect(reentrant).toBeDefined();
    expect(reentrant).toBe(pending);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    gate.resolve();
    await pending;
    expect(settled).toBe(true);
  });

  it('normalizes hostile stack getters into a real activation error', async () => {
    const runtime = new HostRuntime();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const hostile = {
        get stack(): string {
          throw 0;
        },
      };
      await expect(
        runtime.activate({
          id: 'test.hostile-stack',
          version: '1.0.0',
          definition: () => {
            throw hostile;
          },
        }),
      ).rejects.toBeInstanceOf(Error);
      expect(runtime.snapshot().modules).toEqual([]);
    } finally {
      errors.mockRestore();
      await runtime.dispose();
    }
  });

  it('serves explicit isolate providers from non-root service methods without extra inject', async () => {
    const root = new Context() as any;
    class Outer extends Service {
      constructor(ctx: any) {
        super(ctx, 'outerIsolated');
      }
      probe() {
        const iso = this.ctx.isolate('dep') as any;
        iso.provide('dep', { which: 'explicit' });
        return iso.dep.which;
      }
    }
    await root.plugin((ctx: any) => {
      new Outer(ctx);
    });
    let result: unknown;
    const consumer = await root.plugin({
      inject: ['outerIsolated'],
      apply(ctx: any) {
        result = ctx.outerIsolated.probe();
      },
    });
    expect(result).toBe('explicit');
    await consumer.dispose();
  });

  it('keeps the called service definition shadow instead of the caller shadow', async () => {
    const root = new Context() as any;
    root.provide('dep', { which: 'root' });
    class BService extends Service {
      constructor(ctx: any) {
        super(ctx, 'bService');
      }
      read() {
        return (this.ctx as any).dep.which;
      }
    }
    class AService extends Service {
      constructor(ctx: any) {
        super(ctx, 'aService');
      }
      callB() {
        return (this.ctx as any).bService.read();
      }
    }
    await root.plugin({
      inject: ['dep'],
      apply(ctx: any) {
        new BService(ctx);
        new AService(ctx);
      },
    });
    const iso = root.isolate('dep');
    iso.provide('dep', { which: 'isolated' });
    let result: unknown;
    await iso.plugin({
      inject: ['aService'],
      apply(ctx: any) {
        result = ctx.aService.callB();
      },
    });
    expect(result).toBe('root');
  });

  it('retains explicit isolation when a Service is constructed on an isolated shadow', async () => {
    const root = new Context() as any;
    root.provide('dep', { which: 'root' });
    class Inner extends Service {
      constructor(ctx: any) {
        super(ctx, 'innerIsolated');
      }
      read() {
        return (this.ctx as any).dep.which;
      }
    }
    class Outer extends Service {
      constructor(ctx: any) {
        super(ctx, 'outerFactory');
      }
      make() {
        const iso = this.ctx.isolate('dep') as any;
        iso.provide('dep', { which: 'iso' });
        return new Inner(iso);
      }
    }
    await root.plugin((ctx: any) => {
      new Outer(ctx);
    });
    const consumer = await root.plugin({
      inject: ['outerFactory'],
      apply(ctx: any) {
        ctx.outerFactory.make();
      },
    });
    expect(root.innerIsolated.read()).toBe('iso');
    await consumer.dispose();
  });

  it('bounds inject arrays before iterating even when length is forged', async () => {
    const runtime = new HostRuntime();
    const forged = new Proxy([], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'length') {
          return { value: Number.POSITIVE_INFINITY, enumerable: false, configurable: false };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    await expect(
      runtime.activate({
        id: 'test.forged-length',
        version: '1.0.0',
        definition: { inject: forged as never, apply() {} },
      }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_INVALID' });
    await runtime.dispose();
  });

  it('accepts checkProto inherited from a prototype chain and marks queued replacement unloading', async () => {
    const runtime = new HostRuntime({
      services: { inheritedService: { value: 1 } },
    });
    const parent = Object.create(null) as Record<PropertyKey, unknown>;
    Object.defineProperty(parent, symbols.checkProto, {
      value: true,
      enumerable: false,
      configurable: true,
    });
    parent.inheritedService = null;
    const child = Object.create(parent) as Record<PropertyKey, unknown>;
    await expect(
      runtime.activate({
        id: 'test.inherited-marker',
        version: '1.0.0',
        definition: { inject: child as never, apply() {} },
      }),
    ).resolves.toMatchObject({ state: 'active' });
    await runtime.activate({
      id: 'test.queued-target',
      version: '1.0.0',
      replaceable: true,
      definition: () => {},
    });
    const started = deferred();
    const gate = deferred();
    const blocker = runtime.activate({
      id: 'test.queue-blocker',
      version: '1.0.0',
      definition: async () => {
        started.resolve();
        await gate.promise;
      },
    });
    await started.promise;
    const replacing = runtime.replace('test.queued-target', {
      id: 'test.queued-target',
      version: '2.0.0',
      definition: () => {},
    });
    expect(
      runtime.snapshot().modules.find((module) => module.id === 'test.queued-target')?.state,
    ).toBe('unloading');
    gate.resolve();
    await blocker;
    await expect(replacing).resolves.toMatchObject({
      outcome: 'replaced',
      module: { version: '2.0.0', state: 'active' },
    });
    await runtime.dispose();
  });
});
