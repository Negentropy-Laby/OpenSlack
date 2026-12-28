import { describe, expect, it } from 'vitest';
import { HostRuntime } from '../runtime.js';

describe('HostRuntime Cordis core', () => {
  it('provides services to injected trusted modules', async () => {
    const runtime = new HostRuntime({ services: { greeting: { value: 'hello' } } });
    const seen: string[] = [];
    const snapshot = await runtime.activate({
      id: 'test.greeter',
      version: '1.0.0',
      definition: {
        inject: ['greeting'],
        apply(ctx: any) {
          seen.push(ctx.greeting.value);
        },
      },
    });
    expect(seen).toEqual(['hello']);
    expect(snapshot.state).toBe('active');
    expect(runtime.snapshot().services).toEqual(['greeting']);
    await runtime.dispose();
  });

  it('keeps a module pending until its injected service becomes available', async () => {
    const runtime = new HostRuntime();
    let calls = 0;
    const module = {
      id: 'test.late',
      version: '1.0.0',
      definition: {
        inject: ['lateService'],
        apply() {
          calls += 1;
        },
      },
    };
    const snapshot = await runtime.activate(module);
    expect(snapshot.state).toBe('pending');
    expect(calls).toBe(0);
    runtime.provide('lateService', { ready: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    expect(runtime.snapshot().modules[0]?.state).toBe('active');
    await runtime.dispose();
  });

  it('runs effect disposers in reverse order and disposes idempotently', async () => {
    const runtime = new HostRuntime();
    const order: string[] = [];
    await runtime.activate({
      id: 'test.effects',
      version: '1.0.0',
      definition: (ctx: any) => {
        ctx.effect(() => () => order.push('first'));
        ctx.effect(() => () => order.push('second'));
      },
    });
    await runtime.dispose();
    await runtime.dispose();
    expect(order).toEqual(['second', 'first']);
    expect(runtime.snapshot()).toMatchObject({ disposed: true, services: [], modules: [] });
  });

  it('supports event serial and bail dispatch', async () => {
    const runtime = new HostRuntime();
    const calls: string[] = [];
    let context!: {
      on(name: string, listener: (...args: any[]) => any): () => boolean;
      serial(name: string, value: string): Promise<string | undefined>;
      bail(name: string, value: string): string | undefined;
    };
    await runtime.activate({
      id: 'test.events',
      version: '1.0.0',
      definition: (ctx: any) => {
        context = ctx;
        ctx.on('test/serial', async (value: string) => {
          calls.push(`first:${value}`);
          return undefined;
        });
        ctx.on('test/serial', async (value: string) => {
          calls.push(`second:${value}`);
          return value;
        });
      },
    });
    await context.serial('test/serial', 'x');
    expect(calls).toEqual(['first:x', 'second:x']);

    context.on('test/bail', (() => 'stop') as never);
    context.on('test/bail', (() => {
      calls.push('after-bail');
    }) as never);
    expect(context.bail('test/bail', 'x')).toBe('stop');
    expect(calls).not.toContain('after-bail');
    await runtime.dispose();
  });

  it('rejects invalid definitions and duplicate module ids', async () => {
    const runtime = new HostRuntime();
    await expect(
      runtime.activate({
        id: 'test.invalid',
        version: '1.0.0',
        definition: { nope: true } as never,
      }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_INVALID' });
    await expect(
      runtime.activate({
        id: 'not a module',
        version: '1.0.0',
        definition: () => {},
      }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_INVALID' });

    await runtime.activate({ id: 'test.one', version: '1.0.0', definition: () => {} });
    await expect(
      runtime.activate({ id: 'test.one', version: '1.0.0', definition: () => {} }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_MODULE_DUPLICATE' });
    await runtime.dispose();
    await expect(
      runtime.activate({ id: 'test.two', version: '1.0.0', definition: () => {} }),
    ).rejects.toMatchObject({ code: 'HOST_RUNTIME_DISPOSED' });
  });
});
