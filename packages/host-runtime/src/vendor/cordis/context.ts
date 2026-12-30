import type { Dict } from '../cosmokit/index.js';
import { EventsService } from './events.js';
import { LoggerService } from './logger.js';
import { contextReflect, createContextProxy, ReflectService } from './reflect.js';
import { RegistryService, type InjectKey } from './registry.js';
import { normalizeServiceName, symbols } from './utils.js';
import { Fiber } from './fiber.js';

/**
 * Root and child dependency containers for Cordis plugins.
 *
 * A context is a proxy: normal property reads go through the service resolver,
 * while `extend()`, `isolate()`, and `intercept()` create scoped child
 * contexts without mutating their parent.
 */
class ContextImpl {
  /** The root context of the application; every child context shares it. */
  declare [symbols.root]: this;
  /** Isolation map: service name → scope label. Lookups for a name resolve within its label. */
  declare [symbols.isolate]: Dict<symbol>;
  /** Intercept map: service name → intercept metadata merged into that service's resolved metadata. */
  declare [symbols.intercept]: Dict;
  /** Base URL used to resolve relative plugin/module specifiers, if the runtime sets one. */
  declare baseUrl?: string | undefined;
  /** The event bus. Its methods are also mixed onto `ctx` (`ctx.on`, `ctx.emit`, ...). */
  declare events: EventsService;
  /** The logging service. Call `ctx.logger(name)` for a named logger. */
  declare logger: LoggerService;
  /** The reflection layer backing the context proxy (`ctx.get`, `ctx.provide`, ...). */
  declare reflect: ReflectService;
  /** The plugin registry. Its methods are mixed onto `ctx` (`ctx.plugin`, `ctx.inject`). */
  declare registry: RegistryService;
  /** The fiber owning this context. */
  declare fiber: Fiber;

  /** Symbol key of the root context: `ctx[Context.root]` is the application's root context, shared by every child context. */
  static readonly root: unique symbol = symbols.root;
  /** Symbol key under which a disposer exposes its {@link EffectMeta} diagnostics tree. */
  static readonly effect: unique symbol = symbols.effect;
  /** Symbol key for a context's listener filter, consulted on every event dispatch. */
  static readonly filter: unique symbol = symbols.filter;
  /** Symbol key of the isolation map: `ctx[Context.isolate]` maps each service name to its scope label. */
  static readonly isolate: unique symbol = symbols.isolate;
  /** Symbol key of the intercept map: `ctx[Context.intercept]` maps each service name to its intercept metadata. */
  static readonly intercept: unique symbol = symbols.intercept;

  /**
   * Returns true for Cordis context proxies and context prototypes.
   *
   * Works across realms and across multiple copies of cordis, because the
   * brand is keyed by a global symbol rather than by `instanceof`.
   *
   * @param value — the value to test.
   * @returns `true` if `value` is a Cordis context, narrowing its type.
   */
  static is(value: any): value is Context {
    return !!value?.[ContextImpl.is as any];
  }

  static {
    (ContextImpl.is as any)[Symbol.toPrimitive] = () => Symbol.for('cordis.is');
    (ContextImpl.prototype as any)[ContextImpl.is as any] = true;
  }

  /** Create the root context and install the built-in services. */
  constructor() {
    const target = this as unknown as Context;
    target[symbols.isolate] = Object.create(null);
    target[symbols.intercept] = Object.create(null);
    const state: { reflect?: ReflectService } = {};
    const self = createContextProxy(target, () => state.reflect);
    target[symbols.root] = self;
    target.baseUrl = undefined;
    target.fiber = new Fiber(self, {}, Object.create(null), null, () => []);
    state.reflect = new ReflectService(self);
    target.reflect = state.reflect;
    contextReflect.set(target, state.reflect);
    contextReflect.set(self, state.reflect);
    target.registry = new RegistryService(self);
    target.events = new EventsService(self);
    target.logger = new LoggerService(self);
    target.fiber._disposables.clear();
    return self as unknown as ContextImpl;
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `Context <${this.fiber.name}>`;
  }

  /**
   * Create a child context with extra metadata on top of the current scope.
   *
   * The child prototypally inherits every property of this context; own
   * properties of `meta` shadow the inherited ones. The parent is not mutated.
   *
   * @param meta — own properties (including symbol keys) to define on the child.
   * @returns a child context inheriting from this one.
   */
  extend(meta = {}): this {
    const metaShadow = Reflect.getOwnPropertyDescriptor(meta, symbols.shadow);
    const shadow = metaShadow
      ? metaShadow.value
      : Reflect.getOwnPropertyDescriptor(this, symbols.shadow)?.value;
    const reflect = contextReflect.get(this);
    const self: object = Object.create(this);
    for (const prop of Reflect.ownKeys(meta)) {
      Object.defineProperty(self, prop, Reflect.getOwnPropertyDescriptor(meta, prop)!);
    }
    if (shadow && !metaShadow) {
      Object.defineProperty(self, symbols.shadow, {
        value: shadow,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    if (shadow) {
      const explicitScope =
        (shadow as any)[symbols.shadowScope] === true || Object.hasOwn(meta, symbols.isolate);
      if (explicitScope && !Reflect.getOwnPropertyDescriptor(self, symbols.shadowScope)) {
        Object.defineProperty(self, symbols.shadowScope, {
          value: true,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      }
    }
    return createContextProxy(self, () => reflect) as this;
  }

  /**
   * Create a child context with an independent service scope for `name`.
   *
   * Below the returned context, reads and writes of the service `name`
   * resolve against the new label instead of the parent's, so a different
   * implementation can be provided without affecting the parent scope.
   * Passing the same `label` to two `isolate()` calls joins their scopes.
   * The returned context and plugins started below it never fall back to the
   * enclosing plugin's injected `name`, even when `label` equals the parent's
   * label; until a provider in the new scope supplies `name`, reading it throws.
   *
   * @param name — the service name to isolate.
   * @param label — scope label to join; defaults to a fresh unique symbol.
   * @returns a child context whose `name` service resolves in the new scope.
   */
  isolate(name: string, label?: symbol) {
    name = normalizeServiceName(name);
    const shadow = Object.create(this[symbols.isolate]);
    shadow[name] = label ?? Symbol(name);
    return this.extend({ [symbols.isolate]: shadow });
  }

  /**
   * Add service-specific intercept metadata for plugins started below this
   * context.
   *
   * Plugins loaded under the returned context see `config` merged into the
   * service's resolved intercept metadata (injected metadata first, then
   * ancestor intercepts; see `Service[symbols.resolveIntercept]`). The parent
   * context is not affected.
   *
   * @param name — the service name whose metadata to intercept.
   * @param config — the intercept metadata to merge for that service.
   * @returns a child context carrying the additional intercept entry.
   */
  intercept<K extends InjectKey>(
    name: K,
    config: Context[K] extends { [symbols.metadata]: infer T } ? T : never,
  ): this;
  intercept(name: string, config: any): this;
  intercept(name: string, config: any) {
    name = normalizeServiceName(name);
    const intercept = Object.create(this[symbols.intercept]);
    intercept[name] = config;
    return this.extend({ [symbols.intercept]: intercept });
  }
}

/**
 * Public Cordis context shape, augmented by core services and plugins.
 */
export interface Context {
  /** The root context of the application; every child context shares it. */
  [symbols.root]: this;
  /** Isolation map: service name → scope label. */
  [symbols.isolate]: Dict<symbol>;
  /** Intercept map: service name → intercept metadata. */
  [symbols.intercept]: Dict;
  /** Base URL used to resolve relative plugin/module specifiers. */
  baseUrl?: string | undefined;
  /** The event bus. */
  events: EventsService;
  /** The logging service. */
  logger: LoggerService;
  /** The reflection layer backing the context proxy. */
  reflect: ReflectService;
  /** The plugin registry. */
  registry: RegistryService;
  /** Create a child context carrying extra own properties. */
  extend(meta?: object): this;
  /** Create a child context with an independent service scope. */
  isolate(name: string, label?: symbol): this;
  /** Create a child context carrying service intercept metadata. */
  intercept<K extends InjectKey>(
    name: K,
    config: Context[K] extends { [symbols.metadata]: infer T } ? T : never,
  ): this;
  intercept(name: string, config: any): this;
}

/** Static surface of the root context constructor. */
export interface ContextConstructor {
  new (): Context;
  readonly prototype: Context;
  readonly root: typeof ContextImpl.root;
  readonly effect: typeof ContextImpl.effect;
  readonly filter: typeof ContextImpl.filter;
  readonly isolate: typeof ContextImpl.isolate;
  readonly intercept: typeof ContextImpl.intercept;
  is(value: any): value is Context;
}

/** Cordis context constructor. */
export const Context = ContextImpl as unknown as ContextConstructor;
