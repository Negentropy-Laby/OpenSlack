import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Context,
  type Fiber,
  type Inject,
  type Plugin as CordisPlugin,
  symbols,
} from './vendor/cordis/index.js';
import type { StandardSchemaV1 } from './vendor/standard-schema.js';

const MODULE_ID_PATTERN = /^[a-z][a-zA-Z0-9]*(?:[.:-][a-zA-Z0-9]+)*$/;
const MODULE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SERVICE_NAME_PATTERN = /^[a-z][a-zA-Z0-9]*$/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,95}$/;
const MAX_DEFINITION_NAME_LENGTH = 256;
const MAX_METADATA_SERVICE_NAME_LENGTH = 128;
const MAX_VERSION_LENGTH = 128;
const MAX_INJECT_DEPTH = 32;
const MAX_INJECT_ENTRIES = 1024;
interface RuntimeContextToken {
  readonly runtime: HostRuntime;
  active: boolean;
}

const teardownContext = new AsyncLocalStorage<ReadonlySet<RuntimeContextToken>>();
const operationContext = new AsyncLocalStorage<ReadonlySet<RuntimeContextToken>>();

function hasActiveRuntime(
  storage: AsyncLocalStorage<ReadonlySet<RuntimeContextToken>>,
  runtime: HostRuntime,
): boolean {
  for (const token of storage.getStore() ?? []) {
    if (token.active && token.runtime === runtime) return true;
  }
  return false;
}

function runWithRuntimeToken<T>(
  storage: AsyncLocalStorage<ReadonlySet<RuntimeContextToken>>,
  token: RuntimeContextToken,
  callback: () => T,
): T {
  const next = new Set<RuntimeContextToken>();
  for (const candidate of storage.getStore() ?? []) {
    if (candidate.active) next.add(candidate);
  }
  next.add(token);
  return storage.run(next, callback);
}

function runInTeardownScope<T>(runtime: HostRuntime, callback: () => T): T {
  const token: RuntimeContextToken = { runtime, active: true };
  let result: T;
  try {
    result = runWithRuntimeToken(teardownContext, token, callback);
  } catch (error) {
    token.active = false;
    throw error;
  }
  if (result && (typeof result === 'object' || typeof result === 'function')) {
    let pending: PromiseLike<unknown> | undefined;
    try {
      const then = (result as { then?: unknown }).then;
      pending =
        typeof then === 'function' ? (result as unknown as PromiseLike<unknown>) : undefined;
    } catch {
      pending = undefined;
    }
    if (pending) {
      return Promise.resolve(pending).finally(() => {
        token.active = false;
      }) as T;
    }
  }
  token.active = false;
  return result;
}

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
  transitioning?: boolean;
}

type DisposableFiber = Pick<Fiber, 'dispose'>;

interface ServiceEntry {
  readonly name: string;
  readonly dispose: () => unknown;
  state: 'active' | 'closing' | 'disposed';
  cleanup?: Promise<void>;
}

function invalidModule(error?: unknown): never {
  if (error instanceof HostRuntimeError && error.code === 'HOST_RUNTIME_MODULE_INVALID') {
    throw error;
  }
  throw new HostRuntimeError('HOST_RUNTIME_MODULE_INVALID');
}

function snapshotData(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return value;
  if (typeof value === 'function') invalidModule();
  const prior = seen.get(value);
  if (prior !== undefined) return prior;

  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) invalidModule();
    const length = Reflect.getOwnPropertyDescriptor(value, 'length')?.value;
    if (typeof length !== 'number') invalidModule();
    const copy = new Array<unknown>(length);
    seen.set(value, copy);
    for (const key of Reflect.ownKeys(value)) {
      if (key === 'length' || key === Symbol.iterator) continue;
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      if (!descriptor) continue;
      const entry = 'value' in descriptor ? descriptor.value : Reflect.get(value as object, key);
      Object.defineProperty(copy, key, {
        value: snapshotData(entry, seen),
        enumerable: descriptor.enumerable === true,
        configurable: false,
        writable: false,
      });
    }
    return Object.freeze(copy);
  }

  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) invalidModule();
  const copy: Record<PropertyKey, unknown> = Object.create(prototype);
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    const entry = 'value' in descriptor ? descriptor.value : Reflect.get(value as object, key);
    Object.defineProperty(copy, key, {
      value: snapshotData(entry, seen),
      enumerable: descriptor.enumerable === true,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(copy);
}

function snapshotValue(value: unknown): unknown {
  try {
    return snapshotData(value, new WeakMap());
  } catch (error) {
    return invalidModule(error);
  }
}

function snapshotSchema(value: unknown): StandardSchemaV1 | undefined {
  if (value === undefined || value === null) return undefined;
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return invalidModule();
  }
  const standard = Reflect.get(value as object, '~standard') as unknown;
  if ((typeof standard !== 'object' && typeof standard !== 'function') || standard === null) {
    return invalidModule();
  }
  if (typeof standard === 'function') return invalidModule();
  const receiverPrototype = Object.getPrototypeOf(standard) as object | null;
  if (receiverPrototype !== Object.prototype && receiverPrototype !== null) {
    return invalidModule();
  }
  const receiver: Record<PropertyKey, unknown> = Object.create(receiverPrototype);
  const seen = new WeakMap<object, unknown>([[standard, receiver]]);
  for (const key of Reflect.ownKeys(standard)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(standard, key);
    if (!descriptor) continue;
    const captured = 'value' in descriptor ? descriptor.value : Reflect.get(standard, key);
    const snap = typeof captured === 'function' ? captured : snapshotData(captured, seen);
    Object.defineProperty(receiver, key, {
      value: snap,
      enumerable: descriptor.enumerable === true,
      configurable: false,
      writable: false,
    });
  }
  Object.freeze(receiver);
  const validate = receiver['validate'] as unknown;
  const version = receiver['version'] as unknown;
  const vendor = receiver['vendor'] as unknown;
  if (typeof validate !== 'function' || version !== 1 || typeof vendor !== 'string') {
    return invalidModule();
  }
  return Object.freeze({
    '~standard': Object.freeze({
      version: 1 as const,
      vendor,
      validate: (input: unknown) =>
        Reflect.apply(validate as (...args: unknown[]) => unknown, receiver, [input]) as ReturnType<
          StandardSchemaV1['~standard']['validate']
        >,
    }),
  });
}

function validMetadataServiceName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_METADATA_SERVICE_NAME_LENGTH && !/\s/.test(name);
}

function normalizeInjectLayer(
  value: unknown,
  result: Record<string, unknown>,
  state: { seen: Set<object>; entries: number },
  depth: number,
): void {
  if (value === undefined || value === null) return;
  if (depth > MAX_INJECT_DEPTH) return invalidModule();
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return invalidModule();
  }
  if (state.seen.has(value)) return invalidModule();
  state.seen.add(value);

  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return invalidModule();
    const length = Reflect.getOwnPropertyDescriptor(value, 'length')?.value;
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > MAX_INJECT_ENTRIES
    ) {
      return invalidModule();
    }
    state.entries += length;
    if (state.entries > MAX_INJECT_ENTRIES) return invalidModule();
    for (let index = 0; index < length; index += 1) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, index);
      if (!descriptor) return invalidModule();
      const name = 'value' in descriptor ? descriptor.value : Reflect.get(value, index);
      if (typeof name !== 'string') return invalidModule();
      const normalizedName = normalizeMetadataServiceName(name);
      if (!validMetadataServiceName(normalizedName)) return invalidModule();
      result[normalizedName] = null;
    }
    return;
  }

  if (typeof value === 'function') return invalidModule();
  const prototype = Object.getPrototypeOf(value) as object | null;
  const decorated = hasCheckProto(value);
  if (prototype !== Object.prototype && prototype !== null && !decorated) {
    return invalidModule();
  }
  if (decorated && prototype !== null && prototype !== Object.prototype) {
    normalizeInjectLayer(prototype, result, state, depth + 1);
  }
  const keys = Object.keys(value);
  state.entries += keys.length;
  if (state.entries > MAX_INJECT_ENTRIES) return invalidModule();
  for (const key of keys) {
    const normalizedName = normalizeMetadataServiceName(key);
    if (!validMetadataServiceName(normalizedName)) return invalidModule();
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    const entry = 'value' in descriptor ? descriptor.value : Reflect.get(value, key);
    result[normalizedName] = entry ?? null;
  }
}

function hasCheckProto(value: object): boolean {
  const seen = new Set<object>();
  let current: object | null = value;
  let depth = 0;
  while (
    current !== null &&
    current !== Object.prototype &&
    depth <= MAX_INJECT_DEPTH &&
    !seen.has(current)
  ) {
    if (Reflect.getOwnPropertyDescriptor(current, symbols.checkProto) !== undefined) return true;
    seen.add(current);
    current = Object.getPrototypeOf(current) as object | null;
    depth += 1;
  }
  return false;
}

function normalizeMetadataServiceName(name: string): string {
  return name.includes('.') ? name.replaceAll('.', ':') : name;
}

function snapshotInject(value: unknown): Inject | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' && typeof value !== 'function') return invalidModule();
  const normalized = Object.create(null) as Record<string, unknown>;
  normalizeInjectLayer(value, normalized, { seen: new Set<object>(), entries: 0 }, 0);
  return snapshotValue(normalized) as Inject;
}

function snapshotProvide(value: unknown): string | readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    return validMetadataServiceName(value) ? value : invalidModule();
  }
  const copied = snapshotValue(value);
  if (!Array.isArray(copied)) return invalidModule();
  for (let index = 0; index < copied.length; index += 1) {
    if (!(index in copied) || typeof copied[index] !== 'string') return invalidModule();
    if (!validMetadataServiceName(copied[index])) return invalidModule();
  }
  return copied as readonly string[];
}

function snapshotIntercept(value: unknown): Record<string, boolean> | undefined {
  if (value === undefined) return undefined;
  const copied = snapshotValue(value);
  if (typeof copied !== 'object' || copied === null || Array.isArray(copied)) {
    return invalidModule();
  }
  for (const key of Reflect.ownKeys(copied)) {
    if (typeof key !== 'string' || typeof (copied as Record<string, unknown>)[key] !== 'boolean') {
      return invalidModule();
    }
  }
  return copied as Record<string, boolean>;
}

function snapshotDefinition(value: unknown): CordisPlugin {
  try {
    const source = value as Record<PropertyKey, unknown>;
    let apply: unknown;
    if (typeof value === 'function') {
      apply = value;
    } else if (typeof value === 'object' && value !== null) {
      apply = Reflect.get(source, 'apply');
    }
    if (typeof apply !== 'function') return invalidModule();

    const name = Reflect.get(source, 'name') as unknown;
    if (
      name !== undefined &&
      (typeof name !== 'string' || name.length > MAX_DEFINITION_NAME_LENGTH)
    ) {
      return invalidModule();
    }
    const inject = Reflect.get(source, 'inject') as unknown;
    const provide = Reflect.get(source, 'provide') as unknown;
    const intercept = Reflect.get(source, 'intercept') as unknown;
    const configSchema = snapshotSchema(Reflect.get(source, 'Config'));
    const copiedInject = snapshotInject(inject);
    const copiedProvide = snapshotProvide(provide);
    const copiedIntercept = snapshotIntercept(intercept);
    const canonical: Record<PropertyKey, unknown> = {
      apply,
      ...(name === undefined ? {} : { name }),
      ...(copiedInject === undefined ? {} : { inject: copiedInject }),
      ...(copiedProvide === undefined ? {} : { provide: copiedProvide }),
      ...(copiedIntercept === undefined ? {} : { intercept: copiedIntercept }),
      ...(configSchema === undefined ? {} : { Config: configSchema }),
    };
    return Object.freeze(canonical) as unknown as CordisPlugin;
  } catch (error) {
    return invalidModule(error);
  }
}

function snapshotModule(input: TrustedRuntimeModule): RuntimeModuleSpec {
  try {
    if (typeof input !== 'object' || input === null) return invalidModule();
    // Capture every caller-controlled field exactly once.
    const id: unknown = input.id;
    const version: unknown = input.version;
    const definition: unknown = input.definition;
    const config: unknown = input.config;
    const replaceable: unknown = input.replaceable;
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      id.length > 96 ||
      !MODULE_ID_PATTERN.test(id) ||
      typeof version !== 'string' ||
      version.length === 0 ||
      version.length > MAX_VERSION_LENGTH ||
      !MODULE_VERSION_PATTERN.test(version) ||
      (replaceable !== undefined && typeof replaceable !== 'boolean')
    ) {
      return invalidModule();
    }
    const copiedDefinition = snapshotDefinition(definition);
    const copiedConfig = config === undefined ? undefined : snapshotValue(config);
    return Object.freeze({
      id,
      version,
      definition: copiedDefinition,
      ...(config === undefined ? {} : { config: copiedConfig }),
      replaceable: replaceable === true,
    });
  } catch (error) {
    return invalidModule(error);
  }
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
  try {
    if (error && (typeof error === 'object' || typeof error === 'function') && 'code' in error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && SAFE_ERROR_CODE_PATTERN.test(code)) return code;
    }
  } catch {
    // Hostile getters/proxies are diagnostic input, not control flow.
  }
  return fallback;
}

function diagnosticCodeOf(error: unknown, fallback: string): string {
  const code = errorCodeOf(error, fallback);
  return code.startsWith('HOST_RUNTIME_') ? fallback : code;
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
  readonly #retiredServices = new Set<Promise<void>>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #mountHandles = new Set<DisposableFiber>();
  readonly #fiberIds = new WeakMap<Fiber, string>();
  readonly #reservedServiceNames: ReadonlySet<string>;
  #disposed = false;
  #disposePromise: Promise<void> | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  readonly #pending = new Set<string>();
  readonly #generations = new Map<string, number>();
  readonly #facade: HostRuntimeContext;

  constructor(options: { readonly services?: Readonly<Record<string, unknown>> } = {}) {
    this.#context = new Context();
    this.#reservedServiceNames = reservedServiceNames(this.#context);
    this.#context.on(
      'internal/status',
      (fiber: Fiber) => {
        const id = this.#fiberIds.get(fiber);
        if (!id) return;
        const record = this.#records.get(id);
        if (!record || record.fiber !== fiber || record.transitioning) return;
        const state = fiberStateName(Number(fiber.state));
        record.state = state;
        if (state === 'failed') {
          record.lastErrorCode = diagnosticCodeOf(
            fiber.failureReason,
            'HOST_RUNTIME_MODULE_ACTIVATION_FAILED',
          );
        } else {
          record.lastErrorCode = undefined;
        }
      },
      { global: true },
    );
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

  #assertLifecycleAvailable(): void {
    if (hasActiveRuntime(operationContext, this)) {
      throw new HostRuntimeError(
        'HOST_RUNTIME_LIFECYCLE_REENTRANT',
        'Lifecycle mutation cannot be started from inside a runtime operation.',
      );
    }
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail
      .catch(() => undefined)
      .then(() => {
        const token: RuntimeContextToken = { runtime: this, active: true };
        try {
          const value = runWithRuntimeToken(operationContext, token, operation);
          return Promise.resolve(value).finally(() => {
            token.active = false;
          });
        } catch (error) {
          token.active = false;
          throw error;
        }
      });
    this.#tail = result.catch(() => undefined);
    this.#operations.add(result);
    const remove = () => {
      this.#operations.delete(result);
    };
    result.then(remove, remove);
    return result;
  }

  #beginServiceRemoval(entry: ServiceEntry): boolean {
    if (entry.state !== 'active') return false;
    entry.state = 'closing';
    let result: unknown;
    try {
      result = runInTeardownScope(this, () => entry.dispose());
    } catch (error) {
      entry.state = 'disposed';
      this.#services = this.#services.filter((candidate) => candidate !== entry);
      try {
        this.#context.logger.error(error);
      } catch {
        // A logging failure must not prevent service ownership cleanup.
      }
      return false;
    }
    if (result === false) {
      entry.state = 'active';
      return false;
    }
    this.#services = this.#services.filter((candidate) => candidate !== entry);
    if (result && (typeof result === 'object' || typeof result === 'function')) {
      const cleanup: Promise<void> = Promise.resolve(result)
        .then(
          () => {
            entry.state = 'disposed';
          },
          (error: unknown) => {
            entry.state = 'disposed';
            try {
              this.#context.logger.error(error);
            } catch {
              // Logging is best-effort during service retirement.
            }
          },
        )
        .finally(() => {
          this.#retiredServices.delete(cleanup);
        });
      entry.cleanup = cleanup;
      this.#retiredServices.add(cleanup);
    } else {
      entry.state = 'disposed';
    }
    return true;
  }

  provide(name: string, value: unknown): () => boolean {
    this.#assertNotDisposed();
    if (
      typeof name !== 'string' ||
      name.length === 0 ||
      name.length > 96 ||
      !SERVICE_NAME_PATTERN.test(name) ||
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
      state: 'active',
    };
    this.#services.push(entry);
    if (this.#disposed) {
      this.#beginServiceRemoval(entry);
      throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
    }
    return () => this.#beginServiceRemoval(entry);
  }

  #toSnapshot(record: RuntimeModuleRecord): RuntimeModuleSnapshot {
    return Object.freeze({
      id: record.input.id,
      version: record.input.version,
      generation: record.generation,
      state: record.state,
      replaceable: record.input.replaceable,
      ...(record.lastErrorCode ? { lastErrorCode: record.lastErrorCode } : {}),
    });
  }

  async #disposeFiber(fiber: DisposableFiber | undefined): Promise<void> {
    if (!fiber) return;
    try {
      await runInTeardownScope(this, () => fiber.dispose());
    } catch (error) {
      try {
        this.#context.logger.error(error);
      } catch {
        // Cleanup cannot be interrupted by a logging sink.
      }
    }
  }

  async #mount(spec: RuntimeModuleSpec): Promise<Fiber> {
    let pending: Fiber | PromiseLike<Fiber>;
    let handle: DisposableFiber | undefined;
    try {
      pending = this.#context.registry.plugin(
        spec.definition,
        spec.config,
        undefined,
        (fiber: Fiber) => {
          handle = fiber;
          this.#mountHandles.add(fiber);
        },
        (callback: () => unknown) => runInTeardownScope(this, callback),
      ) as Fiber | PromiseLike<Fiber>;
      const fiber = await pending;
      if (handle) this.#mountHandles.delete(handle);
      const state = fiberStateName(Number(fiber.state));
      if (state === 'failed' || state === 'disposed') {
        await this.#disposeFiber(fiber);
        throw new HostRuntimeError('HOST_RUNTIME_MODULE_ACTIVATION_FAILED');
      }
      return fiber;
    } catch (error) {
      if (handle) this.#mountHandles.delete(handle);
      await this.#disposeFiber(handle);
      throw error;
    }
  }

  async activate(input: TrustedRuntimeModule): Promise<RuntimeModuleSnapshot> {
    this.#assertNotDisposed();
    this.#assertLifecycleAvailable();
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
          if (this.#disposed) throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
          throw new HostRuntimeError(
            diagnosticCodeOf(error, 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED'),
            'Trusted runtime module activation failed.',
          );
        }
        if (this.#disposed) {
          await this.#disposeFiber(fiber);
          throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
        }
        const generation = (this.#generations.get(spec.id) ?? 0) + 1;
        this.#generations.set(spec.id, generation);
        const record: RuntimeModuleRecord = {
          input: spec,
          fiber,
          generation,
          state: fiberStateName(Number(fiber.state)),
        };
        this.#records.set(spec.id, record);
        this.#fiberIds.set(fiber, spec.id);
        return this.#toSnapshot(record);
      });
    } finally {
      this.#pending.delete(spec.id);
    }
  }

  async replace(id: string, next: TrustedRuntimeModule): Promise<RuntimeReplaceResult> {
    this.#assertNotDisposed();
    this.#assertLifecycleAvailable();
    const spec = snapshotModule(next);
    this.#assertNotDisposed();
    if (spec.id !== id) throw new HostRuntimeError('HOST_RUNTIME_MODULE_ID_MISMATCH');
    const previous = this.#records.get(id);
    if (!previous) throw new HostRuntimeError('HOST_RUNTIME_MODULE_NOT_FOUND');
    if (!previous.input.replaceable)
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_NOT_REPLACEABLE');
    if (this.#pending.has(id)) throw new HostRuntimeError('HOST_RUNTIME_MODULE_DUPLICATE');
    this.#pending.add(id);
    previous.transitioning = true;
    previous.state = 'unloading';
    previous.lastErrorCode = undefined;
    try {
      return await this.#enqueue(async () => {
        this.#assertNotDisposed();
        if (this.#records.get(id) !== previous) {
          throw new HostRuntimeError('HOST_RUNTIME_MODULE_NOT_FOUND');
        }
        const previousFiber = previous.fiber;
        await this.#disposeFiber(previousFiber);
        this.#assertNotDisposed();

        let nextFiber: Fiber;
        try {
          nextFiber = await this.#mount(spec);
        } catch (error) {
          const nextErrorCode = diagnosticCodeOf(error, 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED');
          this.#assertNotDisposed();
          let rollbackFiber: Fiber;
          try {
            rollbackFiber = await this.#mount(previous.input);
          } catch (rollbackError) {
            this.#assertNotDisposed();
            const rollbackCode = diagnosticCodeOf(rollbackError, 'HOST_RUNTIME_ROLLBACK_FAILED');
            if (previousFiber) this.#fiberIds.delete(previousFiber);
            previous.fiber = undefined;
            previous.state = 'failed';
            previous.transitioning = false;
            previous.lastErrorCode = rollbackCode;
            this.#records.set(id, previous);
            return Object.freeze({
              outcome: 'failed' as const,
              module: this.#toSnapshot(previous),
              errorCode: rollbackCode,
            });
          }
          if (this.#disposed) {
            await this.#disposeFiber(rollbackFiber);
            throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
          }
          if (previousFiber) this.#fiberIds.delete(previousFiber);
          previous.fiber = rollbackFiber;
          previous.state = fiberStateName(Number(rollbackFiber.state));
          previous.transitioning = false;
          previous.lastErrorCode = undefined;
          this.#fiberIds.set(rollbackFiber, id);
          this.#records.set(id, previous);
          return Object.freeze({
            outcome: 'rolled_back' as const,
            module: this.#toSnapshot(previous),
            errorCode: nextErrorCode,
          });
        }
        if (this.#disposed) {
          await this.#disposeFiber(nextFiber);
          throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
        }
        const generation = (this.#generations.get(id) ?? previous.generation) + 1;
        this.#generations.set(id, generation);
        const replaced: RuntimeModuleRecord = {
          input: spec,
          fiber: nextFiber,
          generation,
          state: fiberStateName(Number(nextFiber.state)),
        };
        if (previousFiber) this.#fiberIds.delete(previousFiber);
        this.#fiberIds.set(nextFiber, id);
        this.#records.set(id, replaced);
        return Object.freeze({ outcome: 'replaced' as const, module: this.#toSnapshot(replaced) });
      });
    } finally {
      this.#pending.delete(id);
    }
  }

  inspect(id: string): RuntimeModuleSnapshot | undefined {
    const record = this.#records.get(id);
    return record ? this.#toSnapshot(record) : undefined;
  }

  /**
   * Raise the next-generation floor after durable authority restores a module.
   * This only moves the counter forward; it never creates or mutates a module.
   */
  ensureGenerationFloor(id: string, generation: number): void {
    this.#assertNotDisposed();
    if (
      typeof id !== 'string' ||
      !MODULE_ID_PATTERN.test(id) ||
      id.length > 96 ||
      typeof generation !== 'number' ||
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      generation === Number.MAX_SAFE_INTEGER
    ) {
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_INVALID');
    }
    const current = this.#generations.get(id) ?? 0;
    if (generation > current) this.#generations.set(id, generation);
  }

  /** Allocate a generation for an idempotent observation without mutating modules. */
  reserveGeneration(id: string): number {
    this.#assertNotDisposed();
    if (typeof id !== 'string' || !MODULE_ID_PATTERN.test(id) || id.length > 96) {
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_INVALID');
    }
    const current = this.#generations.get(id) ?? 0;
    if (current >= Number.MAX_SAFE_INTEGER) {
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_INVALID');
    }
    const next = current + 1;
    this.#generations.set(id, next);
    return next;
  }

  async deactivate(id: string): Promise<RuntimeModuleSnapshot> {
    this.#assertNotDisposed();
    this.#assertLifecycleAvailable();
    if (this.#pending.has(id)) throw new HostRuntimeError('HOST_RUNTIME_MODULE_DUPLICATE');
    this.#pending.add(id);
    try {
      return await this.#enqueue(async () => {
        this.#assertNotDisposed();
        const record = this.#records.get(id);
        if (!record) throw new HostRuntimeError('HOST_RUNTIME_MODULE_NOT_FOUND');
        await this.#disposeFiber(record.fiber);
        this.#records.delete(id);
        const generation = (this.#generations.get(id) ?? record.generation) + 1;
        this.#generations.set(id, generation);
        return Object.freeze({
          id: record.input.id,
          version: record.input.version,
          generation,
          state: 'disposed' as const,
          replaceable: record.input.replaceable === true,
        });
      });
    } finally {
      this.#pending.delete(id);
    }
  }

  snapshot(): HostRuntimeSnapshot {
    const services = new Set<string>();
    for (const key of Reflect.ownKeys(this.#context.reflect.store)) {
      const impl = this.#context.reflect.store[key as symbol] as unknown as
        | {
            readonly name?: unknown;
          }
        | undefined;
      if (typeof impl?.name === 'string') services.add(impl.name);
    }
    return Object.freeze({
      mode: 'cordis' as const,
      disposed: this.#disposed,
      services: Object.freeze([...services].sort()),
      modules: Object.freeze([...this.#records.values()].map((record) => this.#toSnapshot(record))),
    });
  }

  async #runDispose(): Promise<void> {
    const records = [...this.#records.values()].reverse();
    this.#records.clear();
    const handles = [...this.#mountHandles];
    this.#mountHandles.clear();
    const tasks: Promise<void>[] = [];
    for (const record of records) tasks.push(this.#disposeFiber(record.fiber));
    for (const handle of handles) tasks.push(this.#disposeFiber(handle));
    await Promise.allSettled(tasks);
    while (this.#operations.size) {
      await Promise.allSettled([...this.#operations]);
    }
    for (const entry of [...this.#services].reverse()) {
      this.#beginServiceRemoval(entry);
    }
    while (this.#retiredServices.size) {
      await Promise.all([...this.#retiredServices]);
    }
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    const internalRequest =
      hasActiveRuntime(teardownContext, this) || hasActiveRuntime(operationContext, this);
    if (!this.#disposePromise) {
      let resolve!: () => void;
      let reject!: (reason: unknown) => void;
      this.#disposePromise = new Promise<void>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      const token: RuntimeContextToken = { runtime: this, active: true };
      runWithRuntimeToken(teardownContext, token, () => {
        void this.#runDispose()
          .then(resolve, reject)
          .finally(() => {
            token.active = false;
          });
      });
    }
    return internalRequest ? Promise.resolve() : this.#disposePromise;
  }
}
