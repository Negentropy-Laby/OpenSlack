import { defineProperty, isNullable } from '../cosmokit/index.js';
import type { Awaitable, Dict } from '../cosmokit/index.js';
import type { Context } from './context.js';
import type { PluginRuntime } from './registry.js';
import {
  buildOuterStack,
  composeError,
  DisposableList,
  getTraceable,
  isConstructor,
  isObject,
  symbols,
  type AnyCallable,
} from './utils.js';
import type { Impl } from './reflect.js';
import type { StandardSchemaIssue, StandardSchemaV1 } from '../standard-schema.js';

declare module './context.js' {
  export interface Context extends Pick<Fiber, 'effect'> {
    /** The fiber (plugin runtime instance) that owns this context. */
    fiber: Fiber;
  }
}

const kValidationError = Symbol.for('ValidationError');

/** Error raised when plugin configuration fails standard-schema validation. */
export class ValidationError extends TypeError {
  name = 'ValidationError';

  /**
   * Build the aggregated message from schema issues.
   *
   * @param issues — the standard-schema issues, one message line each.
   */
  constructor(public issues: readonly StandardSchemaIssue[]) {
    super(
      `invalid config:\n` +
        issues
          .map((issue) => {
            if (!issue || typeof issue !== 'object') return `  - ${String(issue)}`;
            const message =
              typeof issue.message === 'string' ? issue.message : 'malformed schema issue';
            const path = ValidationError.normalizePath(issue.path);
            return path.length
              ? `  - ${message} (at ${ValidationError.formatPath(path)})`
              : `  - ${message}`;
          })
          .join('\n'),
    );
  }

  /**
   * Test whether a value is a config `ValidationError`, including one from another copy of Cordis.
   *
   * @param error — the value to test.
   * @returns `true` if `error` carries the global validation-error brand.
   */
  static is(error: unknown): error is ValidationError {
    return !!(error as any)?.[kValidationError];
  }

  /**
   * Convert an issue path to plain property keys.
   *
   * @param path — the standard-schema issue path; segments may be `{ key }` objects.
   * @returns the property keys, or an empty array when the issue has no path.
   */
  static normalizePath(path: StandardSchemaIssue['path'] = []) {
    if (!Array.isArray(path)) return [];
    return path.map((segment) => {
      if (!segment || typeof segment !== 'object') return segment;
      try {
        const descriptor = Object.getOwnPropertyDescriptor(segment, 'key');
        return descriptor && 'value' in descriptor ? descriptor.value : segment;
      } catch {
        return segment;
      }
    });
  }

  /**
   * Format an issue path as a dotted string.
   *
   * @param path — the standard-schema issue path.
   * @returns the keys joined with `.`.
   */
  static formatPath(path: StandardSchemaIssue['path']) {
    return ValidationError.normalizePath(path).map(String).join('.');
  }
}

Object.defineProperty(ValidationError.prototype, kValidationError, {
  value: true,
});

/**
 * Validate and normalize config for a plugin runtime before it starts.
 *
 * @param runtime — the plugin runtime whose `Config` schema to apply.
 * @param config — the raw user config.
 * @returns the validated config, or `config` unchanged if the runtime has no schema.
 * @throws {ValidationError} when validation reports issues.
 */
export function resolveConfig(
  schema: StandardSchemaV1 | undefined,
  config: any,
  onAsyncRejected?: (reason: unknown) => void,
) {
  if (!schema) return config;
  // TODO: async validation
  const result = schema['~standard'].validate(config);
  if (isObject(result) && 'then' in result) {
    Promise.resolve(result).then(undefined, (reason) => onAsyncRejected?.(reason));
    throw new TypeError('Async config validation is not supported');
  }
  if (!result || typeof result !== 'object') {
    throw new TypeError('malformed schema result');
  }
  if (Array.isArray(result.issues)) {
    throw new ValidationError(result.issues);
  }
  if (result.issues !== undefined) {
    throw new TypeError('malformed schema issues');
  }
  return result.value;
}

interface AsyncDisposable<T extends Awaitable<void> = Awaitable<void>> extends PromiseLike<
  () => T
> {
  (): T;
}

/**
 * Function returned by an effect to release resources during disposal.
 *
 * Disposers run in reverse registration order when the owning fiber unloads;
 * they may be async, in which case unloading awaits them.
 */
export type Disposable<T = any> = () => T;

/**
 * Effect body result accepted by `ctx.effect()` and plugin startup.
 *
 * Either a single disposer, a promise of one, or a (possibly async) iterable
 * yielding several — generator effects register each yielded disposer as it
 * is produced.
 */
export type Effect<T = any> = SyncEffect<T> | AsyncEffect<T>;

type SyncEffect<T = any> = Disposable<T> | Iterable<Disposable<T>, void, void>;

type AsyncEffect<T = any> = Promise<Disposable<T>> | AsyncIterable<Disposable<T>, void, void>;

/** Tree node used to expose nested effect labels for diagnostics. */
export interface EffectMeta {
  /** Human-readable effect label, e.g. `ctx.on("event")` or `ctx.provide("name")`. */
  label: string;
  /** Metadata of nested effects registered while this effect ran. */
  children: EffectMeta[];
}

interface EffectRunner<T> {
  epoch: T;
  execute: () => any;
  collect: (dispose: Disposable) => void;
  getOuterStack: () => string[];
  cancel?: () => void;
  setupKind?: 'sync' | 'promise' | 'iterator';
}

// Public effect disposers remain single-shot, but structural owners and outer
// effects must still be able to join a cleanup that another caller started.
const effectInertia = new WeakMap<Disposable, () => void | Promise<void>>();

function runDisposable(dispose: Disposable) {
  const result = dispose();
  return effectInertia.get(dispose)?.() ?? result;
}

/** Notify plugin teardown without allowing one observer to break ownership cleanup. */
function emitPluginDisposed(context: Context, fiber: Fiber) {
  const args: any[] = ['internal/plugin', fiber];
  let callbacks: AnyCallable[];
  try {
    callbacks = context.events.dispatch('emit', args);
  } catch (error) {
    context.logger.error(error);
    return;
  }
  for (const callback of callbacks) {
    try {
      const returned = callback(...args);
      void Promise.resolve(returned).catch((error) => context.logger.error(error));
    } catch (error) {
      context.logger.error(error);
    }
  }
}

/**
 * Lifecycle state for one plugin fiber.
 *
 * `PENDING` — waiting for required services; `LOADING` — the plugin callback
 * is running; `ACTIVE` — loaded and providing; `FAILED` — the callback or its
 * config threw; `UNLOADING` — disposers are running; `DISPOSED` — the fiber
 * was removed and cannot restart.
 */
export const enum FiberState {
  PENDING,
  LOADING,
  ACTIVE,
  FAILED,
  DISPOSED,
  UNLOADING,
}

/** Cordis error code definitions. */
export const CordisErrorCode = {
  INACTIVE_EFFECT: 'cannot create effect on inactive context',
} as const;

/** Stable Cordis error code. */
export type CordisErrorCode = keyof typeof CordisErrorCode;

/** Framework error with a stable machine-readable code. */
export class CordisError extends Error {
  /**
   * @param code — the stable error code; also the default message.
   * @param message — optional human-readable override.
   */
  constructor(
    public code: CordisErrorCode,
    message?: string,
  ) {
    super(message ?? CordisErrorCode[code]);
  }
}

const INACTIVE = '__INACTIVE__';

function fiberDisplayName(start: Fiber): string {
  let fiber = start;
  do {
    if (fiber.pluginName && fiber.pluginName !== 'apply') return fiber.pluginName;
    if (fiber.runtime?.name) return fiber.runtime.name;
    fiber = fiber.parent.fiber;
  } while (fiber !== fiber.parent.fiber);
  return 'root';
}

/**
 * Runtime instance of one plugin application.
 *
 * A fiber tracks dependency state, raw and effective config, lifecycle effects, and
 * cleanup for the plugin context returned by `ctx.plugin()`.
 */
export class Fiber {
  /** Unique id within the registry; 0 for the root fiber, `null` once disposed. */
  public uid: number | null;
  /** The context this fiber's plugin runs in (extends the parent context). */
  public readonly ctx: Context;
  /** Raw plugin input retained for the next activation. */
  public config: any;
  /** Current lifecycle state; transitions emit `internal/status`. */
  public state = FiberState.PENDING;
  /** Dispose this fiber: unload the plugin, then settle once cleanup finished. */
  public readonly dispose: () => Promise<void>;
  /** Required implementations retained through dependent teardown. */
  public committed: Readonly<Dict<Impl>> | undefined;
  /** Service implementations owned by this fiber, including isolated provisions. */
  public readonly provisions: Set<Impl> = new Set();
  /** The in-flight load/unload transition, if one is currently running. */
  public inertia: Promise<void> | undefined;

  public readonly _hooks: Dict<DisposableList<AnyCallable>> = Object.create(null);
  public readonly _disposables = new DisposableList<Disposable>();

  // Same as `this.ctx`, but with a more specific type.
  protected context: Context;

  private _error: any;
  private _revision = 0;
  private _configRevision = 0;
  private _effectiveConfig: unknown;
  private _runner: EffectRunner<string>;
  private _store: Dict<Impl> = Object.create(null);
  private _release: (() => void) | undefined;
  private _cancelLoad: (() => void) | undefined;
  private _loading = false;
  private _loadSettled: Promise<void> | undefined;
  private _wakeUnload: (() => void) | undefined;

  /**
   * Create a fiber. Plugin authors normally obtain fibers from `ctx.plugin()`
   * rather than constructing them directly.
   *
   * @param parent — the context the plugin was loaded from.
   * @param config — raw config, validated against the runtime's schema.
   * @param inject — resolved dependency map (service name → intercept config).
   * @param runtime — the shared plugin runtime, or `null` for the root fiber.
   * @param getOuterStack — captures the caller stack for effect diagnostics.
   */
  constructor(
    public parent: Context,
    config: any,
    public inject: Dict<any>,
    public runtime: PluginRuntime | null,
    getOuterStack: () => string[],
    public readonly configSchema?: StandardSchemaV1,
    public readonly pluginName?: string,
    onConstruct?: (fiber: Fiber) => void,
    private readonly _runDisposer?: (callback: () => unknown) => unknown,
  ) {
    this.config = config;
    const collect = (dispose: Disposable) => {
      this._disposables.push(dispose);
    };

    if (runtime) {
      this.uid = parent.registry.counter;
      this.ctx = this.context = parent.extend({ fiber: this });

      this._runner = {
        epoch: INACTIVE,
        getOuterStack,
        execute: function (this: Fiber) {
          const config = this.resolveConfig(this.config);
          this._effectiveConfig = config;
          if (isConstructor(runtime.callback)) {
            const instance = new runtime.callback(this.ctx, config);
            for (const hook of instance?.[symbols.initHooks] ?? []) {
              hook();
            }
            return instance?.[symbols.init]?.();
          } else {
            return runtime.callback(this.ctx, config);
          }
        },
        collect,
      };

      this.dispose = parent.fiber.effect(() => {
        const remove = runtime.fibers.push(this);
        return async () => {
          this.uid = null;
          emitPluginDisposed(this.context, this);
          remove();
          if (!runtime.fibers.length) {
            await this.ctx.registry.deleteRuntime(runtime);
          }
          this._setEpoch(INACTIVE);
          // A PENDING fiber can already own effects registered by an
          // internal/plugin observer. Its epoch is still INACTIVE, so
          // _setEpoch() has no transition to drive; explicitly unload that
          // pre-activation work before reporting disposal complete.
          if (!this.inertia) {
            this._updateState(() => {
              this.inertia = this._unload();
              return FiberState.UNLOADING;
            });
          }
          // `inertia` never rejects: `_reload` and `_unload` both log their
          // own work errors. A rejection here would mean the logger itself
          // failed, so let it propagate.
          while (this.inertia) {
            await this.inertia;
          }
          // `_setEpoch()` above returns early for a fiber that was not ACTIVE,
          // so the cached state is not refreshed. Re-derive it now that
          // `uid` is null; the empty callback falls through to `_getState()`.
          this._updateState(() => {});
        };
      }, 'ctx.plugin()');

      try {
        onConstruct?.(this);
        // Publish only after the parent owns a fully assigned disposer. A
        // synchronous observer may dispose either this fiber or its parent.
        this.context.emit('internal/plugin', this);
      } catch (error) {
        // Publication failed synchronously. The disposer removes the child
        // from both the parent and runtime before control escapes.
        void Promise.resolve(this.dispose()).catch((reason) => {
          try {
            this.ctx.logger.error(reason);
          } catch {}
        });
        throw error;
      }

      // Keep the initial notification's historical PENDING view. The loader
      // may also extend `inject` in that notification, so resolve dependencies
      // only after publication. A reentrant parent unload makes the child
      // disposer responsible for draining any PENDING effects instead.
      if (this.uid !== null && parent.fiber.state !== FiberState.UNLOADING) {
        try {
          for (const name of Object.keys(this.inject)) {
            this._checkImpl(name);
          }
          this._refresh();
        } catch (error) {
          void Promise.resolve(this.dispose()).catch((reason) => {
            try {
              this.ctx.logger.error(reason);
            } catch {}
          });
          throw error;
        }
      }
    } else {
      this.uid = 0;
      this.ctx = this.context = parent;
      this.state = FiberState.ACTIVE;
      this.committed = Object.create(null);
      this._runner = {
        epoch: '0',
        getOuterStack,
        execute: () => {},
        collect,
      };
      this.dispose = () => this.restart();
    }
  }

  /** The plugin's display name, inherited from the nearest named ancestor, else `'root'`. */
  get name() {
    return fiberDisplayName(this);
  }

  /** Last startup failure retained for bounded host diagnostics. */
  get failureReason(): unknown {
    return this._error;
  }

  private _withDisposerContext<T>(callback: () => T): T {
    return this._runDisposer ? (this._runDisposer(callback) as T) : callback();
  }

  /**
   * Throw if the fiber has already been disposed.
   *
   * @returns nothing when the fiber is still active.
   * @throws {CordisError} `INACTIVE_EFFECT` when the fiber's uid has been cleared.
   */
  assertActive() {
    if (this.uid !== null) return;
    throw new CordisError('INACTIVE_EFFECT');
  }

  private _execute<T>(runner: EffectRunner<T>) {
    const oldEpoch = runner.epoch;
    return composeError((info) => {
      const safeCollect = (dispose: void | Disposable) => {
        if (typeof dispose === 'function') {
          runner.collect(dispose);
        } else if (!isNullable(dispose)) {
          throw new TypeError('Invalid effect');
        }
      };
      const effect: Effect = runner.execute.call(this);
      const lateCleanup = (value: unknown) => {
        if (typeof value === 'function') {
          void Promise.resolve()
            .then(() => this._withDisposerContext(() => runDisposable(value as Disposable)))
            .catch((error) => this.ctx.logger.error(error));
        } else if (!isNullable(value)) {
          this.ctx.logger.error(new TypeError('Invalid effect'));
        }
      };
      if (typeof effect === 'function') {
        runner.setupKind = 'sync';
        return runner.collect(effect);
      } else if (isNullable(effect)) {
        runner.setupKind = 'sync';
        // return
      } else if (!isObject(effect)) {
        throw new TypeError('Invalid effect');
      } else if ('then' in effect) {
        runner.setupKind = 'promise';
        return effect.then((value: unknown) => {
          if (runner.epoch !== oldEpoch) {
            lateCleanup(value);
            return;
          }
          safeCollect(value as void | Disposable);
        });
      } else if (Symbol.iterator in effect) {
        runner.setupKind = 'iterator';
        info.error = new Error();
        const iter = effect[Symbol.iterator]();
        let completed = false;
        try {
          while (true) {
            if (runner.epoch !== oldEpoch) return;
            const result = iter.next();
            if (result.done) {
              completed = true;
              return;
            }
            safeCollect(result.value);
          }
        } finally {
          if (!completed) {
            try {
              const closing = iter.return?.();
              if (isObject(closing) && 'then' in closing) {
                Promise.resolve(closing).catch((error) => this.ctx.logger.error(error));
              }
            } catch (error) {
              this.ctx.logger.error(error);
            }
          }
        }
      } else if (Symbol.asyncIterator in effect) {
        runner.setupKind = 'iterator';
        const iter = effect[Symbol.asyncIterator]();
        let closing = false;
        let completed = false;
        const close = () => {
          if (closing) return;
          closing = true;
          try {
            const returned = iter.return?.();
            if (isObject(returned) && 'then' in returned) {
              Promise.resolve(returned).catch((error) => this.ctx.logger.error(error));
            }
          } catch (error) {
            this.ctx.logger.error(error);
          }
        };
        runner.cancel = close;
        return (async () => {
          // force async stack trace
          await Promise.resolve();
          info.error = new Error();
          try {
            while (true) {
              if (runner.epoch !== oldEpoch) return;
              const result = await iter.next();
              if (result.done) {
                completed = true;
                closing = true;
                return;
              }
              if (runner.epoch !== oldEpoch) {
                if (typeof result.value === 'function') {
                  try {
                    await this._withDisposerContext(() =>
                      runDisposable(result.value as Disposable),
                    );
                  } catch (error) {
                    this.ctx.logger.error(error);
                  }
                } else if (!isNullable(result.value)) {
                  this.ctx.logger.error(new TypeError('Invalid effect'));
                }
                return;
              }
              safeCollect(result.value);
            }
          } finally {
            if (!completed) close();
            if (runner.cancel === close) runner.cancel = undefined;
          }
        })();
      } else {
        throw new TypeError('Invalid effect');
      }
    }, runner.getOuterStack);
  }

  /**
   * Register a cleanup-aware effect on this fiber.
   *
   * `execute` runs immediately; the disposers it produces are collected and
   * run (in reverse order) either when the returned disposer is called or
   * when the fiber unloads, whichever comes first. Calling the disposer twice
   * is a no-op. Throws `CordisError('INACTIVE_EFFECT')` if the fiber is
   * already disposed, and `TypeError` if `execute` returns an invalid shape.
   *
   * @param execute — the effect body; see {@link Effect} for accepted shapes.
   * @param label — effect label shown in `getEffects()` diagnostics.
   * @returns a disposer that tears the effect down and settles once done.
   */
  effect(execute: () => SyncEffect, label?: string): Disposable<Promise<void>>;
  /** Same as above for async effects; the disposer is also awaitable. */
  effect(execute: () => Effect, label?: string): AsyncDisposable<Promise<void>>;
  effect(execute: () => Effect, label = 'anonymous'): any {
    this.assertActive();
    if (this.state === FiberState.UNLOADING) {
      throw new CordisError('INACTIVE_EFFECT');
    }

    const disposables: Disposable[] = [];
    let disposing = false;
    let disposalTask: Promise<void> | undefined;
    const dispose = () => {
      if (disposing) return disposalTask!;
      disposing = true;
      disposalTask = (async () => {
        const failures: unknown[] = [];
        for (const disposable of disposables.splice(0).reverse()) {
          try {
            await this._withDisposerContext(() => runDisposable(disposable));
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'Effect disposal failed');
      })();
      return disposalTask;
    };

    const meta: EffectMeta = { label, children: [] };
    const runner: EffectRunner<boolean> = {
      execute,
      epoch: true,
      collect: (dispose) => {
        if (!runner.epoch) {
          void Promise.resolve()
            .then(() => this._withDisposerContext(() => runDisposable(dispose)))
            .catch((error) => this.ctx.logger.error(error));
          return;
        }
        disposables.push(dispose);
        this._disposables.delete(dispose);
        if ((dispose as any)[symbols.effect]) {
          meta.children.push((dispose as any)[symbols.effect]);
        }
      },
      getOuterStack: buildOuterStack(),
    };

    let task: void | Promise<void>;
    let executing = true;
    let resolveSetup: (() => void) | undefined;
    let rejectSetup: ((reason: unknown) => void) | undefined;
    let setupBarrier: Promise<void> | undefined;
    let inFlight: void | Promise<void>;
    let removeWrapper = () => false;
    let requested = false;

    const waitForSetup = () => {
      setupBarrier ??= new Promise<void>((resolve, reject) => {
        resolveSetup = resolve;
        rejectSetup = reject;
      });
      return setupBarrier;
    };

    const beforeDispose = () => {
      runner.epoch = false;
      runner.cancel?.();
      return dispose();
    };

    const disposeAfter = (setup: PromiseLike<void>) => {
      return Promise.resolve(setup).then(
        () => beforeDispose(),
        async (reason) => {
          await beforeDispose();
          throw reason;
        },
      );
    };

    const finalizeDisposal = (callback: () => void | Promise<void>) => {
      let resolve!: () => void;
      let reject!: (reason?: unknown) => void;
      const pending = new Promise<void>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      // Internal re-entrant callers can observe failures; keep the wrapper's
      // own pending promise marked handled even if the caller throws.
      void pending.catch(() => {});
      inFlight = pending;
      const clear = () => {
        removeWrapper();
        if (inFlight === pending) inFlight = undefined;
      };
      let result: void | Promise<void>;
      try {
        result = callback();
      } catch (error) {
        clear();
        reject(error);
        throw error;
      }
      if (isObject(result) && 'then' in result) {
        Promise.resolve(result).then(
          () => {
            clear();
            resolve();
          },
          (error: unknown) => {
            clear();
            reject(error);
          },
        );
        return pending;
      }
      clear();
      resolve();
      return result;
    };

    const wrapper = defineProperty(
      () => {
        // A synchronous setup failure can race an owner unload that already
        // captured this wrapper but has not invoked it yet. The failed effect is
        // never returned publicly, so let that internal caller await rollback.
        if (requested || !runner.epoch) return inFlight;
        requested = true;
        return finalizeDisposal(() => {
          if (executing) return disposeAfter(waitForSetup());
          if (runner.setupKind === 'promise' && task) {
            return Promise.resolve(task).then(
              () => beforeDispose(),
              () => beforeDispose(),
            );
          }
          return beforeDispose();
        });
      },
      symbols.effect,
      meta,
    ) as AsyncDisposable;
    effectInertia.set(wrapper, () => inFlight);

    // Make the effect visible to a reentrant owner unload before execute()
    // runs any plugin code. Async teardown stays owner-visible until it
    // settles, allowing an outer effect to join cleanup another caller began.
    removeWrapper = this._disposables.push(wrapper);
    try {
      task = this._execute(runner);
    } catch (reason) {
      executing = false;
      runner.epoch = false;
      if (requested) {
        rejectSetup?.(reason);
        throw reason;
      }
      requested = true;
      let cleanup: void | Promise<void>;
      try {
        cleanup = finalizeDisposal(dispose);
      } finally {
        rejectSetup?.(reason);
      }
      if (isObject(cleanup) && 'then' in cleanup) {
        cleanup.catch((error) => this.ctx.logger.error(error));
      }
      throw reason;
    }
    executing = false;
    if (setupBarrier) {
      if (runner.setupKind === 'promise' && task) {
        Promise.resolve(task).then(
          () => resolveSetup?.(),
          (reason) => rejectSetup?.(reason),
        );
      } else {
        runner.epoch = false;
        runner.cancel?.();
        resolveSetup?.();
      }
    }

    if (task) {
      Promise.resolve(task).then(undefined, (reason) => {
        try {
          this.ctx.logger.error(reason);
        } catch {
          // Logging is best-effort and cannot change effect failure state.
        }
        if (requested) return;
        requested = true;
        runner.epoch = false;
        runner.cancel?.();
        let cleanup: void | Promise<void>;
        try {
          cleanup = finalizeDisposal(dispose);
        } catch (error) {
          try {
            this.ctx.logger.error(error);
          } catch {}
          return;
        }
        if (isObject(cleanup) && 'then' in cleanup) {
          Promise.resolve(cleanup).catch((error) => {
            try {
              this.ctx.logger.error(error);
            } catch {}
          });
        }
      });
    }

    const disposeAsync = () => {
      if (requested || !runner.epoch) return inFlight;
      requested = true;
      runner.epoch = false;
      return finalizeDisposal(dispose);
    };
    wrapper.then = async (onFulfilled, onRejected) => {
      return Promise.resolve(task)
        .then(() => disposeAsync)
        .then(onFulfilled, onRejected);
    };
    return wrapper;
  }

  /**
   * Return metadata for currently registered effects.
   *
   * @returns one {@link EffectMeta} tree per labeled live effect.
   */
  getEffects() {
    return [...this._disposables]
      .map<EffectMeta>((dispose) => (dispose as any)[symbols.effect])
      .filter(Boolean);
  }

  private _getState() {
    if (this.uid === null) return FiberState.DISPOSED;
    if (this._error !== undefined) return FiberState.FAILED;
    if (this._runner.epoch !== INACTIVE) return FiberState.ACTIVE;
    return FiberState.PENDING;
  }

  private _updateState(callback: () => void | FiberState) {
    const oldState = this.state;
    this.state = callback() ?? this._getState();
    if (oldState === this.state) return;
    // FIXME internal/fiber-info
    try {
      this.context.emit('internal/status', this, oldState);
    } catch (error) {
      this.ctx.logger.error(error);
    }

    // only notify changes between ACTIVE and NON-ACTIVE states
    if (oldState !== FiberState.ACTIVE && this.state !== FiberState.ACTIVE) return;
    for (const key of Reflect.ownKeys(this.ctx.reflect.store)) {
      const impl = this.ctx.reflect.store[key as symbol];
      if (impl.ctx.fiber !== this) continue;
      try {
        this.ctx.isolate(impl.name, impl.isolate).reflect.notify([impl.name]);
      } catch (error) {
        this.ctx.logger.error(error);
      }
    }
  }

  _checkImpl(name: string) {
    const impl = this.ctx.reflect._getImpl(name, true);
    if (!impl) return delete this._store[name];
    try {
      if (impl.check && !impl.check.call(getTraceable(this.ctx, impl.value))) {
        return delete this._store[name];
      }
    } catch (error) {
      impl.ctx.logger.error(error);
      return delete this._store[name];
    }
    this._store[name] = impl;
  }

  _refresh() {
    let epoch = `${this._revision}`;
    for (const name of Object.keys(this.inject)) {
      const impl = this._store[name];
      if (!impl) {
        epoch = INACTIVE;
        break;
      }
      epoch += ':' + impl.uid;
    }
    this._setEpoch(epoch);
  }

  private _setEpoch(epoch: string) {
    const oldEpoch = this._runner.epoch;
    if (epoch === oldEpoch) {
      if (this.uid === null) this._wakeUnload?.();
      return;
    }
    this._runner.epoch = epoch;
    if (this._error !== undefined) {
      if (epoch === INACTIVE) return;
      // A dependency change starts a genuinely new load attempt.
      this._error = undefined;
    }
    if (this.inertia) {
      if (this._loading) this._cancelLoad?.();
      else if (this.uid === null) this._wakeUnload?.();
      return;
    }
    this._updateState(() => {
      if (epoch !== INACTIVE && oldEpoch === INACTIVE) {
        this._loading = true;
        this.inertia = this._reload();
        return FiberState.LOADING;
      } else {
        this.inertia = this._unload();
        return FiberState.UNLOADING;
      }
    });
  }

  /** Raw input retained for the next activation, without evaluating expressions or validating it. */
  get rawConfig(): unknown {
    return this.ctx.fiber.config;
  }

  /** Retain raw input without changing the running config or triggering an update. */
  set rawConfig(config: unknown) {
    this.ctx.fiber.config = config;
    this.ctx.fiber._configRevision++;
  }

  /**
   * The object passed to plugin activation or the latest successful update that retained the instance.
   * Candidate resolution does not publish it; volatile updates retain its references.
   * Undefined before activation and readable after unload; callers requiring a live instance check `state`.
   */
  get effectiveConfig(): unknown {
    return this.ctx.fiber._effectiveConfig;
  }

  /**
   * Evaluate and validate a candidate using this fiber's `internal/config` hooks and runtime schema.
   * Does not publish the result, replace raw input, or commit running volatile references.
   * Required injections must be available when a hook uses them.
   * @param config Raw candidate input.
   * @returns The candidate's resolved config, retaining the schema's result identity.
   * @throws {ValidationError} when the runtime schema rejects the candidate; hook errors propagate.
   */
  resolveConfig(config: unknown): unknown {
    const fiber = this.ctx.fiber;
    return fiber.context.waterfall('internal/config', fiber, () => config);
  }

  private async _reload() {
    this.committed = { ...this._store };
    for (const impl of Object.values(this.committed)) {
      if (impl.ctx.fiber === this) continue;
      impl.dependents.add(this);
    }
    const oldEpoch = this._runner.epoch;
    this._loadSettled = undefined;
    let cancelled = false;
    let resolveCancel!: () => void;
    const cancelSignal = new Promise<void>((resolve) => {
      resolveCancel = resolve;
    });
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      try {
        this._runner.cancel?.();
      } catch (error) {
        try {
          this.ctx.logger.error(error);
        } catch {}
      }
      resolveCancel();
    };
    this._cancelLoad = cancel;
    try {
      await Promise.resolve();
      if (!cancelled && this._runner.epoch === oldEpoch) {
        const task = this._execute(this._runner);
        const observed = Promise.resolve(task).then(
          () => ({ kind: 'done' as const }),
          (reason: unknown) => {
            if (cancelled || this._runner.epoch !== oldEpoch) {
              try {
                this.ctx.logger.error(reason);
              } catch {}
              return { kind: 'late-error' as const };
            }
            return { kind: 'error' as const, reason };
          },
        );
        this._loadSettled = observed.then(
          () => undefined,
          () => undefined,
        );
        const outcome = await Promise.race([observed, cancelSignal.then(() => null)]);
        if (outcome?.kind === 'error' && !cancelled && this._runner.epoch === oldEpoch) {
          throw outcome.reason;
        }
      }
    } catch (reason) {
      try {
        this.ctx.logger.error(reason);
      } catch {}
      // A superseded load still needs cleanup, but cannot fail the new target.
      if (this._runner.epoch === oldEpoch) {
        this._error = reason;
        this._runner.epoch = INACTIVE;
      }
    } finally {
      if (this._cancelLoad === cancel) this._cancelLoad = undefined;
      this._loading = false;
      if (this._runner.epoch === oldEpoch) this._loadSettled = undefined;
    }
    this._updateState(() => {
      if (this._runner.epoch === oldEpoch) {
        this.inertia = undefined;
      } else {
        this._loading = false;
        this.inertia = this._unload();
        return FiberState.UNLOADING;
      }
    });
  }

  private async _unload() {
    // Always leave the caller's state transition before unloading. Even an
    // empty sequential loop previously completed synchronously here and then
    // re-entered _updateState while the outer transition was still running.
    await Promise.resolve();
    // Dependents are notified when this fiber leaves ACTIVE, but may still
    // access its services during their own teardown, so the effects of this
    // fiber are only disposed after every dependent has unloaded.
    while ([...this.provisions].some((impl) => impl.dependents.size)) {
      await new Promise<void>((resolve) => (this._release = resolve));
    }
    this._release = undefined;
    for (const dispose of this._disposables.clear()) {
      try {
        await composeError(async (info) => {
          await Promise.resolve();
          info.error = new Error();
          await this._withDisposerContext(() => runDisposable(dispose));
        }, this._runner.getOuterStack);
      } catch (reason) {
        this.ctx.logger.error(reason);
      }
    }
    // release the providers waiting for this fiber to unload
    for (const impl of Object.values(this.committed ?? {})) {
      if (!impl.dependents.delete(this) || impl.dependents.size) continue;
      impl.release?.();
      impl.ctx.fiber._release?.();
    }
    this.committed = undefined;
    if (this.uid !== null && this._loadSettled) {
      await Promise.race([
        this._loadSettled,
        new Promise<void>((resolve) => {
          this._wakeUnload = resolve;
        }),
      ]);
      this._wakeUnload = undefined;
    }
    this._loadSettled = undefined;
    this._updateState(() => {
      if (this._runner.epoch === INACTIVE) {
        this._loading = false;
        this.inertia = undefined;
      } else {
        this._loading = true;
        this.inertia = this._reload();
        return FiberState.LOADING;
      }
    });
  }

  /**
   * Wait for current lifecycle work and rethrow startup errors.
   *
   * @returns this fiber, once it has settled into a stable state.
   * @throws the config-validation or plugin-startup error, if any.
   */
  async await() {
    while (this.inertia) {
      await this.inertia;
    }
    if (this._error !== undefined) throw this._error;
    return this;
  }

  /**
   * Dispose and immediately reload this plugin with its current config.
   *
   * @returns a promise resolving once the reload settled.
   * @throws {CordisError} `INACTIVE_EFFECT` when the fiber is already disposed.
   */
  async restart() {
    const fiber = this.ctx.fiber;
    fiber.assertActive();
    fiber._revision++;
    fiber._refresh();
    await fiber.await();
  }

  /**
   * Resolve a candidate, retain its raw config and apply it through the update waterfall.
   * @param config Raw config; pending fibers defer resolution until activation.
   * @param noSave Suppress the persistence notification when true.
   * @returns The awaited update/restart result, or undefined when a synchronous listener handles it.
   * @throws {ValidationError} when an active fiber's candidate is invalid.
   */
  update(config: any, noSave = false): Awaitable<void> {
    const fiber = this.ctx.fiber;
    fiber.assertActive();
    const loaded = fiber._runner.epoch !== INACTIVE;
    const resolved = loaded ? fiber.resolveConfig(config) : undefined;
    if (!noSave) fiber.context.emit('internal/commit', fiber, config);
    fiber.config = config;
    fiber._error = undefined;
    const configRevision = ++fiber._configRevision;
    const epoch = fiber._runner.epoch;
    const committed = fiber.committed;
    let restarted = false;
    const restart = () => {
      restarted = true;
      return fiber.restart();
    };
    const publish = () => {
      if (
        !restarted &&
        fiber.uid !== null &&
        fiber._configRevision === configRevision &&
        fiber._runner.epoch === epoch &&
        fiber.committed === committed
      ) {
        fiber._effectiveConfig = resolved;
      }
    };
    const result = loaded
      ? fiber.context.waterfall(fiber, 'internal/update', resolved, restart)
      : restart();
    // a listener may veto the restart, in which case there is nothing to await
    if (result === undefined) {
      publish();
      return;
    }
    const task = Promise.resolve(result).then(publish);
    // the failure is already reported by the fiber, so mark it handled here:
    // a caller that drops the result cannot turn it into an unhandled
    // rejection, while `await update()` still observes it
    task.catch(() => {});
    return task;
  }
}
