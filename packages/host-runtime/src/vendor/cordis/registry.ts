import { defineProperty } from '../cosmokit/index.js';
import type { Dict } from '../cosmokit/index.js';
import type { StandardSchemaV1 } from '../standard-schema.js';
import type { Context } from './context.js';
import { Fiber } from './fiber.js';
import {
  buildOuterStack,
  DisposableList,
  normalizeServiceName,
  symbols,
  withProps,
  type AnyFunction,
} from './utils.js';

/**
 * Service dependency declaration accepted by plugins and the `@Inject`
 * decorator.
 *
 * Array form requests services without intercept config. Object form maps each
 * service name to optional intercept config for the plugin context.
 */
export type Inject<M = Dict> = (keyof M)[] | { [K in keyof M]?: M[K] };

/** Context keys that correspond to services with typed intercept config. */
export type InjectKey = keyof {
  [K in keyof Context & string as Context[K] extends { [symbols.metadata]: any } ? K : never]: any;
};

/**
 * Decorator for declaring service dependencies on classes or class methods.
 *
 * On classes it contributes to the plugin's static `inject` map. On methods it
 * delays the method call until the declared services are available.
 */
/**
 * @param name — the required service name.
 * @param config — optional intercept metadata injected for that service.
 * @returns the class or method decorator.
 */
function InjectDecorator<K extends InjectKey>(
  name: K,
  config?: Context[K] extends { [symbols.metadata]: infer T } ? T : never,
) {
  return function (
    value: any,
    decorator: ClassDecoratorContext<any> | ClassMethodDecoratorContext<any>,
  ) {
    if (decorator.kind === 'class') {
      if (!Object.hasOwn(value, 'inject')) {
        defineProperty(value, 'inject', Object.create(Object.getPrototypeOf(value).inject ?? null));
        defineProperty(value.inject, symbols.checkProto, true);
      }
      value.inject[name] = config;
    } else if (decorator.kind === 'method') {
      const inject = ((value[symbols.decorator] ??= {}).inject ??= Object.create(null));
      inject[name] = config;
      decorator.addInitializer(function () {
        const property = this[symbols.tracker]?.property;
        (this[symbols.initHooks] ??= []).push(() => {
          (this.ctx as Context).inject(inject, (ctx) => {
            return value.call(property ? withProps(this, { [property]: ctx }) : this);
          });
        });
      });
    } else {
      throw new Error('@Inject() can only be used on class or class methods');
    }
  };
}

/**
 * Convert array/object/class-inherited inject metadata into a plain map.
 *
 * @param inject — the declaration to normalize; `null`/`undefined` add nothing.
 * @param result — the map to fill (service name → intercept config or `null`).
 * @returns `result`.
 */
function resolveInject(inject: Inject | null | undefined, result: Dict = Object.create(null)) {
  if (!inject) return result;
  if (Array.isArray(inject)) {
    for (const name of inject) {
      result[normalizeServiceName(name)] = null;
    }
  } else if (Reflect.has(inject, symbols.checkProto)) {
    Object.assign(result, resolveInject(Object.getPrototypeOf(inject)));
    for (const name of Object.keys(inject)) {
      result[normalizeServiceName(name)] = inject[name] ?? null;
    }
  } else {
    for (const name of Object.keys(inject)) {
      result[normalizeServiceName(name)] = inject[name] ?? null;
    }
  }
  return result;
}

/** Decorator plus utilities for normalizing plugin dependency declarations. */
export const Inject = Object.assign(InjectDecorator, { resolve: resolveInject });

/** Shared metadata understood by the plugin registry and related tooling. */
export interface PluginBase<T = any> {
  /** Display name used for fiber diagnostics and logger names. */
  name?: string;
  /** Standard-schema validator applied to config before the plugin starts. */
  Config?: StandardSchemaV1<any, T>;
  /** Services the plugin requires; it only loads while all are available. */
  inject?: Inject | null;
  /** Service name(s) the plugin provides (read by `Service` and by loaders). */
  provide?: string | string[];
  /** Service names whose intercept config the plugin declares it consumes. */
  intercept?: Dict<boolean>;
}

/** Schema/config transform shape. */
export interface PluginTransform<S, T> {
  /** Marks the transform object as a schema/config transform. */
  schema?: true;
  /** Convert user-facing config to runtime config. */
  Config: (config: S) => T;
}

/** Function plugin called with `(ctx, config)`. */
export interface PluginFunction<T = any> extends PluginBase<T> {
  (ctx: Context, config: T): any;
}

/** Class plugin constructed with `(ctx, config)`. */
export interface PluginConstructor<T = any> extends PluginBase<T> {
  new (ctx: Context, config: T): any;
}

/** Object plugin with an `apply(ctx, config)` method. */
export interface PluginObject<T = any> extends PluginBase<T> {
  apply(ctx: Context, config: T): any;
}

/** Mutable registry record shared by all fibers of one plugin callback. */
export interface PluginRuntime {
  /** Display name copied from the first registered plugin shape. */
  name?: string;
  /** Every live fiber of this plugin (one per `ctx.plugin()` call). */
  fibers: DisposableList<Fiber>;
  /** The executable entrypoint all fibers share (registry identity key). */
  callback: AnyFunction;
  /** Standard-schema validator recorded for the first definition (introspection only). */
  Config?: StandardSchemaV1;
}

/** Supported plugin entrypoint shapes. */
export type Plugin<T = any> = PluginFunction<T> | PluginConstructor<T> | PluginObject<T>;

type Spread<T> = undefined extends T ? [config?: T] : [config: T];

type GetPluginParameters<P> = P extends (ctx: Context, ...args: infer R) => any
  ? R
  : P extends new (ctx: Context, ...args: infer R) => any
    ? R
    : P extends { apply(ctx: Context, ...args: infer R): any }
      ? R
      : never;

type GetPluginConfig<P> = P extends PluginTransform<infer S, any> ? S : GetPluginParameters<P>[0];

declare module './context.js' {
  export interface Context {
    /**
     * Run a callback once the requested services are available.
     *
     * Shorthand for `ctx.plugin({ inject, apply: callback })`: the callback
     * is unloaded and re-run whenever a required service changes.
     *
     * @param deps — required services, as an array or a name → config map.
     * @param callback — plugin body called with `(ctx, config)`.
     * @returns the fiber; awaiting it settles once loading finished.
     */
    inject(deps: Inject, callback: PluginFunction<void>): Fiber & PromiseLike<Fiber>;
    /**
     * Load a plugin in the current context.
     *
     * @param plugin — a function, class, or `{ apply }` object plugin.
     * @param args — the plugin config, validated against its `Config` schema.
     * @returns the fiber; awaiting it settles once loading finished
     * (rejecting on config or startup errors).
     */
    plugin<P extends Plugin>(
      plugin: P,
      ...args: Spread<GetPluginConfig<P>>
    ): Fiber & PromiseLike<Fiber>;
  }
}

/**
 * Plugin registry installed as `ctx.registry` and mixed into every context.
 *
 * It normalizes plugin shapes, tracks plugin runtimes, starts fibers, and
 * exposes map-like inspection over active plugin callbacks.
 */
export class RegistryService {
  private _counter = 0;
  private _internal = new Map<AnyFunction, PluginRuntime>();

  constructor(public ctx: Context) {
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true,
    });
  }

  /** Allocate the next fiber uid (increments on every read). */
  get counter() {
    return ++this._counter;
  }

  /** Number of registered plugin runtimes. */
  get size() {
    return this._internal.size;
  }

  /**
   * Resolve a supported plugin shape to its executable callback.
   *
   * @param plugin — a function, class, or `{ apply }` object plugin.
   * @returns the callback identifying the plugin, or `undefined` if invalid.
   */
  resolve(plugin: Plugin): AnyFunction | undefined {
    try {
      if (typeof plugin === 'function') return plugin;
      if (plugin && typeof plugin === 'object') {
        const apply = Reflect.get(plugin, 'apply');
        if (typeof apply === 'function') return apply;
      }
    } catch {}
  }

  private _resolvePlugin(plugin: Plugin) {
    try {
      if (!plugin || (typeof plugin !== 'function' && typeof plugin !== 'object')) return;
      const callback = typeof plugin === 'function' ? plugin : Reflect.get(plugin, 'apply');
      if (typeof callback !== 'function') return;
      const name = Reflect.get(plugin, 'name');
      const Config = Reflect.get(plugin, 'Config');
      const inject = Reflect.get(plugin, 'inject');
      return { callback, name, Config, inject } as const;
    } catch {}
  }

  /**
   * Look up the runtime record for a plugin.
   *
   * @param plugin — any supported plugin shape.
   * @returns the runtime, or `undefined` when the plugin is not registered.
   */
  get(plugin: Plugin) {
    const key = this.resolve(plugin);
    return key && this._internal.get(key);
  }

  /**
   * Check whether a plugin has a registered runtime.
   *
   * @param plugin — any supported plugin shape.
   * @returns `true` when at least one fiber of the plugin exists.
   */
  has(plugin: Plugin) {
    const key = this.resolve(plugin);
    return !!key && this._internal.has(key);
  }

  /**
   * Dispose every running fiber for a plugin and remove its runtime record.
   *
   * @param plugin — any supported plugin shape.
   * @returns the removed runtime, or `undefined` when none was registered.
   */
  async delete(plugin: Plugin): Promise<PluginRuntime | undefined> {
    const key = this.resolve(plugin);
    const runtime = key && this._internal.get(key);
    if (!runtime) return;
    return this.deleteRuntime(runtime);
  }

  /** Remove one exact runtime identity without touching a newer registration of the same callback. */
  async deleteRuntime(runtime: PluginRuntime): Promise<PluginRuntime | undefined> {
    if (this._internal.get(runtime.callback) !== runtime) return;
    this._internal.delete(runtime.callback);
    const fibers = [...runtime.fibers];
    runtime.fibers.clear();
    const results = await Promise.allSettled(
      fibers.map((fiber) => Promise.resolve(fiber.dispose())),
    );
    for (const result of results) {
      if (result.status === 'rejected') this.ctx.logger.error(result.reason);
    }
    return runtime;
  }

  /** Iterate the registered plugin callbacks. */
  keys() {
    return this._internal.keys();
  }

  /** Iterate the registered plugin runtimes. */
  values() {
    return this._internal.values();
  }

  /** Iterate `[callback, runtime]` pairs. */
  entries() {
    return this._internal.entries();
  }

  /**
   * Visit every registered runtime.
   *
   * @param callback — receives each runtime and its identifying callback.
   */
  forEach(callback: (value: PluginRuntime, key: AnyFunction) => void) {
    return this._internal.forEach(callback);
  }

  /**
   * Start a callback once the requested dependencies are available.
   *
   * @param inject — required services, as an array or a name → config map.
   * @param callback — plugin body called with `(ctx, config)`.
   * @returns the fiber; awaiting it settles once loading finished.
   */
  inject(inject: Inject, callback: PluginFunction<void>) {
    return this.plugin({ inject, apply: callback, name: callback.name });
  }

  /**
   * Start a plugin in the current context and return its fiber.
   *
   * Creates (or reuses) the plugin's runtime record, then starts a new fiber
   * under the current context. Throws if `plugin` is not a supported shape or
   * if the current fiber is already disposed.
   *
   * @param plugin — a function, class, or `{ apply }` object plugin.
   * @param config — the plugin config, validated against its `Config` schema.
   * @param getOuterStack — captures the caller stack for effect diagnostics.
   * @returns the fiber; awaiting it settles once loading finished.
   */
  plugin(
    plugin: Plugin,
    config?: any,
    getOuterStack = buildOuterStack(),
    onConstruct?: (fiber: Fiber) => void,
    runDisposer?: (callback: () => unknown) => unknown,
  ) {
    // check if it's a valid plugin
    const resolved = this._resolvePlugin(plugin);
    if (!resolved)
      throw new Error(
        'invalid plugin, expect function or object with an "apply" method, received ' +
          typeof plugin,
      );
    this.ctx.fiber.assertActive();

    let runtime = this._internal.get(resolved.callback);
    let created = false;
    if (!runtime) {
      let name = resolved.name;
      if (name === 'apply') name = undefined;
      runtime = {
        name,
        callback: resolved.callback,
        fibers: new DisposableList(),
        Config: resolved.Config,
      };
      this._internal.set(resolved.callback, runtime);
      created = true;
    }

    try {
      const fiber = new Fiber(
        this.ctx,
        config,
        Inject.resolve(resolved.inject),
        runtime,
        getOuterStack,
        resolved.Config,
        resolved.name,
        onConstruct,
        runDisposer,
      );
      const wrapped = Object.create(fiber) as Fiber & PromiseLike<Fiber>;
      wrapped.then = (onFulfilled, onRejected) => {
        return fiber.await().then(onFulfilled, onRejected);
      };
      return wrapped;
    } catch (error) {
      if (created && this._internal.get(resolved.callback) === runtime) {
        this._internal.delete(resolved.callback);
      }
      throw error;
    }
  }
}
