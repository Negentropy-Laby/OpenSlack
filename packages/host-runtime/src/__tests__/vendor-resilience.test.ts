import { describe, expect, it } from 'vitest';
import { clone, hyphenate } from '../vendor/cosmokit/index.js';
import { Context, Service } from '../vendor/cordis/index.js';
import { withProps } from '../vendor/cordis/utils.js';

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

describe('Cordis lifecycle resilience', () => {
  it('isolates throwing status observers without tainting fiber construction', async () => {
    const ctx = new Context() as any;
    let statusErrors = 0;
    ctx.on(
      'internal/status',
      () => {
        statusErrors += 1;
        throw new Error('status observer failed');
      },
      { global: true },
    );
    let applied = 0;
    let cleaned = 0;
    const fiber = await ctx.plugin((pluginCtx: any) => {
      applied += 1;
      pluginCtx.effect(() => () => {
        cleaned += 1;
      });
    });
    expect(applied).toBe(1);
    expect(statusErrors).toBeGreaterThan(0);
    await fiber.dispose();
    expect(cleaned).toBe(1);
  });

  it('does not block disposal on an async generator awaiting a gate and closes it after resumption', async () => {
    const ctx = new Context() as any;
    const gate = deferred();
    const events: string[] = [];
    const fiber = await ctx.plugin((pluginCtx: any) => {
      pluginCtx.effect(async function* () {
        try {
          yield () => events.push('collected-cleanup');
          await gate.promise;
          yield () => events.push('late-cleanup');
          events.push('unreachable-after-cancel');
        } finally {
          events.push('finally');
        }
      });
    });
    await tick();
    const disposal = fiber.dispose();
    const outcome = await Promise.race([
      disposal.then(() => 'disposed'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 100)),
    ]);
    expect(outcome).toBe('disposed');
    expect(events).toEqual(['collected-cleanup']);
    gate.resolve();
    await tick();
    expect(events).toEqual(['collected-cleanup', 'late-cleanup', 'finally']);
  });

  it('closes a synchronous iterator when collecting a yielded value fails', async () => {
    const ctx = new Context() as any;
    let closed = false;
    await expect(
      ctx.plugin((pluginCtx: any) => {
        pluginCtx.effect(function* () {
          try {
            yield 42 as never;
          } finally {
            closed = true;
          }
        });
      }),
    ).rejects.toThrow('Invalid effect');
    expect(closed).toBe(true);
  });

  it('leaves no ghost service when internal/service observers throw', async () => {
    const ctx = new Context() as any;
    ctx.on(
      'internal/service',
      (name: string) => {
        if (name === 'ghostService') throw new Error('service observer failed');
      },
      { global: true },
    );
    const dispose = ctx.provide('ghostService', { ready: true });
    expect(Reflect.ownKeys(ctx.reflect.store).map((key) => ctx.reflect.store[key]?.name)).toEqual([
      'ghostService',
    ]);
    await dispose();
    expect(Reflect.ownKeys(ctx.reflect.store)).toEqual([]);
    expect(ctx.fiber.provisions.size).toBe(0);
  });

  it('memoizes public effect cleanup and shares the in-flight promise', async () => {
    const ctx = new Context() as any;
    const gate = deferred();
    let cleanups = 0;
    const wrapper = ctx.effect(async () => async () => {
      cleanups += 1;
      await gate.promise;
    });
    const disposeAsync = await wrapper;
    const first = disposeAsync();
    const second = disposeAsync();
    expect(second).toBe(first);
    await tick();
    expect(cleanups).toBe(1);
    gate.resolve();
    await first;
    expect(cleanups).toBe(1);
  });

  it('runs cleanup once when an async generator setup rejects', async () => {
    const ctx = new Context() as any;
    let cleanups = 0;
    const wrapper = ctx.effect(async function* () {
      yield () => {
        cleanups += 1;
      };
      throw new Error('setup failed after yield');
    });
    await tick();
    expect(cleanups).toBe(1);
    expect(wrapper()).toBeUndefined();
    await tick();
    expect(cleanups).toBe(1);
  });

  it('uses each definition schema even when the apply callback is shared', async () => {
    const ctx = new Context() as any;
    const seen: unknown[] = [];
    const apply = (_pluginCtx: unknown, value: unknown) => {
      seen.push(value);
    };
    const pluginA = {
      name: 'schemaA',
      apply,
      Config: {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate(value: unknown) {
            return { value: `A:${String(value)}` };
          },
        },
      },
    };
    const pluginB = {
      name: 'schemaB',
      apply,
      Config: {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate(value: unknown) {
            return value === 'valid'
              ? { value: `B:${String(value)}` }
              : { issues: [{ message: 'B requires valid' }] };
          },
        },
      },
    };
    await ctx.plugin(pluginA, 'x');
    await ctx.plugin(pluginB, 'valid');
    expect(seen).toEqual(['A:x', 'B:valid']);
    await expect(ctx.plugin(pluginB, 'invalid')).rejects.toThrow('B requires valid');
  });

  it('observes rejected async config validation while rejecting unsupported async schemas', async () => {
    const ctx = new Context() as any;
    const messages: Array<{ args: unknown[]; type: string }> = [];
    ctx.logger.exporter({
      export(message: { args: unknown[]; type: string }) {
        messages.push(message);
      },
    });
    let rejectedReason: unknown;
    const plugin = {
      apply() {},
      Config: {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate: () =>
            Promise.reject(
              (() => {
                rejectedReason = new Error('async schema rejected');
                return rejectedReason;
              })(),
            ),
        },
      },
    };
    await expect(ctx.plugin(plugin, 'x')).rejects.toThrow(
      'Async config validation is not supported',
    );
    await tick();
    expect(
      messages.some(
        (message) => message.type === 'error' && message.args.some((arg) => arg === rejectedReason),
      ),
    ).toBe(true);
  });

  it('returns boolean disposers for non-global internal/update listeners and once', async () => {
    const ctx = new Context() as any;
    const off = ctx.on('internal/update', () => {});
    expect(off()).toBe(true);
    expect(off()).toBe(false);
    const once = ctx.once('internal/update', () => {});
    expect(once()).toBe(true);
    expect(once()).toBe(false);
  });

  it('supports the object overload of mixin', async () => {
    const ctx = new Context() as any;
    const source = {
      value: 3,
      add(amount: number) {
        return this.value + amount;
      },
    };
    const off = ctx.mixin(source, ['value', 'add']);
    expect(ctx.value).toBe(3);
    expect(ctx.add(4)).toBe(7);
    await off();
  });

  it('awaits fiber cleanup in registry.delete and logs rejections', async () => {
    const ctx = new Context() as any;
    const gate = deferred();
    let finished = false;
    const plugin = (pluginCtx: any) => {
      pluginCtx.effect(() => async () => {
        await gate.promise;
        finished = true;
      });
    };
    await ctx.plugin(plugin);
    let deletionFinished = false;
    const deletion = ctx.registry.delete(plugin).then((runtime: unknown) => {
      deletionFinished = true;
      return runtime;
    });
    await tick();
    expect(finished).toBe(false);
    expect(deletionFinished).toBe(false);
    gate.resolve();
    const deletedRuntime = await deletion;
    expect(deletedRuntime).toBeDefined();
    expect(deletedRuntime?.fibers.length).toBe(0);
    expect(finished).toBe(true);

    const failingPlugin = (pluginCtx: any) => {
      pluginCtx.effect(() => async () => {
        throw new Error('async registry cleanup failed');
      });
    };
    await ctx.plugin(failingPlugin);
    await expect(ctx.registry.delete(failingPlugin)).resolves.toBeDefined();
    expect(
      ctx.logger.buffer.some((message: { args: unknown[] }) =>
        message.args.some(
          (arg) => arg instanceof Error && arg.message === 'async registry cleanup failed',
        ),
      ),
    ).toBe(true);
  });

  it('terminates null-prototype intercept chains', () => {
    const ctx = new Context() as any;
    const intercept = Object.create(null);
    intercept.demo = { tag: 'root' };
    ctx[Context.intercept] = intercept;
    class DemoService extends Service {
      constructor() {
        super(ctx, 'demo');
      }
    }
    const service = new DemoService();
    expect(service[Service.resolveIntercept]()).toEqual({ tag: 'root' });
  });

  it('preserves frozen errors through stack composition', async () => {
    const ctx = new Context() as any;
    const frozen = Object.freeze(
      Object.assign(new Error('frozen plugin failure'), { code: 'FROZEN_PLUGIN_FAILURE' }),
    );
    await expect(
      ctx.plugin(() => {
        throw frozen;
      }),
    ).rejects.toBe(frozen);
  });

  it('logs cyclic causes and self-referential aggregates without recursion failure', () => {
    const ctx = new Context() as any;
    const messages: unknown[] = [];
    ctx.logger.exporter({
      export(message: unknown) {
        messages.push(message);
      },
    });
    const cyclic = Object.assign(new Error('cyclic cause'), {}) as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    ctx.logger.error(cyclic);
    expect(messages).toHaveLength(1);

    const aggregate = new AggregateError([], 'cyclic aggregate');
    (aggregate.errors as unknown[]).push(aggregate);
    ctx.logger.error(aggregate);
    expect(messages).toHaveLength(2);

    let deep: Error & { cause?: unknown } = new Error('leaf');
    for (let index = 0; index < 80; index += 1) {
      deep = Object.assign(new Error(`level ${index}`), { cause: deep });
    }
    expect(() => ctx.logger.error(deep)).not.toThrow();
    expect(messages.length).toBeGreaterThan(2);
    expect(messages.length).toBeLessThan(40);
  });

  it('overlays only own properties in withProps', () => {
    const inherited = {
      toString() {
        return 'inherited';
      },
    };
    const props = Object.create(inherited) as { own?: string };
    props.own = 'overlay';
    const target = {
      own: 'target',
      toString() {
        return 'target-string';
      },
    };
    const proxied = withProps(target, props);
    expect(proxied.toString()).toBe('target-string');
    expect(proxied.own).toBe('overlay');
    proxied.own = 'changed';
    expect(props.own).toBe('overlay');
    expect(target.own).toBe('changed');
  });

  it('clones typed arrays and DataViews with their concrete prototypes', () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 4, 5]);
    const view = new Uint16Array(bytes.buffer, 2, 2);
    const copiedView = clone(view);
    expect(copiedView).toBeInstanceOf(Uint16Array);
    expect(copiedView.byteLength).toBe(4);
    expect([...copiedView]).toEqual([...view]);
    copiedView[0] = 99;
    expect(view[0]).not.toBe(99);

    const data = new DataView(bytes.buffer, 1, 3);
    const copiedData = clone(data);
    expect(copiedData).toBeInstanceOf(DataView);
    expect(copiedData.byteLength).toBe(3);
    expect(copiedData.getUint8(0)).toBe(data.getUint8(0));
    copiedData.setUint8(0, 200);
    expect(data.getUint8(0)).not.toBe(200);
  });

  it('formats very long logger-compatible names without argument spreading', () => {
    const name = 'A'.repeat(130_000);
    expect(() => hyphenate(name)).not.toThrow();
    expect(hyphenate(name)).toHaveLength(name.length);
  });

  it('clones sparse arrays with extra keys, descriptors and cycles intact', () => {
    const source = new Array(5);
    source[2] = { value: 1 };
    source[4] = source;
    const marker = Symbol('marker');
    (source as any).extra = 'kept';
    (source as any)[marker] = 'symbol';
    Object.defineProperty(source, 'hidden', {
      value: 'non-enumerable',
      enumerable: false,
      writable: false,
      configurable: true,
    });
    const copied = clone(source);
    expect(copied).not.toBe(source);
    expect(copied).toBeInstanceOf(Array);
    expect(copied).toHaveLength(5);
    expect(0 in copied).toBe(false);
    expect(1 in copied).toBe(false);
    expect(2 in copied).toBe(true);
    expect(3 in copied).toBe(false);
    expect(copied[2]).not.toBe(source[2]);
    expect(copied[2]).toEqual({ value: 1 });
    expect(copied[4]).toBe(copied);
    expect((copied as any).extra).toBe('kept');
    expect((copied as any)[marker]).toBe('symbol');
    const hidden = Reflect.getOwnPropertyDescriptor(copied, 'hidden');
    expect(hidden).toMatchObject({
      value: 'non-enumerable',
      enumerable: false,
      writable: false,
      configurable: true,
    });
  });

  it('closes an async generator whose iteration fails without epoch cancellation', async () => {
    const ctx = new Context() as any;
    let closed = false;
    const wrapper = ctx.effect(async function* () {
      try {
        yield 42 as never;
        await Promise.resolve();
      } finally {
        closed = true;
      }
    });
    try {
      await wrapper;
    } catch {
      // The effect rejection is logged; this test asserts iterator closure.
    }
    await tick();
    expect(closed).toBe(true);
  });

  it('does not delete a newer same-callback runtime registered during registry deletion', async () => {
    const ctx = new Context() as any;
    const plugin = (pluginCtx: any) => {
      pluginCtx.effect(() => () => {});
    };
    let registerReplacement = true;
    ctx.on(
      'internal/plugin',
      (fiber: any) => {
        if (fiber.uid === null && registerReplacement) {
          registerReplacement = false;
          void ctx.plugin(plugin);
        }
      },
      { global: true },
    );
    await ctx.plugin(plugin);
    const previousRuntime = ctx.registry.get(plugin);
    await ctx.registry.delete(plugin);
    expect(previousRuntime.fibers.length).toBe(0);
    const currentRuntime = ctx.registry.get(plugin);
    expect(currentRuntime).toBeDefined();
    expect(currentRuntime).not.toBe(previousRuntime);
    expect(currentRuntime.fibers.length).toBe(1);
    await ctx.registry.delete(plugin);
  });

  it('does not use inherited Object.prototype values as exporter level thresholds', () => {
    const ctx = new Context() as any;
    const delivered: string[] = [];
    ctx.logger.exporter({
      levels: { default: 0 },
      export(message: { args: unknown[] }) {
        delivered.push(String(message.args[0]));
      },
    });
    const named = ctx.logger('constructor');
    named.info('must-be-filtered');
    ctx.logger('worker').info('also-filtered');
    expect(delivered).toEqual([]);
    const allowed: string[] = [];
    ctx.logger.exporter({
      levels: { constructor: 2, default: 0 },
      export(message: { args: unknown[] }) {
        allowed.push(String(message.args[0]));
      },
    });
    named.info('explicitly-allowed');
    expect(allowed).toEqual(['explicitly-allowed']);
  });
});
