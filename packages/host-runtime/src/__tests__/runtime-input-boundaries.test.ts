import { describe, expect, it, vi } from 'vitest';
import { HostRuntime, HostRuntimeError } from '../runtime.js';
import { Service } from '../vendor/cordis/index.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('HostRuntime immutable module inputs and service ownership', () => {
  it('captures definition metadata and apply exactly once', async () => {
    const runtime = new HostRuntime();
    let applyReads = 0;
    let injectReads = 0;
    let schemaReads = 0;
    let validations = 0;
    const applied: unknown[] = [];
    const schema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate(value: unknown) {
          validations += 1;
          return { value: { wrapped: value } };
        },
      },
    };
    const apply = vi.fn((_ctx: unknown, config: unknown) => {
      applied.push(config);
    });
    const definition: Record<PropertyKey, unknown> = {};
    Object.defineProperties(definition, {
      apply: {
        enumerable: true,
        get() {
          applyReads += 1;
          return applyReads === 1 ? apply : 42;
        },
      },
      inject: {
        enumerable: true,
        get() {
          injectReads += 1;
          return [];
        },
      },
      Config: {
        enumerable: true,
        get() {
          schemaReads += 1;
          return schema;
        },
      },
    });
    await runtime.activate({
      id: 'test.metadata',
      version: '1.0.0',
      definition: definition as never,
      config: { value: 1 },
    });
    expect(applyReads).toBe(1);
    expect(injectReads).toBe(1);
    expect(schemaReads).toBe(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(applied).toEqual([{ wrapped: { value: 1 } }]);
    expect(validations).toBe(1);
    schema['~standard'].validate = () => {
      throw new Error('mutated schema must not run');
    };
    await runtime.dispose();
  });

  it('recursively snapshots inject declarations before the mount microtask', async () => {
    const runtime = new HostRuntime({ services: { dependency: { value: 'host' } } });
    let applied = false;
    const inject: Record<string, null> = { dependency: null };
    const activation = runtime.activate({
      id: 'test.inject',
      version: '1.0.0',
      definition: {
        inject: inject as never,
        apply() {
          applied = true;
        },
      },
    });
    delete inject.dependency;
    inject.changed = null;
    expect(await activation).toMatchObject({ state: 'active' });
    expect(applied).toBe(true);
    await runtime.dispose();
  });

  it('snapshots arrays without iterating them and preserves sparse and extra properties', async () => {
    const runtime = new HostRuntime();
    let iteratorCalls = 0;
    const list = new Array<string>(3);
    list[1] = 'present';
    Object.defineProperty(list, Symbol.iterator, {
      value() {
        iteratorCalls += 1;
        throw new Error('custom iterator must not run');
      },
    });
    (list as unknown as Record<PropertyKey, unknown>).extra = 'kept';
    const tenant = Symbol('tenant');
    (list as unknown as Record<PropertyKey, unknown>)[tenant] = 'symbol-value';
    const config: Record<PropertyKey, unknown> = { list };
    config.self = config;
    let seen: any;
    await runtime.activate({
      id: 'test.array',
      version: '1.0.0',
      definition: (_ctx: unknown, value: unknown) => {
        seen = value;
      },
      config,
    });
    expect(iteratorCalls).toBe(0);
    expect(seen.list).toBeInstanceOf(Array);
    expect(seen.list).toHaveLength(3);
    expect(0 in seen.list).toBe(false);
    expect(1 in seen.list).toBe(true);
    expect(seen.list[1]).toBe('present');
    expect(2 in seen.list).toBe(false);
    expect(seen.list.extra).toBe('kept');
    expect(seen.list[tenant]).toBe('symbol-value');
    expect(seen.self).toBe(seen);
    expect(Object.isFrozen(seen)).toBe(true);
    expect(Object.isFrozen(seen.list)).toBe(true);
    await runtime.dispose();
  });

  it('preserves symbol keys and snapshots accessor values once', async () => {
    const runtime = new HostRuntime();
    const key = Symbol('key');
    let reads = 0;
    const config: Record<PropertyKey, unknown> = {};
    Object.defineProperty(config, key, {
      enumerable: true,
      get() {
        reads += 1;
        return reads;
      },
    });
    let seen: any;
    await runtime.activate({
      id: 'test.symbols',
      version: '1.0.0',
      definition: (_ctx: unknown, value: unknown) => {
        seen = value;
      },
      config,
    });
    expect(reads).toBe(1);
    expect(seen[key]).toBe(1);
    expect(Object.keys(config)).toEqual([]);
    await runtime.dispose();
  });

  it.each([
    ['Date', new Date(0)],
    ['Map', new Map([['a', 1]])],
    ['Set', new Set([1])],
    ['RegExp', /a/g],
    ['typed array', new Uint8Array([1, 2])],
    ['class instance', new (class Example {})()],
    ['function', () => 1],
  ])('rejects unsupported config value %s with a typed error', async (_label, value) => {
    const runtime = new HostRuntime();
    await expect(
      runtime.activate({
        id: 'test.unsupported',
        version: '1.0.0',
        definition: () => {},
        config: { value },
      }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_INVALID' });
    expect(runtime.snapshot().modules).toEqual([]);
    await runtime.dispose();
  });

  it('does not share a captured schema with later caller mutation during rollback', async () => {
    const runtime = new HostRuntime();
    let validations = 0;
    const applied: unknown[] = [];
    const schema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate(value: unknown) {
          validations += 1;
          return { value: `v:${String(value)}` };
        },
      },
    };
    const definition = {
      Config: schema,
      apply(_ctx: unknown, config: unknown) {
        applied.push(config);
      },
    };
    await runtime.activate({
      id: 'test.schema-rollback',
      version: '1.0.0',
      replaceable: true,
      config: 'x',
      definition,
    });
    schema['~standard'].validate = () => {
      throw new Error('mutated schema must not run');
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runtime.replace('test.schema-rollback', {
        id: 'test.schema-rollback',
        version: '2.0.0',
        definition: () => {
          throw new Error('force rollback');
        },
      });
      expect(result.outcome).toBe('rolled_back');
    } finally {
      errors.mockRestore();
    }
    expect(validations).toBe(2);
    expect(applied).toEqual(['v:x', 'v:x']);
    await runtime.dispose();
  });

  it('returns true once for an async service disposer and awaits its cleanup on dispose', async () => {
    const runtime = new HostRuntime();
    const gate = deferred();
    let cleanupStarted = false;
    let cleanupFinished = false;
    const remove = runtime.provide('ownedService', { value: true });
    await runtime.activate({
      id: 'test.service-dependent',
      version: '1.0.0',
      definition: {
        inject: ['ownedService'],
        apply(ctx: any) {
          ctx.effect(() => async () => {
            cleanupStarted = true;
            await gate.promise;
            cleanupFinished = true;
          });
        },
      },
    });
    expect(remove()).toBe(true);
    expect(remove()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cleanupStarted).toBe(true);
    expect(runtime.snapshot().services).toEqual([]);
    let disposed = false;
    const disposal = runtime.dispose().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disposed).toBe(false);
    gate.resolve();
    await disposal;
    expect(cleanupFinished).toBe(true);
  });

  it('survives hostile error code getters during replacement and rollback', async () => {
    const runtime = new HostRuntime();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runtime.activate({
        id: 'test.hostile-errors',
        version: '1.0.0',
        replaceable: true,
        definition: () => {},
      });
      const result = await runtime.replace('test.hostile-errors', {
        id: 'test.hostile-errors',
        version: '2.0.0',
        definition: () => {
          const error = new Error('hostile next');
          Object.defineProperty(error, 'code', {
            get() {
              throw new Error('code getter exploded');
            },
          });
          throw error;
        },
      });
      expect(result.outcome).toBe('rolled_back');
      expect(result.errorCode).toBe('HOST_RUNTIME_MODULE_ACTIVATION_FAILED');
      expect(runtime.snapshot().modules[0]).toMatchObject({
        version: '1.0.0',
        state: 'active',
      });
    } finally {
      errors.mockRestore();
    }
    await runtime.dispose();
  });

  it('prefers disposal over a concurrent apply rejection and wraps forged lifecycle codes', async () => {
    const runtime = new HostRuntime();
    const started = deferred();
    const gate = deferred();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const activation = runtime.activate({
        id: 'test.race-failure',
        version: '1.0.0',
        definition: async () => {
          started.resolve();
          await gate.promise;
          throw new Error('late apply failure');
        },
      });
      await started.promise;
      const disposal = runtime.dispose();
      gate.reject(new Error('rejected while disposing'));
      await expect(activation).rejects.toMatchObject({ code: 'HOST_RUNTIME_DISPOSED' });
      await disposal;

      const active = new HostRuntime();
      await expect(
        active.activate({
          id: 'test.forged-code',
          version: '1.0.0',
          definition: () => {
            throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
          },
        }),
      ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED' });
      expect(active.disposed).toBe(false);
      expect(active.snapshot().modules).toEqual([]);
      await active.dispose();
    } finally {
      errors.mockRestore();
    }
  });

  it('reports services provided by modules and Service subclasses in snapshots', async () => {
    class ModuleService extends Service {
      constructor(ctx: any) {
        super(ctx, 'classService');
      }
    }
    const runtime = new HostRuntime();
    await runtime.activate({
      id: 'test.module-services',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.provide('directService', { ready: true });
        new ModuleService(ctx);
      },
    });
    expect(runtime.snapshot().services).toEqual(['classService', 'directService']);
    await runtime.dispose();
    expect(runtime.snapshot().services).toEqual([]);
  });
});
