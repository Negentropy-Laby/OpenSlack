import { describe, expect, it, vi } from 'vitest';
import { Context } from '../vendor/cordis/index.js';

describe('vendored Cordis contracts', () => {
  it('orders prepended internal/update listeners and exposes boolean removal', async () => {
    const ctx = new Context() as any;
    const calls: string[] = [];
    ctx.on(
      'internal/update',
      (config: number, next: () => number) => {
        calls.push(`late:${config}`);
        return next();
      },
      { global: true },
    );
    const early = ctx.on(
      'internal/update',
      (config: number, next: () => number) => {
        calls.push(`early:${config}`);
        return next();
      },
      { prepend: true, global: true },
    );
    expect(ctx.serial).toBeTypeOf('function');
    const fiber = await ctx.plugin((pluginCtx: any, config: number) => {
      calls.push(`apply:${config}`);
    });
    await fiber.update(7);
    expect(calls).toEqual(['apply:undefined', 'early:7', 'late:7', 'apply:7']);

    expect(early()).toBe(true);
    expect(early()).toBe(false);
    await fiber.update(8);
    expect(calls).toEqual(['apply:undefined', 'early:7', 'late:7', 'apply:7', 'late:8', 'apply:8']);
    await fiber.dispose();
  });

  it('returns true once from on disposers and removes once listeners after firing', () => {
    const ctx = new Context() as any;
    const calls: number[] = [];
    const off = ctx.on('test/evt', (value: number) => calls.push(value));
    ctx.emit('test/evt', 1);
    expect(off()).toBe(true);
    expect(off()).toBe(false);
    ctx.emit('test/evt', 2);

    const once = ctx.once('test/once', (value: number) => calls.push(value));
    ctx.emit('test/once', 3);
    ctx.emit('test/once', 4);
    expect(calls).toEqual([1, 3]);
    expect(once()).toBe(false);
  });

  it('does not let extra option fields replace registration ownership', () => {
    const ctx = new Context() as any;
    const real = vi.fn();
    const injected = vi.fn();
    const options = {
      prepend: true,
      callback: injected,
      ctx: new Context(),
      removed: true,
    };
    const off = ctx.on('test/options', real, options as any);
    ctx.emit('test/options', 'value');
    expect(real).toHaveBeenCalledTimes(1);
    expect(real).toHaveBeenCalledWith('value');
    expect(injected).not.toHaveBeenCalled();
    expect(off()).toBe(true);
  });

  it('passes the EventOptions object to internal/listener observers', () => {
    const ctx = new Context() as any;
    const observed: unknown[] = [];
    ctx.on('internal/listener', (name: string, _listener: unknown, options: unknown) => {
      if (name === 'test/observed' || name === 'test/default-options') observed.push(options);
    });
    const options = { prepend: false };
    ctx.on('test/observed', () => {}, options);
    ctx.on('test/default-options', () => {});
    expect(observed).toHaveLength(2);
    expect(observed[0]).toBe(options);
    expect(observed[1]).toEqual({});
  });

  it('unloads async effects sequentially in reverse registration order', async () => {
    const ctx = new Context();
    const events: string[] = [];
    const fiber = await ctx.plugin((pluginCtx: any) => {
      pluginCtx.effect(() => () => events.push('first'));
      pluginCtx.effect(() => async () => {
        events.push('flush:start');
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push('flush:end');
      });
    });
    await fiber.dispose();
    expect(events).toEqual(['flush:start', 'flush:end', 'first']);
  });

  it('continues with sibling effect disposers after sync throws and async rejections', async () => {
    const ctx = new Context();
    const calls: string[] = [];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fiber = await ctx.plugin((pluginCtx: any) => {
        pluginCtx.effect(function* () {
          yield () => calls.push('sync-after-throw');
          yield () => {
            calls.push('sync-throw');
            throw new Error('sync disposal failure');
          };
        });
        pluginCtx.effect(function* () {
          yield () => calls.push('async-after-reject');
          yield async () => {
            calls.push('async-reject');
            await Promise.resolve();
            throw new Error('async disposal failure');
          };
        });
      });
      await fiber.dispose();
      expect(calls).toEqual([
        'async-reject',
        'async-after-reject',
        'sync-throw',
        'sync-after-throw',
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it('shares one pending effect disposal and runs its disposer once', async () => {
    const ctx = new Context();
    const gate = (() => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    })();
    let cleanupCalls = 0;
    let effect!: () => Promise<void>;
    const fiber = await ctx.plugin((pluginCtx: any) => {
      effect = pluginCtx.effect(() => async () => {
        cleanupCalls += 1;
        await gate.promise;
      });
    });
    const first = effect();
    const second = effect();
    expect(second).toBe(first);
    let settled = false;
    const observed = first.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    gate.release();
    await observed;
    expect(cleanupCalls).toBe(1);
    await fiber.dispose();
    expect(cleanupCalls).toBe(1);
  });

  it('ignores iterator return values after done for sync and async effects', async () => {
    const ctx = new Context();
    let cleanups = 0;
    let unexpected = 0;
    let asyncEffect!: PromiseLike<() => void>;
    const fiber = await ctx.plugin((pluginCtx: any) => {
      pluginCtx.effect(function* () {
        yield () => {
          cleanups += 1;
        };
        return (() => {
          unexpected += 1;
        }) as any;
      });
      pluginCtx.effect(function* () {
        return (() => {
          unexpected += 1;
        }) as any;
      });
      asyncEffect = pluginCtx.effect(async function* () {
        yield () => {
          cleanups += 1;
        };
        return 42 as any;
      });
    });
    await asyncEffect;
    await fiber.dispose();
    expect(cleanups).toBe(2);
    expect(unexpected).toBe(0);
  });
});
