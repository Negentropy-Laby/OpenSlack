import { describe, expect, it, vi } from 'vitest';
import type { HostRuntimeContext } from '../index.js';
import { HostRuntime, HostRuntimeError } from '../runtime.js';
import { Context, symbols } from '../vendor/cordis/index.js';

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

describe('HostRuntime round-three lifecycle and metadata boundaries', () => {
  it('preempts a pending apply during dispose and cleans recorded fibers and services', async () => {
    const runtime = new HostRuntime({ services: { hostService: { value: 1 } } });
    const facade: HostRuntimeContext = runtime.context;
    expect(typeof facade.provide).toBe('function');
    let cleaned = 0;
    await runtime.activate({
      id: 'test.ready',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.effect(() => () => {
          cleaned += 1;
        });
      },
    });
    const started = deferred();
    const never = deferred();
    const activation = runtime.activate({
      id: 'test.pending-apply',
      version: '1.0.0',
      definition: async () => {
        started.resolve();
        await never.promise;
      },
    });
    await started.promise;
    const disposal = runtime.dispose();
    const outcome = await Promise.race([
      disposal.then(() => 'disposed'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 150)),
    ]);
    expect(outcome).toBe('disposed');
    await expect(activation).rejects.toMatchObject({ code: 'HOST_RUNTIME_DISPOSED' });
    expect(cleaned).toBe(1);
    expect(runtime.snapshot()).toMatchObject({ disposed: true, modules: [], services: [] });
  });

  it('waits for ordinary Promise effect setup and its returned disposer', async () => {
    const runtime = new HostRuntime();
    const gate = deferred();
    const events: string[] = [];
    await runtime.activate({
      id: 'test.promise-effect',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.effect(async () => {
          await gate.promise;
          return async () => {
            events.push('release:start');
            await Promise.resolve();
            events.push('release:end');
          };
        });
      },
    });
    let disposed = false;
    const disposal = runtime.dispose().then(() => {
      disposed = true;
    });
    await tick();
    expect(disposed).toBe(false);
    expect(events).toEqual([]);
    gate.resolve();
    await disposal;
    expect(disposed).toBe(true);
    expect(events).toEqual(['release:start', 'release:end']);
  });

  it('cancels a long-lived async generator returned by a plugin definition', async () => {
    const ctx = new Context() as any;
    const gate = deferred();
    const events: string[] = [];
    const fiber = ctx.plugin(async function* () {
      try {
        events.push('start');
        yield () => events.push('yield-cleanup');
        await gate.promise;
        events.push('after-gate');
      } finally {
        events.push('finally');
      }
    });
    await Promise.resolve();
    await Promise.resolve();
    const disposal = fiber.dispose();
    const outcome = await Promise.race([
      disposal.then(() => 'disposed'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 150)),
    ]);
    expect(outcome).toBe('disposed');
    expect(events).toEqual(['start', 'yield-cleanup']);
    gate.resolve();
    await tick();
    expect(events).toEqual(['start', 'yield-cleanup', 'after-gate', 'finally']);
  });

  it('lets an effect disposer re-enter dispose without self-deadlock', async () => {
    const runtime = new HostRuntime();
    const events: string[] = [];
    let inner: Promise<void> | undefined;
    await runtime.activate({
      id: 'test.reentrant-dispose',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.effect(() => async () => {
          inner = runtime.dispose();
          await inner;
          events.push('disposer-finished');
        });
      },
    });
    const outcome = await Promise.race([
      runtime.dispose().then(() => 'disposed'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 150)),
    ]);
    expect(outcome).toBe('disposed');
    expect(inner).toBeDefined();
    await inner;
    expect(events).toEqual(['disposer-finished']);
    expect(runtime.disposed).toBe(true);
  });

  it('logs an async effect setup rejection and runs its cleanup once', async () => {
    const ctx = new Context() as any;
    const messages: Array<{ type: string; args: unknown[] }> = [];
    ctx.logger.exporter({
      export(message: { type: string; args: unknown[] }) {
        messages.push(message);
      },
    });
    const reason = new Error('async effect setup failed');
    ctx.effect(async () => {
      throw reason;
    });
    await tick();
    expect(
      messages.some(
        (message) =>
          message.type === 'error' && message.args.some((argument) => argument === reason),
      ),
    ).toBe(true);
  });

  it('keeps logging and unloading when an error has hostile cause and aggregate accessors', async () => {
    const ctx = new Context() as any;
    const hostile = new Error('hostile error');
    Object.defineProperty(hostile, 'cause', {
      get() {
        throw new Error('cause getter exploded');
      },
    });
    expect(() => ctx.logger.error(hostile)).not.toThrow();

    const members = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') return 1;
        if (prop === '0') throw new Error('aggregate member exploded');
        return Reflect.get(target, prop, receiver);
      },
    });
    const aggregate = new Error('hostile aggregate');
    Object.defineProperty(aggregate, 'errors', { value: members });
    expect(() => ctx.logger.error(aggregate)).not.toThrow();

    let siblingCleaned = false;
    const fiber = await ctx.plugin((pluginCtx: any) => {
      pluginCtx.effect(() => () => {
        siblingCleaned = true;
      });
      pluginCtx.effect(function* () {
        yield () => {
          throw hostile;
        };
      });
    });
    await expect(fiber.dispose()).resolves.toBeUndefined();
    expect(siblingCleaned).toBe(true);
  });

  it('retries a failed module after dependency replacement and exposes its failure code', async () => {
    const runtime = new HostRuntime();
    let attempts = 0;
    let mode = 'fail';
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runtime.activate({
        id: 'test.retry',
        version: '1.0.0',
        definition: {
          inject: ['switchable'],
          apply() {
            attempts += 1;
            if (mode === 'fail') {
              throw Object.assign(new Error('bad provider'), { code: 'PLUGIN_BOOT_FAILED' });
            }
          },
        },
      });
      const removeBad = runtime.provide('switchable', { mode: 'bad' });
      await tick();
      await tick();
      expect(attempts).toBe(1);
      expect(runtime.snapshot().modules[0]).toMatchObject({
        state: 'failed',
        lastErrorCode: 'PLUGIN_BOOT_FAILED',
      });
      expect(removeBad()).toBe(true);
      await tick();
      mode = 'good';
      runtime.provide('switchable', { mode: 'good' });
      await tick();
      await tick();
      expect(attempts).toBe(2);
      expect(runtime.snapshot().modules[0]).toMatchObject({ state: 'active' });
      expect(runtime.snapshot().modules[0]?.lastErrorCode).toBeUndefined();
    } finally {
      errors.mockRestore();
      await runtime.dispose();
    }
  });

  it('accepts inherited decorator inject metadata and null Config', async () => {
    const runtime = new HostRuntime({
      services: { baseService: { value: 1 }, derivedService: { value: 2 } },
    });
    const base = Object.create(null) as Record<PropertyKey, unknown>;
    Object.defineProperty(base, symbols.checkProto, { value: true });
    base.baseService = null;
    const derived = Object.create(base) as Record<PropertyKey, unknown>;
    Object.defineProperty(derived, symbols.checkProto, { value: true });
    derived.derivedService = null;
    let applied = 0;
    await expect(
      runtime.activate({
        id: 'test.decorated',
        version: '1.0.0',
        definition: {
          inject: derived as never,
          Config: null as never,
          apply() {
            applied += 1;
          },
        },
        config: { accepted: true },
      }),
    ).resolves.toMatchObject({ state: 'active' });
    expect(applied).toBe(1);
    await runtime.dispose();
  });

  it.each([
    ['inject string', { inject: 'workspace', apply() {} }],
    ['invalid provide', { provide: 42, apply() {} }],
    ['invalid intercept', { intercept: { service: 'yes' }, apply() {} }],
    ['overlong name', { name: 'a'.repeat(257), apply() {} }],
  ])('rejects invalid definition metadata: %s', async (_label, definition) => {
    const runtime = new HostRuntime();
    await expect(
      runtime.activate({
        id: 'test.invalid-metadata',
        version: '1.0.0',
        definition: definition as never,
      }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_INVALID' });
    expect(runtime.snapshot().modules).toEqual([]);
    await runtime.dispose();
  });

  it('rolls back a registry record when plugin resolution or Fiber construction throws', () => {
    const ctx = new Context() as any;
    const invalid = { inject: 'not-an-object', apply() {} };
    expect(() => ctx.plugin(invalid)).toThrow();
    expect(ctx.registry.size).toBe(0);

    const plugin = () => {};
    const original = ctx.fiber.effect;
    ctx.fiber.effect = () => {
      throw new Error('fiber constructor failed');
    };
    try {
      expect(() => ctx.plugin(plugin)).toThrow('fiber constructor failed');
    } finally {
      ctx.fiber.effect = original;
    }
    expect(ctx.registry.has(plugin)).toBe(false);
    expect(ctx.registry.size).toBe(0);
  });

  it('does not trust any module-supplied HOST_RUNTIME_ diagnostic code', async () => {
    const runtime = new HostRuntime();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        runtime.activate({
          id: 'test.forged-validation',
          version: '1.0.0',
          definition: () => {
            throw Object.assign(new Error('forged'), { code: 'HOST_RUNTIME_MODULE_INVALID' });
          },
        }),
      ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED' });
      await expect(
        runtime.activate({
          id: 'test.forged-rollback',
          version: '1.0.0',
          definition: () => {
            throw Object.assign(new Error('forged'), { code: 'HOST_RUNTIME_ROLLBACK_FAILED' });
          },
        }),
      ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED' });
    } finally {
      errors.mockRestore();
      await runtime.dispose();
    }
  });

  it('keeps a module visible as unloading while async replacement is pending', async () => {
    const runtime = new HostRuntime();
    await runtime.activate({
      id: 'test.visible-replacement',
      version: '1.0.0',
      replaceable: true,
      definition: () => {},
    });
    const started = deferred();
    const gate = deferred();
    const replacement = runtime.replace('test.visible-replacement', {
      id: 'test.visible-replacement',
      version: '2.0.0',
      definition: async () => {
        started.resolve();
        await gate.promise;
      },
    });
    await started.promise;
    expect(runtime.snapshot().modules).toEqual([
      {
        id: 'test.visible-replacement',
        version: '1.0.0',
        generation: 1,
        state: 'unloading',
        replaceable: true,
      },
    ]);
    gate.resolve();
    await expect(replacement).resolves.toMatchObject({
      outcome: 'replaced',
      module: { version: '2.0.0', generation: 2, state: 'active' },
    });
    await runtime.dispose();
  });

  it('rejects a forged host error code without exposing an internal HostRuntimeError', async () => {
    const runtime = new HostRuntime();
    await expect(
      runtime.activate({
        id: 'test.forged-host-error',
        version: '1.0.0',
        definition: () => {
          throw new HostRuntimeError('HOST_RUNTIME_MODULE_INVALID');
        },
      }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED' });
    await runtime.dispose();
  });
});
