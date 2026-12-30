import { describe, expect, it } from 'vitest';
import { Context, Service } from '../vendor/cordis/index.js';

describe('Cordis context attribution boundaries', () => {
  it('reads root service dependencies in the definition isolation scope', () => {
    const root = new Context() as any;
    root.provide('other', { which: 'root' });
    class RootFoo extends Service {
      constructor(ctx: any) {
        super(ctx, 'foo');
      }
      read() {
        return (this.ctx as any).other.which;
      }
    }
    new RootFoo(root);
    const iso = root.isolate('other');
    iso.provide('other', { which: 'isolated' });
    expect(iso.foo.read()).toBe('root');
  });

  it('keeps a clean service context when accessing an associated service', () => {
    const root = new Context() as any;
    class Foo extends Service {
      constructor(ctx: any) {
        super(ctx, 'foo');
      }
    }
    class Bar extends Service {
      constructor(ctx: any) {
        super(ctx, 'foo:bar');
      }
      trace() {
        return this.ctx.on;
      }
    }
    new Foo(root);
    new Bar(root);
    const bar = root.foo.bar;
    expect(bar.ctx).toBe(root);
    expect(typeof bar.trace()).toBe('function');
    expect(typeof bar.ctx.effect).toBe('function');
  });

  it('assigns own services using provider ownership instead of the consumer fiber', async () => {
    const root = new Context() as any;
    class Foo extends Service {
      constructor(ctx: any) {
        super(ctx, 'foo');
      }
      replace(next: unknown) {
        (this.ctx as any).foo = next;
      }
    }
    new Foo(root);
    const consumer = await root.plugin({
      inject: ['foo'],
      apply(ctx: any) {
        expect(() => ctx.foo.replace({ updated: true })).not.toThrow();
      },
    });
    expect(root.foo.updated).toBe(true);
    await consumer.dispose();
  });

  it('honors isolation created through a service method context', async () => {
    const root = new Context() as any;
    let observed: unknown;
    let writeSucceeded = false;
    class Outer extends Service {
      constructor(ctx: any) {
        super(ctx, 'outer');
      }
      probe(replacement: unknown, next: unknown) {
        const iso = this.ctx.isolate('dep') as any;
        iso.provide('dep', replacement);
        observed = iso.dep;
        iso.dep = next;
        writeSucceeded = iso.dep === next;
        return { observed, current: iso.dep };
      }
    }
    const original = { which: 'outer' };
    root.provide('dep', original);
    new Outer(root);
    const result = root.outer.probe({ which: 'replacement' }, { which: 'next' });
    expect(result).toEqual({
      observed: { which: 'replacement' },
      current: { which: 'next' },
    });
    expect(writeSucceeded).toBe(true);
    expect(root.dep).toBe(original);
  });

  it('preserves definition metadata for nested tracked services returned by methods', async () => {
    const root = new Context() as any;
    class Helper extends Service {
      constructor(ctx: any) {
        super(ctx, 'helper');
      }
    }
    class Inner extends Service {
      helper: unknown;
      constructor(ctx: any) {
        super(ctx, 'inner');
        this.helper = ctx.helper;
      }
    }
    class Outer extends Service {
      inner: Inner;
      constructor(ctx: any) {
        super(ctx, 'outer');
        this.inner = new Inner(ctx);
      }
      probe() {
        return (this.ctx as any).inner.helper[Service.resolveIntercept]();
      }
    }
    new Helper(root);
    let result: unknown;
    await root.plugin({
      name: 'providerA',
      inject: { helper: { tag: 'A' } },
      apply(ctx: any) {
        new Outer(ctx);
      },
    });
    await root.plugin({
      name: 'consumerB',
      inject: { outer: null, helper: { tag: 'B' } },
      apply(ctx: any) {
        result = ctx.outer.probe();
      },
    });
    expect(result).toEqual({ tag: 'A' });
  });

  it('traces services returned from accessors for the consuming context', async () => {
    const root = new Context() as any;
    class Db extends Service {
      constructor(ctx: any) {
        super(ctx, 'db');
      }
    }
    const db = new Db(root);
    root.accessor('dbAlias', { get: () => db });
    let seen: any;
    const consumer = await root.plugin({
      apply(ctx: any) {
        seen = ctx.dbAlias;
      },
    });
    expect(seen).not.toBe(db);
    expect(seen.ctx).toBe(consumer.ctx);
  });

  it('binds mixin methods with their full service prototype reachable', async () => {
    const root = new Context() as any;
    class Foo extends Service {
      constructor(ctx: any) {
        super(ctx, 'foo');
      }
    }
    new Foo(root);
    const off = root.mixin('events', { on: 'foo:on' });
    let called = false;
    const remove = root.foo.on('mix/event', () => {
      called = true;
    });
    root.emit('mix/event');
    expect(called).toBe(true);
    expect(remove()).toBe(true);
    await off();
  });

  it('reports service existence from the live scoped store', async () => {
    const root = new Context() as any;
    const off = root.provide('ephemeral', 1);
    expect('ephemeral' in root).toBe(true);
    await off();
    expect('ephemeral' in root).toBe(false);

    root.provide('isolatedOnly', 1);
    const iso = root.isolate('isolatedOnly');
    expect('isolatedOnly' in iso).toBe(false);
    expect(() => iso.isolatedOnly).toThrow();
    expect('isolatedOnly' in root).toBe(true);
  });

  it('keeps a non-root provider dependency in its definition scope for isolated consumers', async () => {
    const root = new Context() as any;
    root.provide('dep', { which: 'root' });
    class ProviderFoo extends Service {
      constructor(ctx: any) {
        super(ctx, 'foo');
      }
      read() {
        return {
          property: (this.ctx as any).dep.which,
          explicit: (this.ctx as any).get('dep').which,
        };
      }
    }
    await root.plugin({
      name: 'provider',
      inject: ['dep'],
      apply(ctx: any) {
        new ProviderFoo(ctx);
      },
    });
    const iso = root.isolate('dep');
    iso.provide('dep', { which: 'isolated' });
    let result: unknown;
    await iso.plugin({
      inject: ['foo'],
      apply(ctx: any) {
        result = ctx.foo.read();
      },
    });
    expect(result).toEqual({ property: 'root', explicit: 'root' });
  });

  it('keeps effect and reflect services on a scope derived from a service shadow', async () => {
    const root = new Context() as any;
    let derivedOn: unknown;
    let cleanupCount = 0;
    class Outer extends Service {
      constructor(ctx: any) {
        super(ctx, 'outer');
      }
      derive() {
        const derived = this.ctx.extend({ marker: true }) as any;
        derived.effect(() => () => {
          cleanupCount += 1;
        });
        derivedOn = typeof derived.on;
        return derived.marker;
      }
      getDep() {
        return this.ctx.get('available');
      }
    }
    root.provide('available', { ok: true });
    new Outer(root);
    let marker: unknown;
    const consumer = await root.plugin({
      inject: ['outer'],
      apply(ctx: any) {
        marker = ctx.outer.derive();
      },
    });
    expect(marker).toBe(true);
    expect(derivedOn).toBe('function');
    expect(root.outer.getDep()).toEqual({ ok: true });
    await consumer.dispose();
    expect(cleanupCount).toBe(1);
  });

  it('registers a Service constructed from a shadow context on the provider fiber', async () => {
    const root = new Context() as any;
    class Inner extends Service {
      constructor(ctx: any) {
        super(ctx, 'innerFromShadow');
      }
    }
    class Outer extends Service {
      constructor(ctx: any) {
        super(ctx, 'outerMaker');
      }
      make() {
        return new Inner(this.ctx);
      }
    }
    const provider = await root.plugin((ctx: any) => {
      new Outer(ctx);
    });
    const consumer = await root.plugin({
      inject: ['outerMaker'],
      apply(ctx: any) {
        ctx.outerMaker.make();
      },
    });
    await consumer.dispose();
    expect(root.get('innerFromShadow', false)).toBeInstanceOf(Inner);
    await provider.dispose();
    expect(root.get('innerFromShadow', false)).toBeUndefined();
  });

  it('rejects providing names that already exist as real context properties', () => {
    const root = new Context() as any;
    const storeBefore = Reflect.ownKeys(root.reflect.store);
    for (const name of ['logger', 'events', 'on', 'constructor', 'toString']) {
      expect(() => root.provide(name, { fake: true }), name).toThrow();
    }
    expect(typeof root.logger).toBe('function');
    expect(typeof root.logger.error).toBe('function');
    expect(Reflect.ownKeys(root.reflect.store)).toEqual(storeBefore);
  });
});
