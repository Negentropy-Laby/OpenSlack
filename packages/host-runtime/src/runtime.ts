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

export class HostRuntimeError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'HostRuntimeError';
    this.code = code;
  }
}

interface RuntimeModuleRecord {
  input: TrustedRuntimeModule;
  fiber?: Fiber;
  generation: number;
  state: RuntimeModuleState;
  lastErrorCode?: string;
}

function isPluginDefinition(value: unknown): value is CordisPlugin {
  if (typeof value === 'function') return true;
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { apply?: unknown }).apply === 'function'
  );
}

function validateModule(input: TrustedRuntimeModule): void {
  if (
    typeof input !== 'object' ||
    input === null ||
    typeof input.id !== 'string' ||
    !MODULE_ID_PATTERN.test(input.id) ||
    input.id.length > 96 ||
    typeof input.version !== 'string' ||
    !MODULE_VERSION_PATTERN.test(input.version)
  ) {
    throw new HostRuntimeError('HOST_RUNTIME_MODULE_INVALID');
  }
  if (!isPluginDefinition(input.definition)) {
    throw new HostRuntimeError(
      'HOST_RUNTIME_MODULE_INVALID',
      'Trusted runtime modules must provide an in-process Cordis plugin definition.',
    );
  }
  if (input.replaceable !== undefined && typeof input.replaceable !== 'boolean') {
    throw new HostRuntimeError('HOST_RUNTIME_MODULE_INVALID');
  }
}

function fiberStateName(state: number): RuntimeModuleState {
  // Cordis FiberState order: PENDING, LOADING, ACTIVE, FAILED, DISPOSED, UNLOADING.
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

export class HostRuntime {
  readonly #context: Context;
  readonly #records = new Map<string, RuntimeModuleRecord>();
  readonly #serviceDisposers: Array<() => void | Promise<void>> = [];
  readonly #serviceNames: string[] = [];
  #disposed = false;

  constructor(options: { readonly services?: Readonly<Record<string, unknown>> } = {}) {
    this.#context = new Context();
    for (const [name, value] of Object.entries(options.services ?? {})) {
      this.#provideService(name, value);
    }
  }

  get context(): Context {
    this.#assertNotDisposed();
    return this.#context;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  #assertNotDisposed(): void {
    if (this.#disposed) {
      throw new HostRuntimeError('HOST_RUNTIME_DISPOSED');
    }
  }

  #provideService(name: string, value: unknown): void {
    if (!SERVICE_NAME_PATTERN.test(name) || name.length > 96) {
      throw new HostRuntimeError('HOST_RUNTIME_SERVICE_INVALID');
    }
    if (this.#serviceNames.includes(name)) {
      throw new HostRuntimeError('HOST_RUNTIME_SERVICE_INVALID');
    }
    const dispose = this.#context.provide(name, value);
    this.#serviceNames.push(name);
    this.#serviceDisposers.push(dispose);
  }

  #toSnapshot(record: RuntimeModuleRecord): RuntimeModuleSnapshot {
    const state = record.fiber ? fiberStateName(Number(record.fiber.state)) : record.state;
    return Object.freeze({
      id: record.input.id,
      version: record.input.version,
      generation: record.generation,
      state,
      replaceable: record.input.replaceable === true,
      ...(record.lastErrorCode ? { lastErrorCode: record.lastErrorCode } : {}),
    });
  }

  #mount(input: TrustedRuntimeModule): Promise<Fiber> {
    const pending = this.#context.plugin(input.definition, input.config);
    return Promise.resolve(pending).then(
      async (fiber) => {
        const state = fiberStateName(Number(fiber.state));
        if (state === 'failed' || state === 'disposed') {
          await this.#disposeFiber(fiber);
          throw new HostRuntimeError('HOST_RUNTIME_MODULE_ACTIVATION_FAILED');
        }
        return fiber;
      },
      (error: unknown) => {
        void this.#disposeFiber(pending);
        throw error;
      },
    );
  }

  async #disposeFiber(fiber: Pick<Fiber, 'dispose'> | undefined): Promise<void> {
    if (!fiber) return;
    try {
      await fiber.dispose();
    } catch (error) {
      this.#context.logger.error(error);
    }
  }

  async activate(input: TrustedRuntimeModule): Promise<RuntimeModuleSnapshot> {
    this.#assertNotDisposed();
    validateModule(input);
    if (this.#records.has(input.id)) {
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_DUPLICATE');
    }
    let fiber: Fiber;
    try {
      fiber = await this.#mount(input);
    } catch (error) {
      throw new HostRuntimeError(
        errorCodeOf(error, 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED'),
        'Trusted runtime module activation failed.',
      );
    }
    const record: RuntimeModuleRecord = {
      input,
      fiber,
      generation: 1,
      state: fiberStateName(Number(fiber.state)),
    };
    this.#records.set(input.id, record);
    return this.#toSnapshot(record);
  }

  async replace(id: string, next: TrustedRuntimeModule): Promise<RuntimeReplaceResult> {
    this.#assertNotDisposed();
    validateModule(next);
    if (next.id !== id) {
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_ID_MISMATCH');
    }
    const previous = this.#records.get(id);
    if (!previous) {
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_NOT_FOUND');
    }
    if (previous.input.replaceable !== true) {
      throw new HostRuntimeError('HOST_RUNTIME_MODULE_NOT_REPLACEABLE');
    }

    await this.#disposeFiber(previous.fiber);
    this.#records.delete(id);

    let nextFiber: Fiber | undefined;
    try {
      nextFiber = await this.#mount(next);
    } catch (error) {
      const nextErrorCode = errorCodeOf(error, 'HOST_RUNTIME_MODULE_ACTIVATION_FAILED');
      await this.#disposeFiber(nextFiber);
      let rollbackFiber: Fiber | undefined;
      try {
        rollbackFiber = await this.#mount(previous.input);
      } catch (rollbackError) {
        await this.#disposeFiber(rollbackFiber);
        const failedRecord: RuntimeModuleRecord = {
          input: previous.input,
          generation: previous.generation,
          state: 'failed',
          lastErrorCode: 'HOST_RUNTIME_ROLLBACK_FAILED',
        };
        this.#records.set(id, failedRecord);
        return Object.freeze({
          outcome: 'failed',
          module: this.#toSnapshot(failedRecord),
          errorCode: errorCodeOf(rollbackError, 'HOST_RUNTIME_ROLLBACK_FAILED'),
        });
      }
      const restored: RuntimeModuleRecord = {
        input: previous.input,
        fiber: rollbackFiber,
        generation: previous.generation,
        state: fiberStateName(Number(rollbackFiber.state)),
      };
      this.#records.set(id, restored);
      return Object.freeze({
        outcome: 'rolled_back',
        module: this.#toSnapshot(restored),
        errorCode: nextErrorCode,
      });
    }

    const replaced: RuntimeModuleRecord = {
      input: next,
      fiber: nextFiber,
      generation: previous.generation + 1,
      state: fiberStateName(Number(nextFiber.state)),
    };
    this.#records.set(id, replaced);
    return Object.freeze({
      outcome: 'replaced',
      module: this.#toSnapshot(replaced),
    });
  }

  snapshot(): HostRuntimeSnapshot {
    return Object.freeze({
      mode: 'cordis',
      disposed: this.#disposed,
      services: Object.freeze([...this.#serviceNames].sort()),
      modules: Object.freeze([...this.#records.values()].map((record) => this.#toSnapshot(record))),
    });
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const records = [...this.#records.values()].reverse();
    this.#records.clear();
    for (const record of records) {
      await this.#disposeFiber(record.fiber);
    }
    for (const dispose of this.#serviceDisposers.splice(0).reverse()) {
      try {
        await dispose();
      } catch (error) {
        this.#context.logger.error(error);
      }
    }
    this.#serviceNames.splice(0);
  }
}
