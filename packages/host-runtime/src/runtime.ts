import { Context, type Fiber, type Plugin as CordisPlugin } from './vendor/cordis/index.js';

const MODULE_ID_PATTERN = /^[a-z][a-zA-Z0-9]*(?:[.:-][a-zA-Z0-9]+)*$/;
const MODULE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SERVICE_NAME_PATTERN = /^[a-z][a-zA-Z0-9]*$/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,95}$/;

export type HostRuntimeMode = 'off' | 'cordis';
export type RuntimeModuleState =
  | 'pending'
  | 'loading'
  | 'active'
  | 'failed'
  | 'unloading'
  | 'disposed';

export interface TrustedRuntimeModule {
  readonly id: string;
  readonly version: string;
  readonly definition: CordisPlugin;
  readonly config?: unknown;
  readonly replaceable?: boolean;
}

export interface RuntimeModuleSnapshot {
  readonly id: string;
  readonly version: string;
  readonly generation: number;
  readonly state: RuntimeModuleState;
  readonly replaceable: boolean;
  readonly lastErrorCode?: string;
}

export interface HostRuntimeSnapshot {
  readonly mode: 'cordis';
  readonly disposed: boolean;
  readonly services: readonly string[];
  readonly modules: readonly RuntimeModuleSnapshot[];
}

export interface RuntimeReplaceResult {
  readonly outcome: 'replaced' | 'rolled_back' | 'failed';
  readonly module: RuntimeModuleSnapshot;
  readonly errorCode?: string;
}

/** Restricted host facade. Module code receives its own Cordis child context from Cordis. */
export interface HostRuntimeContext {
  provide(name: string, value: unknown): () => boolean;
}

export class HostRuntimeError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'HostRuntimeError';
    this.code = code;
  }
}

interface RuntimeModuleSpec {
  readonly id: string;
  readonly version: string;
  readonly definition: CordisPlugin;
  readonly config?: unknown;
  readonly replaceable: boolean;
}

interface RuntimeModuleRecord {
  input: RuntimeModuleSpec;
  fiber?: Fiber;
  generation: number;
  state: RuntimeModuleState;
  lastErrorCode?: string;
}

interface ServiceEntry {
  readonly name: string;
  readonly dispose: () => unknown;
  disposed: boolean;
}

function isPluginDefinition(value: unknown): value is CordisPlugin {
  if (typeof value === 'function') return true;
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { apply?: unknown }).apply === 'function'
  );
}

function snapshotValue(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const prior = seen.get(value);
  if (prior !== undefined) return prior;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const entry of value) copy.push(snapshotValue(entry, seen));
    return Object.freeze(copy);
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) return value;
  const copy: Record<string, unknown> = Object.create(prototype);
  seen.set(value, copy);
  for (const key of Object.keys(value)) {
    Object.defineProperty(copy, key, {
      value: snapshotValue((value as Record<string, unknown>)[key], seen),
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(copy);
}

function snapshotModule(input: TrustedRuntimeModule): RuntimeModuleSpec {
  if (typeof input !== 'object' || input === null) {
    throw new HostRuntimeError('HOST_RUNTIME_MODULE_INVALID');
  }
  // Capture every caller-controlled field exactly once.
  const id: unknown = input.id;
  const version: unknown = input.version;
  const definition: unknown = input.definition;
  const config: unknown = input.config;
  const replaceable: unknown = input.replaceable;
  if (
    typeof id !== 'string' ||
    !MODULE_ID_PATTERN.test(id) ||
    id.length > 96 ||
    typeof version !== 'string' ||
    !MODULE_VERSION_PATTERN.test(version) ||
    !isPluginDefinition(definition) ||
    (replaceable !== undefined && typeof replaceable !== 'boolean')
  ) {
    throw new HostRuntimeError('HOST_RUNTIME_MODULE_INVALID');
  }
  let copiedDefinition: CordisPlugin;
  if (typeof definition === 'function') copiedDefinition = definition;
  else {
    const source = definition as unknown as Record<PropertyKey, unknown>;
    const copy = Object.create(Object.getPrototypeOf(definition) as object | null) as Record<
      PropertyKey,
      unknown
    >;
    for (const key of Reflect.ownKeys(source)) {
      Object.defineProperty(copy, key, {
        value: source[key],
        enumerable: true,
        configurable: false,
        writable: false,
      });
    }
    copiedDefinition = Object.freeze(copy) as unknown as CordisPlugin;
  }
  return Object.freeze({
    id,
    version,
    definition: copiedDefinition,
    ...(config === undefined ? {} : { config: snapshotValue(config) }),
    replaceable: replaceable === true,
  });
}

function fiberStateName(state: number): RuntimeModuleState {
  switch (state) {
    case 0:
      return 'pending';
    case 1:
      return 'loading';
    case 2:
      return 'active';
    case 3:
      return 'failed';
    case 4:
      return 'disposed';
    case 5:
      return 'unloading';
    default:
      return 'failed';
  }
}

function errorCodeOf(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && SAFE_ERROR_CODE_PATTERN.test(code)) return code;
  }
  return fallback;
}

function reservedServiceNames(context: Context): ReadonlySet<string> {
  const reserved = new Set<string>([
    'then',
    'catch',
    'finally',
    'prototype',
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'toJSON',
    'inspect',
  ]);
  let current: object | null = context;
  while (current !== null) {
    for (const key of Reflect.ownKeys(current)) if (typeof key === 'string') reserved.add(key);
    current = Object.getPrototypeOf(current) as object | null;
  }
  for (const prototype of [Object.prototype, Function.prototype]) {
    for (const key of Reflect.ownKeys(prototype)) if (typeof key === 'string') reserved.add(key);
  }
  return reserved;
}

export class HostRuntime {
  readonly #context: Context;
  #records = new Map<string, RuntimeModuleRecord>();
  #services: ServiceEntry[] = [];
  readonly #reservedServiceNames: ReadonlySet<string>;
  #disposed = false;
  #disposePromise: Promise<void> | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  readonly #pending = new Set<string>();
  readonly #facade: HostRuntimeContext;

  constructor(options: { readonly services?: Readonly<Record<string, unknown>> } = {}) {
    this.#context = new Context();
    this.#reservedServiceNames = reservedServiceNames(this.#context);
    this.#facade = Object.freeze({
      provide: (name: string, value: unknown) => this.provide(name, value),
    });
    for (const [name, value] of Object.entries(options.services ?? {})) this.provide(name, value);
  }

  get context(): HostRuntimeContext {
    this.#assertNotDisposed();
    return this.#facade;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  #assertNotDisposed(): void {
    if (this.#disposed) throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.catch(() => undefined).then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  provide(name: string, value: unknown): () => boolean {
    this.#assertNotDisposed();
    if (
      typeof name !== 'string' ||
      !SERVICE_NAME_PATTERN.test(name) ||
      name.length > 96 ||
      this.#reservedServiceNames.has(name) ||
      this.#services.some((entry) => entry.name === name)
    ) {
      throw new HostRuntimeError('HOST_RUNTIME_SERVICE_INVALID');
    }
    let rawDispose: unknown;
    try {
      rawDispose = this.#context.provide(name, value);
    } catch {
      throw new HostRuntimeError(
        'HOST_RUNTIME_SERVICE_INVALID',
        'Host service registration failed.',
      );
    }
    if (typeof rawDispose !== 'function') {
      throw new HostRuntimeError('HOST_RUNTIME_SERVICE_INVALID');
    }
    const entry: ServiceEntry = {
      name,
      dispose: rawDispose as () => unknown,
      disposed: false,
    };
    this.#services.push(entry);
    return () => {
      if (entry.disposed) return false;
      entry.disposed = true;
      this.#services = this.#services.filter((candidate) => candidate !== entry);
      try {
        return Boolean((entry.dispose as () => unknown)());
      } catch {
        return false;
      }
    };
  }

  #toSnapshot(record: RuntimeModuleRecord): RuntimeModuleSnapshot {
    const state = record.fiber ? fiberStateName(Number(record.fiber.state)) : record.state;
    return Object.freeze({
      id: record.input.id,
      version: record.input.version,
      generation: record.generation,
      state,
      replaceable: record.input.replaceable,
      ...(record.lastErrorCode ? { lastErrorCode: record.lastErrorCode } : {}),
    });
  }

  async #disposeFiber(fiber: Pick<Fiber, 'dispose'> | undefined): Promise<void> {
    if (!fiber) return;
    try {
      await fiber.dispose();
    } catch (error) {
      this.#context.logger.error(error);
    }
  }

  async #mount(spec: RuntimeModuleSpec): Promise<Fiber> {
    let pending: Fiber | PromiseLike<Fiber>;
    try {
      pending = this.#context.plugin(spec.definition, spec.config) as Fiber | PromiseLike<Fiber>;
      const fiber = await pending;
      const state = fiberStateName(Number(fiber.state));
      if (state === 'failed' || state === 'disposed') {
        await this.#disposeFiber(fiber);
        throw new HostRuntimeError('HOST_RUNTIME_MODULE_ACTIVATION_FAILED');
      }
      return fiber;
    } catch (error) {
      await this.#disposeFiber(pending! as unknown as Pick<Fiber, 'dispose'>);
      throw error;
    }
  }

  async activate(input: TrustedRuntimeModule): Promise<RuntimeModuleSnapshot> {
    this.#assertNotDisposed();
    const spec = snapshotModule(input);
    this.#assertNotDisposed();
    if (this.#records.has(spec.id) || this.#pending.has(spec.id)) {
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_DUPLICATE');
    }
    this.#pending.add(spec.id);
    try {
      return await this.#enqueue(async () => {
        this.#assertNotDisposed();
        let fiber: Fiber;
        try {
          fiber = await this.#mount(spec);
        } catch (error) {
          if (error instanceof HostRuntimeError && error.code === 'HOST_RUNTIME_DISPOSED')
            throw error;
          throw new HostRuntimeError(
            errorCodeOf(error, 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED'),
            'Trusted runtime module activation failed.',
          );
        }
        if (this.#disposed) {
          await this.#disposeFiber(fiber);
          throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
        }
        const record: RuntimeModuleRecord = {
          input: spec,
          fiber,
          generation: 1,
          state: fiberStateName(Number(fiber.state)),
        };
        this.#records.set(spec.id, record);
        return this.#toSnapshot(record);
      });
    } finally {
      this.#pending.delete(spec.id);
    }
  }

  async replace(id: string, next: TrustedRuntimeModule): Promise<RuntimeReplaceResult> {
    this.#assertNotDisposed();
    const spec = snapshotModule(next);
    if (spec.id !== id) throw new HostRuntimeError('HOST_RUNTIME_MODULE_ID_MISMATCH');
    const previous = this.#records.get(id);
    if (!previous) throw new HostRuntimeError('HOST_RUNTIME_MODULE_NOT_FOUND');
    if (!previous.input.replaceable)
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_NOT_REPLACEABLE');
    if (this.#pending.has(id)) throw new HostRuntimeError('HOST_RUNTIME_MODULE_DUPLICATE');
    this.#pending.add(id);
    try {
      return await this.#enqueue(async () => {
        this.#assertNotDisposed();
        if (this.#records.get(id) !== previous) {
          throw new HostRuntimeError('HOST_RUNTIME_MODULE_NOT_FOUND');
        }
        previous.state = 'unloading';
        await this.#disposeFiber(previous.fiber);
        this.#records.delete(id);
        this.#assertNotDisposed();

        let nextFiber: Fiber;
        try {
          nextFiber = await this.#mount(spec);
        } catch (error) {
          const nextErrorCode = errorCodeOf(error, 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED');
          this.#assertNotDisposed();
          let rollbackFiber: Fiber;
          try {
            rollbackFiber = await this.#mount(previous.input);
          } catch (rollbackError) {
            this.#assertNotDisposed();
            const rollbackCode = errorCodeOf(rollbackError, 'HOST_RUNTIME_ROLLBACK_FAILED');
            const failedRecord: RuntimeModuleRecord = {
              input: previous.input,
              generation: previous.generation,
              state: 'failed',
              lastErrorCode: rollbackCode,
            };
            this.#records.set(id, failedRecord);
            return Object.freeze({
              outcome: 'failed' as const,
              module: this.#toSnapshot(failedRecord),
              errorCode: rollbackCode,
            });
          }
          if (this.#disposed) {
            await this.#disposeFiber(rollbackFiber);
            throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
          }
          const restored: RuntimeModuleRecord = {
            input: previous.input,
            fiber: rollbackFiber,
            generation: previous.generation,
            state: fiberStateName(Number(rollbackFiber.state)),
          };
          this.#records.set(id, restored);
          return Object.freeze({
            outcome: 'rolled_back' as const,
            module: this.#toSnapshot(restored),
            errorCode: nextErrorCode,
          });
        }
        if (this.#disposed) {
          await this.#disposeFiber(nextFiber);
          throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
        }
        const replaced: RuntimeModuleRecord = {
          input: spec,
          fiber: nextFiber,
          generation: previous.generation + 1,
          state: fiberStateName(Number(nextFiber.state)),
        };
        this.#records.set(id, replaced);
        return Object.freeze({ outcome: 'replaced' as const, module: this.#toSnapshot(replaced) });
      });
    } finally {
      this.#pending.delete(id);
    }
  }

  snapshot(): HostRuntimeSnapshot {
    return Object.freeze({
      mode: 'cordis' as const,
      disposed: this.#disposed,
      services: Object.freeze(this.#services.map((entry) => entry.name).sort()),
      modules: Object.freeze([...this.#records.values()].map((record) => this.#toSnapshot(record))),
    });
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    this.#disposePromise ??= this.#enqueue(async () => {
      const records = [...this.#records.values()].reverse();
      this.#records.clear();
      for (const record of records) await this.#disposeFiber(record.fiber);
      const services = [...this.#services].reverse();
      this.#services = [];
      for (const entry of services) {
        if (entry.disposed) continue;
        entry.disposed = true;
        try {
          await entry.dispose();
        } catch (error) {
          this.#context.logger.error(error);
        }
      }
    });
    return this.#disposePromise;
  }
}
