import { defineProperty, isNullable } from '../cosmokit/index.js';
import type { Dict } from '../cosmokit/index.js';
import type { Context } from './context.js';
import {
  getDefSite,
  getPropertyDescriptor,
  getTraceable,
  normalizeServiceName,
  symbols,
  type AnyCallable,
} from './utils.js';
import { FiberState, type Fiber } from './fiber.js';

declare module './context.js' {
  interface Context {
    /**
     * Read a service from the store without the inject requirement.
     *
     * @param name — the service name.
     * @param strict — when `true` (default), only return implementations
     * whose providing fiber is currently active.
     * @returns the service value, or `undefined` when not (yet) provided.
     */
    get<K extends string & keyof this>(name: K, strict?: boolean): undefined | this[K];
    /** Same as above for service names outside the typed `Context` surface. */
    get(name: string, strict?: boolean): any;
    /**
     * Overwrite a provided service's value.
     *
     * Only the fiber that provided the service may set it; setting an
     * unprovided name throws.
     *
     * @param name — the service name.
     * @param value — the new service value.
     */
    set<K extends string & keyof this>(name: K, value: undefined | this[K]): void;
    /** Same as above for service names outside the typed `Context` surface. */
    set(name: string, value: any): void;
    /**
     * Register a service implementation owned by the current fiber.
     *
     * The service becomes visible to dependents in the same isolation scope
     * once the fiber is active; it is unregistered (waking dependents) when
     * the returned disposer runs or the fiber unloads. Throws if the name is
     * already provided in this scope or declared as an accessor.
     *
     * @param name — the service name.
     * @param value — the service value.
     * @returns a disposer that unregisters the service.
     */
    provide<K extends string & keyof this>(name: K, value: undefined | this[K]): () => void;
    /** Same as above for service names outside the typed `Context` surface. */
    provide(name: string, value?: any): () => void;
    /**
     * Define a computed context property backed by get/set hooks.
     *
     * The accessor is removed when the current fiber unloads. Throws if the
     * name is already declared.
     *
     * @param name — the context property name.
     * @param options — the `get` hook and optional `set` hook.
     */
    accessor(name: string, options: Omit<AccessorProperty, 'type'>): void;
    /**
     * Expose selected members of a service directly on `ctx`.
     *
     * Each mixed-in key becomes an accessor that forwards to the service
     * (binding methods to it), so e.g. `ctx.on` forwards to `ctx.events.on`.
     * Mixins are removed when the current fiber unloads.
     *
     * @param name — the context property holding the source service.
     * @param mixins — keys to forward, or a source-key → ctx-key map.
     */
    mixin<K extends string & keyof this>(
      name: K,
      mixins: (keyof this & keyof this[K])[] | Dict<string>,
    ): void;
    /** Same as above with a source object instead of a context property name. */
    mixin<T extends object>(source: T, mixins: (keyof this & keyof T)[] | Dict<string>): void;
  }
}

// Construct the native error thrown by a failed access from its placeholder.
// This function must be called directly in a proxy trap,
// so that the second and third lines of the stack are this function and the trap.
function enhanceAccessError(placeholder: Error) {
  const error = new Error(placeholder.message);
  const lines = error.stack!.split('\n');
  lines.splice(0, 3, `Error: ${error.message}`);
  error.stack = lines.join('\n');
  return error;
}

// An access creates this placeholder before its outcome is known, since capturing a stack is costly.
function createAccessError(message: string): Error {
  const error = Object.create(Error.prototype);
  error.message = message;
  return error;
}

const RESERVED_WORDS = ['prototype', 'then'];

// - is a symbol
// - is a reserved word (prototype, then)
// - is a number string (0, 1, 2, ...)
// - starts with `_`
function isSpecialProperty(prop: string | symbol): prop is symbol {
  return (
    typeof prop === 'symbol' ||
    RESERVED_WORDS.includes(prop) ||
    parseInt(prop).toString() === prop ||
    prop.startsWith('_')
  );
}

/** Service property backed by a provided implementation. */
export interface ServiceProperty {
  /** Discriminator. */
  type: 'service';
}

/** Computed context property backed by custom get/set hooks. */
export interface AccessorProperty {
  /** Discriminator. */
  type: 'accessor';
  /** Compute the property value; throwing `error`, a stack-less placeholder, makes the access throw a native `Error` with its message and the caller stack. */
  get: (this: Context, receiver: any, error: Error) => any;
  /** Optional setter; return `false` to reject the write. Throwing `error`, the same placeholder as `get` receives, throws a native `Error` at the caller. */
  set?: (this: Context, value: any, receiver: any, error: Error) => boolean;
}

/** Context property definition known by the reflection service. */
export type Property = ServiceProperty | AccessorProperty;

/** Concrete service implementation record stored in the root reflect service. */
export interface Impl {
  /** Unique identity of this provision. */
  uid: number;
  /** The service name. */
  name: string;
  /** The providing context, including its service isolation. */
  ctx: Context;
  /** Fibers retaining this implementation until their teardown finishes. */
  dependents: Set<Fiber>;
  /** Wake a provision disposer after its final dependent unloads. */
  release?: () => void;
  /** The current service value. */
  value?: any;
  /** Optional availability predicate consulted before dependents may load. */
  check?: () => boolean;
  // Actual isolation symbol; may differ from the provider context after a blocked move.
  isolate: symbol;
}

/**
 * Resolve an access to service `name` from the def site `ctx` by walking up its fibers.
 *
 * - `{ impl }`: a fiber provides the impl itself in the same isolation.
 * - `{ fiber, impl }`: the impl comes from the committed view of `fiber`.
 * - `{ fiber }`: `fiber` declares the service but is inactive.
 * - `undefined`: no fiber declares the service, or the walk reaches a context that isolates `name` again.
 *
 * @param ctx — the def-site context of the access.
 * @param name — the service name being accessed.
 * @returns the fiber whose `inject` admits the access and the impl the access reaches, or `undefined`.
 */
export function locate(
  ctx: Context,
  name: string,
  scope: Context = ctx,
): { fiber?: Fiber; impl?: Impl } | undefined {
  name = normalizeServiceName(name);
  const defKey = ctx[symbols.isolate][name];
  const scopeKey = scope[symbols.isolate][name];
  const explicitScope = (scope as any)[symbols.shadowScope] === true;
  const key = explicitScope ? scopeKey : defKey;
  if (explicitScope && scopeKey !== defKey) {
    if (!(name in ctx.fiber.inject)) return;
    const impl = scope.reflect.store[scopeKey];
    return impl ? { impl } : undefined;
  }
  let table = ctx[symbols.isolate];
  let fiber = ctx.fiber;
  while (true) {
    let impl: Impl | undefined;
    for (const provision of fiber.provisions) {
      if (provision.name === name && provision.ctx[symbols.isolate][name] === key) impl = provision;
    }
    if (impl) return { impl };
    while (table !== fiber.ctx[symbols.isolate]) {
      if (!table || Object.hasOwn(table, name)) return;
      table = Object.getPrototypeOf(table);
    }
    impl = fiber.committed?.[name];
    if (impl || name in fiber.inject) return { fiber, impl };
    if (!fiber.runtime) return;
    fiber = fiber.parent.fiber;
  }
}

/** Raw reflection service associated with each context view. */
export const contextReflect = new WeakMap<object, ReflectService>();

/**
 * Reflection and service-resolution layer installed as `ctx.reflect`.
 *
 * This service powers the context proxy, service registration, accessors, and
 * the mixins that expose core service methods directly on `ctx`.
 */
export class ReflectService {
  /** Proxy traps implementing service resolution for every context object. */
  static handler: ProxyHandler<Context> = {
    get: (target, prop, ctx: Context) => {
      const reflect = contextReflect.get(ctx);
      if (!reflect) return Reflect.get(target, prop, ctx);
      return reflect.getProperty(target, prop, ctx, ctx);
    },

    set: (target, prop, value, ctx: Context) => {
      const reflect = contextReflect.get(ctx);
      if (!reflect) return Reflect.set(target, prop, value, ctx);
      return reflect.setProperty(target, prop, value, ctx, ctx);
    },
  };

  /** Service implementations, keyed by isolation label. */
  public store: Dict<Impl, symbol> = Object.create(null);
  /** Declared context properties (services and accessors), by name. */
  public props: Dict<Property> = Object.create(null);
  private _implCounter = 0;

  constructor(public ctx: Context) {
    contextReflect.set(ctx, this);
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true,
    });

    this.mixin('reflect', ['get', 'set', 'provide', 'accessor', 'mixin']);
    this.mixin('fiber', ['runtime', 'effect']);
    this.mixin('registry', ['inject', 'plugin']);
    this.mixin('events', ['on', 'once', 'parallel', 'emit', 'serial', 'bail', 'waterfall']);
  }

  getProperty(target: Context, prop: string | symbol, accessCtx: Context, receiver: unknown) {
    if (isSpecialProperty(prop)) {
      return Reflect.get(target, prop, receiver);
    }
    if (getPropertyDescriptor(target, prop)) {
      return getTraceable(accessCtx, Reflect.get(target, prop, receiver));
    }
    const name = normalizeServiceName(prop as string);
    const error = createAccessError(`cannot get property "${name}" without inject`);
    try {
      return this.resolveService(accessCtx, name, receiver, error);
    } catch (e: any) {
      throw e === error ? enhanceAccessError(e) : e;
    }
  }

  private resolveService(accessCtx: Context, name: string, receiver: unknown, error: Error) {
    const def = this.props[name];
    if (def?.type === 'accessor') {
      const value = def.get.call(accessCtx, receiver, error);
      return isNullable(value) ? value : getTraceable(accessCtx, value);
    }
    const defSite = getDefSite(accessCtx);
    if (!defSite.fiber.runtime) {
      const explicitScope = (accessCtx as any)[symbols.shadowScope] === true;
      const scope = explicitScope ? accessCtx : defSite;
      const key = scope[symbols.isolate][name];
      const impl = this.store[key];
      if (!impl) {
        if (this.props[name]?.type === 'service') throw error;
        return undefined;
      }
      return getTraceable(accessCtx, impl.value);
    }
    return accessCtx.events.waterfall('internal/get', accessCtx, name, error, () => {
      const result = locate(defSite, name, accessCtx);
      if (!result) throw error;
      if (result.impl) return getTraceable(accessCtx, result.impl.value);
      error.message = `cannot get required service "${name}" in inactive context`;
      throw error;
    });
  }

  getAssociated(accessCtx: Context, name: string, receiver: unknown) {
    const error = createAccessError(`cannot get property "${name}" without inject`);
    try {
      return this.resolveService(accessCtx, name, receiver, error);
    } catch (e: any) {
      throw e === error ? enhanceAccessError(e) : e;
    }
  }

  private setService(
    accessCtx: Context,
    name: string,
    value: unknown,
    receiver: unknown,
    error: Error,
  ) {
    return accessCtx.events.waterfall('internal/set', accessCtx, name, value, error, () => {
      return this.set(name, value, error, accessCtx);
    });
  }

  setProperty(
    target: Context,
    prop: string | symbol,
    value: unknown,
    accessCtx: Context,
    receiver: unknown,
  ) {
    if (isSpecialProperty(prop)) {
      return Reflect.set(target, prop, value, receiver);
    }
    const name = normalizeServiceName(prop as string);
    const error = createAccessError(`cannot set property "${name}" without provide`);
    const def = this.props[name];
    if (!def) {
      if (!accessCtx.fiber.runtime) return Reflect.set(target, prop, value, receiver);
      throw enhanceAccessError(error);
    }
    try {
      if (def.type === 'accessor') {
        if (!def.set) return false;
        return def.set.call(accessCtx, value, receiver, error);
      }
      return this.setService(accessCtx, name, value, receiver, error);
    } catch (e: any) {
      throw e === error ? enhanceAccessError(e) : e;
    }
  }

  setAssociated(accessCtx: Context, name: string, value: unknown, receiver: unknown) {
    const error = createAccessError(`cannot set property "${name}" without provide`);
    try {
      return this.setService(accessCtx, name, value, receiver, error);
    } catch (e: any) {
      throw e === error ? enhanceAccessError(e) : e;
    }
  }

  hasService(ctx: Context, prop: string | symbol): boolean {
    const name = normalizeServiceName(prop as string);
    const def = this.props[name];
    if (!def) return false;
    if (def.type === 'accessor') return true;
    const impl = this._lookupImpl(name, false, ctx);
    return !!impl && impl.ctx.fiber.state === FiberState.ACTIVE;
  }

  /**
   * Read a service from the store without the inject requirement.
   *
   * @param name — the service name.
   * @param strict — when `true`, only return implementations whose providing
   * fiber is currently active.
   * @returns the service value, or `undefined` when not (yet) provided.
   */
  get(name: string, strict = true, origin: Context = this.ctx) {
    return getTraceable(origin, this._lookupImpl(name, strict, origin)?.value);
  }

  private _lookupImpl(name: string, strict: boolean, origin: Context): Impl | undefined {
    name = normalizeServiceName(name);
    const defSite = getDefSite(origin);
    const explicitScope = (origin as any)[symbols.shadowScope] === true;
    const scope = explicitScope ? origin : defSite;
    const key = scope[symbols.isolate][name];
    const impl = key ? this.store[key] : undefined;
    if (!impl) return;
    if (strict && impl.ctx.fiber.state !== FiberState.ACTIVE) return;
    return impl;
  }

  _getImpl(name: string, strict = true, origin: Context = this.ctx) {
    return this._lookupImpl(name, strict, origin);
  }

  /**
   * Overwrite a provided service's value.
   *
   * @param name — the service name.
   * @param value — the new service value.
   * @param error — the context proxy's stack-less access-failure placeholder; unused.
   * @returns `true` on success.
   * @throws when `name` was never provided, or was provided by another fiber.
   */
  set(name: string, value: any, error?: Error, origin: Context = this.ctx) {
    name = normalizeServiceName(name);
    const defSite = getDefSite(origin);
    const explicitScope = (origin as any)[symbols.shadowScope] === true;
    const scope = explicitScope ? origin : defSite;
    const key = scope[symbols.isolate][name];
    const impl = this.store[key];
    if (!impl) {
      throw new Error(`cannot set property "${name}" without provide`);
    }
    if (impl.ctx.fiber !== (explicitScope ? origin.fiber : defSite.fiber)) {
      throw new Error(`cannot set property "${name}" in multiple fibers`);
    }
    impl.value = value;
    return true;
  }

  /**
   * Register a service implementation owned by the current fiber.
   *
   * See the `ctx.provide()` overload above for the full contract.
   *
   * @param name — the service name.
   * @param value — the service value.
   * @param check — optional availability predicate for dependents.
   * @returns a disposer that unregisters the service.
   */
  provide(name: string, value?: any, check?: () => boolean) {
    name = normalizeServiceName(name);
    const owner = (this.ctx as any)[symbols.shadowScope] === true ? this.ctx : getDefSite(this.ctx);
    if (getPropertyDescriptor(owner, name)) {
      throw new Error(`property "${name}" already exists on the context`);
    }
    return owner.fiber.effect(
      () => {
        const previousProp = this.props[name];
        if (previousProp && previousProp.type !== 'service') {
          throw new Error(`property "${name}" is already declared as ${previousProp.type}`);
        }
        this.props[name] = { type: 'service' };

        const root = owner[symbols.root];
        const previousIsolate = root[symbols.isolate][name];
        root[symbols.isolate][name] ??= Symbol(name);
        const key = owner[symbols.isolate][name];
        const impl: Impl = {
          uid: ++this._implCounter,
          name,
          value,
          ctx: owner,
          check,
          isolate: key,
          dependents: new Set(),
        };
        const previousImpl = this.store[key];
        if (previousImpl) {
          throw new Error(
            `service "${name}" has been registered at <${this.store[key].ctx.fiber.name}>`,
          );
        }
        this.store[key] = impl;
        owner.fiber.provisions.add(impl);
        const dispose = async () => {
          if (this.store[impl.isolate] === impl) delete this.store[impl.isolate];
          owner.isolate(name, impl.isolate).reflect.notify([name]);
          // Retired bindings cannot gain new dependents. Wait only for their
          // cleanup, even if a fiber has left the registry or starts a new load.
          // Yield even without direct dependents so child cleanup can still
          // access the inherited service before its provision is removed.
          await new Promise<void>((resolve) => {
            impl.release = resolve;
            if (!impl.dependents.size) resolve();
          });
          impl.release = undefined;
          // ensure self access before dependencies cleanup
          owner.fiber.provisions.delete(impl);
          const stillProvided = Reflect.ownKeys(this.store).some(
            (key) => this.store[key as symbol]?.name === name,
          );
          if (!stillProvided && this.props[name]?.type === 'service') {
            delete this.props[name];
          }
        };
        try {
          if (owner.fiber.state === FiberState.ACTIVE) {
            this.notify([name]);
          }
        } catch (error) {
          if (this.store[key] === impl) delete this.store[key];
          owner.fiber.provisions.delete(impl);
          if (previousImpl) this.store[key] = previousImpl;
          if (previousIsolate === undefined) delete root[symbols.isolate][name];
          else root[symbols.isolate][name] = previousIsolate;
          if (previousProp === undefined) delete this.props[name];
          else this.props[name] = previousProp;
          throw error;
        }
        return dispose;
      },
      `ctx.provide(${JSON.stringify(name)})`,
    );
  }

  /**
   * Re-evaluate every fiber that requires one of the given services.
   *
   * @param names — the service names that changed.
   * @param filter — restricts notification to matching isolation scopes.
   */
  notify(
    names: string[],
    filter = (ctx: Context, name: string) =>
      ctx[symbols.isolate][name] === this.ctx[symbols.isolate][name],
  ) {
    names = names.map(normalizeServiceName);
    for (const runtime of this.ctx.registry.values()) {
      for (const fiber of runtime.fibers) {
        let hasUpdate = false;
        for (const name of names) {
          if (!(name in fiber.inject)) continue;
          if (!filter(fiber.ctx, name)) continue;
          hasUpdate = true;
          fiber._checkImpl(name);
        }
        if (!hasUpdate) continue;
        try {
          fiber._refresh();
        } catch (error) {
          fiber.ctx.logger.error(error);
        }
      }
    }
    for (const name of names) {
      const self: Context = Object.create(this.ctx);
      (self as any)[symbols.filter] = (target: Context) => filter(target, name);
      try {
        this.ctx.events.emit(self, 'internal/service', name, this._getImpl(name, false)?.value);
      } catch (error) {
        this.ctx.logger.error(error);
      }
    }
  }

  /**
   * Define a computed context property backed by get/set hooks.
   *
   * @param name — the context property name.
   * @param options — the `get` hook and optional `set` hook.
   * @returns a disposer that removes the accessor.
   */
  accessor(name: string, options: Omit<AccessorProperty, 'type'>) {
    name = normalizeServiceName(name);
    return this.ctx.fiber.effect(
      () => {
        if (name in this.props) {
          throw new Error(`property "${name}" is already declared as ${this.props[name].type}`);
        }
        this.props[name] = { type: 'accessor', ...options };
        return () => delete this.props[name];
      },
      `ctx.accessor(${JSON.stringify(name)})`,
    );
  }

  /**
   * Expose selected members of a service directly on `ctx`.
   *
   * See the `ctx.mixin()` overload above for the full contract.
   *
   * @param source — a context property name or a source object.
   * @param mixins — keys to forward, or a source-key → ctx-key map.
   * @returns a disposer that removes all created accessors.
   */
  mixin(source: any, mixins: string[] | Dict<string>) {
    const accessor = this.accessor.bind(this);
    return this.ctx.fiber.effect(
      function* () {
        const entries = Array.isArray(mixins)
          ? mixins.map((key) => [key, key])
          : Object.entries(mixins);
        const getTarget = (ctx: Context, _error: Error) => {
          // TODO enhance error message
          if (typeof source === 'string' || typeof source === 'symbol') {
            return (ctx as any)[source];
          }
          return source;
        };
        for (const [key, value] of entries) {
          yield accessor(value, {
            get(receiver, error) {
              const service = getTarget(this, error);
              if (isNullable(service)) return service;
              const value = Reflect.get(service, key, service);
              if (typeof value !== 'function') return value;
              return value.bind(service);
            },
            set(value, receiver, error) {
              const service = getTarget(this, error);
              return Reflect.set(service, key, value, service);
            },
          });
        }
      },
      `ctx.mixin(${typeof source === 'symbol' ? source.toString() : typeof source === 'string' ? JSON.stringify(source) : '[object]'})`,
    );
  }

  /**
   * Attach this context's tracing wrapper to a value.
   *
   * @param value — the value to wrap.
   * @returns the traceable wrapper (or the value itself when not applicable).
   */
  trace<T>(value: T) {
    return getTraceable(this.ctx, value);
  }

  /**
   * Wrap a callback so calls trace `this` and arguments to this context.
   *
   * @param callback — the function to wrap.
   * @returns a proxy delegating to `callback` with traced values.
   */
  bind<T extends AnyCallable>(callback: T) {
    return new Proxy(callback, {
      apply: (target, thisArg, args) => {
        return Reflect.apply(
          target,
          this.trace(thisArg),
          args.map((arg) => this.trace(arg)),
        );
      },
      construct: (target, args, newTarget) => {
        return Reflect.construct(
          target,
          args.map((arg) => this.trace(arg)),
          newTarget,
        );
      },
    });
  }
}

/**
 * Wrap one concrete context target with scope-aware property traps.
 *
 * Each child view owns a proxy so the `has` trap can inspect the same
 * isolation and shadow state as reads and writes.
 */
export function createContextProxy<T extends object>(
  target: T,
  getReflect: () => ReflectService | undefined,
): T {
  const holder: { proxy?: T } = {};
  const proxy = new Proxy(target, {
    get: (t, prop, receiver) => ReflectService.handler.get!(t as any, prop, receiver as any),
    set: (t, prop, value, receiver) =>
      ReflectService.handler.set!(t as any, prop, value, receiver as any),
    has: (t, prop) => {
      if (isSpecialProperty(prop)) return Reflect.has(t, prop);
      if (getPropertyDescriptor(t, prop)) return true;
      const reflect = getReflect();
      return reflect ? reflect.hasService(holder.proxy as unknown as Context, prop) : false;
    },
  });
  holder.proxy = proxy;
  const reflect = getReflect();
  Object.defineProperty(target, symbols.scope, {
    value: proxy,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  if (reflect) {
    contextReflect.set(target, reflect);
    contextReflect.set(proxy, reflect);
  }
  return proxy;
}
