import {
  HostModuleCatalog,
  type HostModuleDescriptor,
  type HostModuleRegistration,
} from './module-catalog.js';
import { HostRuntime, type RuntimeModuleSnapshot } from './runtime.js';
import type { HostModuleStateStore } from './state-store.js';
import {
  HostModuleError,
  HOST_MODULE_DESIRED_STATE_SCHEMA,
  createReceipt,
  normalizeTransitionRequest,
  safeHostModuleCode,
  sameTransition,
  type HostModuleApprovalPort,
  type HostModuleAuditEvent,
  type HostModuleAuditPort,
  type HostModuleDesiredRecord,
  type HostModuleTransitionReceipt,
  type HostModuleTransitionRequest,
} from './transition-contract.js';

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{1,95}$/;

export interface HostModuleInspection {
  readonly moduleId: string;
  readonly descriptor?: HostModuleDescriptor;
  readonly active?: RuntimeModuleSnapshot;
  readonly desired?: HostModuleDesiredRecord;
}

export interface HostModuleReconcileIssue {
  readonly moduleId: string;
  readonly errorCode: string;
}

export interface HostModuleReconcileResult {
  readonly applied: readonly string[];
  readonly unchanged: readonly string[];
  readonly reconciliationRequired: readonly HostModuleReconcileIssue[];
}

export interface HostModuleControllerOptions {
  readonly runtime: HostRuntime;
  readonly catalog: HostModuleCatalog;
  readonly store: HostModuleStateStore;
  readonly approvalPort?: HostModuleApprovalPort;
  readonly audit?: HostModuleAuditPort;
  readonly clock?: () => Date;
}

export interface HostModuleControllerRequestOptions {
  readonly signal?: AbortSignal;
  /** Post-approval execution budget; waiting for approval does not consume it. */
  readonly executionTimeoutMs?: number;
}

interface ExecutionBudget {
  start(): void;
  assertActive(): void;
  race<T>(operation: Promise<T>): Promise<T>;
}

function runtimeErrorCode(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) return code;
  }
  return fallback;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error('HOST_MODULE_OPERATION_ABORTED');
  error.name = 'AbortError';
  throw error;
}

function isCancellationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { code?: unknown; name?: unknown };
  return (
    value.name === 'AbortError' ||
    value.code === 'HOST_MODULE_OPERATION_ABORTED' ||
    value.code === 'HOST_MODULE_CONTROL_ABORTED'
  );
}

export class HostModuleController {
  readonly #runtime: HostRuntime;
  readonly #catalog: HostModuleCatalog;
  readonly #store: HostModuleStateStore;
  readonly #approvalPort: HostModuleApprovalPort | undefined;
  readonly #audit: HostModuleAuditPort | undefined;
  readonly #clock: () => Date;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: HostModuleControllerOptions) {
    this.#runtime = options.runtime;
    this.#catalog = options.catalog;
    this.#store = options.store;
    this.#approvalPort = options.approvalPort;
    this.#audit = options.audit;
    this.#clock = options.clock ?? (() => new Date());
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation, operation);
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  #now(): string {
    return this.#clock().toISOString();
  }

  async #recordAudit(receipt: HostModuleTransitionReceipt): Promise<void> {
    if (!this.#audit) return;
    const event: HostModuleAuditEvent = {
      type: 'host_module.transition',
      transitionId: receipt.transitionId,
      moduleId: receipt.moduleId,
      version: receipt.version,
      action: receipt.action,
      outcome: receipt.outcome,
      ...(receipt.errorCode ? { errorCode: receipt.errorCode } : {}),
      ...(receipt.generation !== undefined ? { generation: receipt.generation } : {}),
      ...(receipt.workflowRunId ? { workflowRunId: receipt.workflowRunId } : {}),
      ...(receipt.workflowStepId ? { workflowStepId: receipt.workflowStepId } : {}),
      observedAt: this.#now(),
    };
    await this.#audit.record(event);
  }

  async #finish(receipt: HostModuleTransitionReceipt): Promise<HostModuleTransitionReceipt> {
    await this.#store.writeReceipt(receipt);
    try {
      await this.#recordAudit(receipt);
    } catch {
      // Audit sinks cannot turn an already durable transition outcome into a failure.
    }
    return receipt;
  }

  async listModules(): Promise<readonly HostModuleDescriptor[]> {
    return this.#catalog.list();
  }

  async inspectModule(
    moduleId: string,
    version?: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<HostModuleInspection> {
    throwIfAborted(options?.signal);
    const descriptor =
      version !== undefined
        ? this.#catalog.getDescriptor(moduleId, version)
        : this.#catalog.list().find((candidate) => candidate.id === moduleId);
    const active = this.#runtime.inspect(moduleId);
    const state = await this.#store.readDesiredState();
    const desired =
      state && Object.hasOwn(state.records, moduleId) ? state.records[moduleId] : undefined;
    return Object.freeze({
      moduleId,
      ...(descriptor ? { descriptor } : {}),
      ...(active ? { active } : {}),
      ...(desired ? { desired } : {}),
    });
  }

  async requestTransition(
    input: HostModuleTransitionRequest,
    options?: HostModuleControllerRequestOptions,
  ): Promise<HostModuleTransitionReceipt> {
    throwIfAborted(options?.signal);
    if (
      options?.executionTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.executionTimeoutMs) ||
        options.executionTimeoutMs < 1 ||
        options.executionTimeoutMs > 2_147_483_647)
    ) {
      throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
    }
    const request = normalizeTransitionRequest(input);
    const budget = this.#createExecutionBudget(options);
    const operation = this.#enqueue(async () => {
      throwIfAborted(options?.signal);
      const existing = await this.#store.readReceipt(request.transitionId);
      throwIfAborted(options?.signal);
      if (existing) {
        if (!sameTransition(request, existing)) {
          throw new HostModuleError('HOST_MODULE_TRANSITION_CONFLICT');
        }
        if (
          existing.outcome === 'applied' ||
          existing.outcome === 'rejected' ||
          existing.outcome === 'failed'
        ) {
          return existing;
        }
      }

      // A desired record is durable evidence that a previous attempt may already
      // have applied this transition. Read it before consulting the catalog so
      // a later catalog removal cannot turn a completed transition into rejected.
      const previous = await this.#store.readDesiredState();
      throwIfAborted(options?.signal);
      const previousRecord =
        previous && Object.hasOwn(previous.records, request.moduleId)
          ? previous.records[request.moduleId]
          : undefined;
      if (previousRecord?.generation !== undefined) {
        this.#runtime.ensureGenerationFloor(request.moduleId, previousRecord.generation);
      }
      const active = this.#runtime.inspect(request.moduleId);
      if (previousRecord?.transitionId === request.transitionId) {
        const expectedState = request.action === 'deactivate' ? 'inactive' : 'active';
        const runtimeMatches =
          request.action === 'deactivate'
            ? active === undefined
            : active?.version === request.version && active.state === 'active';
        if (previousRecord.state === expectedState && runtimeMatches) {
          const recovered = createReceipt(request, 'applied', {
            ...(previousRecord.generation !== undefined
              ? { generation: previousRecord.generation }
              : active
                ? { generation: active.generation }
                : {}),
            observedState: request.action === 'deactivate' ? 'disposed' : 'active',
            appliedAt: previousRecord.updatedAt,
          });
          return this.#finish(recovered);
        }
        const reconciliation = createReceipt(request, 'reconciliation_required', {
          ...(previousRecord.generation !== undefined
            ? { generation: previousRecord.generation }
            : {}),
          errorCode: 'HOST_MODULE_RECONCILIATION_REQUIRED',
        });
        return this.#finish(reconciliation);
      }

      const registration = this.#catalog.resolve(request.moduleId, request.version);
      if (!registration) {
        return this.#finish(
          createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_NOT_FOUND' }),
        );
      }
      const descriptor = registration.descriptor;

      if (request.action === 'activate' && active) {
        return this.#finish(
          createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_ALREADY_ACTIVE' }),
        );
      }
      if (request.action !== 'activate' && !active) {
        return this.#finish(
          createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_NOT_ACTIVE' }),
        );
      }
      if (request.action === 'deactivate' && active && active.version !== request.version) {
        return this.#finish(
          createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_VERSION_MISMATCH' }),
        );
      }
      if (request.action === 'replace' && !descriptor.replaceable) {
        return this.#finish(
          createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_NOT_REPLACEABLE' }),
        );
      }
      if (!this.#approvalPort) {
        return this.#finish(
          createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_APPROVAL_UNAVAILABLE' }),
        );
      }
      let approval;
      try {
        approval = await this.#approvalPort.authorize(request, {
          descriptor,
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      } catch {
        throwIfAborted(options?.signal);
        return this.#finish(
          createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_APPROVAL_FAILED' }),
        );
      }
      throwIfAborted(options?.signal);
      if (!approval || approval.approved !== true) {
        return this.#finish(
          createReceipt(request, 'rejected', {
            errorCode: safeHostModuleCode(approval?.reasonCode, 'HOST_MODULE_APPROVAL_DENIED'),
          }),
        );
      }

      // This is the commit boundary: after a runtime mutation succeeds we must
      // persist and report its outcome even if the caller's signal is aborted.
      throwIfAborted(options?.signal);
      budget.start();
      budget.assertActive();
      let appliedSnapshot: RuntimeModuleSnapshot | undefined;
      try {
        if (request.action === 'activate') {
          appliedSnapshot = await this.#runtime.activate(registration.module);
        } else if (request.action === 'replace') {
          const replaced = await this.#runtime.replace(request.moduleId, registration.module);
          if (replaced.outcome !== 'replaced') {
            return this.#finish(
              createReceipt(request, 'failed', {
                generation: replaced.module.generation,
                observedState: replaced.module.state,
                errorCode: replaced.errorCode ?? 'HOST_MODULE_REPLACE_FAILED',
              }),
            );
          }
          appliedSnapshot = replaced.module;
        } else {
          appliedSnapshot = await this.#runtime.deactivate(request.moduleId);
        }
      } catch (error) {
        return this.#finish(
          createReceipt(request, 'failed', {
            errorCode: runtimeErrorCode(error, 'HOST_MODULE_RUNTIME_FAILED'),
          }),
        );
      }
      if (!appliedSnapshot) {
        throw new HostModuleError('HOST_MODULE_RUNTIME_FAILED');
      }

      const appliedAt = this.#now();
      const records = { ...(previous?.records ?? {}) };
      records[request.moduleId] = Object.freeze({
        version: request.version,
        state: request.action === 'deactivate' ? 'inactive' : 'active',
        transitionId: request.transitionId,
        updatedAt: appliedAt,
        generation: appliedSnapshot.generation,
      });
      try {
        await this.#store.writeDesiredState({
          schema: HOST_MODULE_DESIRED_STATE_SCHEMA,
          records,
        });
      } catch {
        return this.#persistPostMutationReconciliation(
          createReceipt(request, 'reconciliation_required', {
            generation: appliedSnapshot.generation,
            observedState: appliedSnapshot.state,
            errorCode: 'HOST_MODULE_DESIRED_STATE_PERSIST_FAILED',
            appliedAt,
          }),
        );
      }

      const applied = createReceipt(request, 'applied', {
        generation: appliedSnapshot.generation,
        observedState: appliedSnapshot.state,
        appliedAt,
      });
      try {
        return await this.#finish(applied);
      } catch {
        return this.#persistPostMutationReconciliation(
          createReceipt(request, 'reconciliation_required', {
            generation: appliedSnapshot.generation,
            observedState: appliedSnapshot.state,
            errorCode: 'HOST_MODULE_RECEIPT_PERSIST_FAILED',
            appliedAt,
          }),
        );
      }
    });
    return budget.race(operation);
  }

  async #persistPostMutationReconciliation(
    receipt: HostModuleTransitionReceipt,
  ): Promise<HostModuleTransitionReceipt> {
    try {
      return await this.#finish(receipt);
    } catch {
      throw new HostModuleError('HOST_MODULE_RECEIPT_PERSIST_FAILED');
    }
  }

  #createExecutionBudget(options?: HostModuleControllerRequestOptions): ExecutionBudget {
    const timeout = options?.executionTimeoutMs;
    let started = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectTimeout: ((error: Error) => void) | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
    });
    let timeoutStarted: (() => void) | undefined;
    const startSignal = new Promise<void>((resolve) => {
      if (timeout === undefined) resolve();
      else timeoutStarted = resolve;
    });
    return {
      start: () => {
        if (started) return;
        started = true;
        timeoutStarted?.();
        if (timeout !== undefined) {
          timer = setTimeout(() => {
            timedOut = true;
            rejectTimeout?.(
              new HostModuleError(
                'HOST_MODULE_OPERATION_TIMEOUT',
                'Host-module execution timed out.',
              ),
            );
          }, timeout);
        }
      },
      assertActive: () => {
        if (timedOut) throw new HostModuleError('HOST_MODULE_OPERATION_TIMEOUT');
        throwIfAborted(options?.signal);
      },
      race: <T>(operation: Promise<T>): Promise<T> => {
        if (timeout === undefined) return operation;
        return Promise.race([operation, startSignal.then(() => timeoutPromise)]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        }) as Promise<T>;
      },
    };
  }

  async consumePendingIntents(
    options?: HostModuleControllerRequestOptions,
  ): Promise<readonly HostModuleTransitionReceipt[]> {
    const receipts: HostModuleTransitionReceipt[] = [];
    for (const intent of await this.#store.listIntents()) {
      throwIfAborted(options?.signal);
      try {
        const receipt = await this.requestTransition(intent, options);
        receipts.push(receipt);
        if (
          receipt.outcome === 'applied' ||
          receipt.outcome === 'rejected' ||
          receipt.outcome === 'failed'
        ) {
          await this.#store.deleteIntent(intent.transitionId);
        } else {
          // A nonterminal receipt (including reconciliation_required) blocks
          // later intents so dependencies cannot overtake it.
          break;
        }
      } catch (error) {
        if (isCancellationError(error) || options?.signal?.aborted) throw error;
        const code = runtimeErrorCode(error, 'HOST_MODULE_INTENT_FAILED');
        if (
          (code === 'HOST_MODULE_TRANSITION_CONFLICT' ||
            code === 'HOST_MODULE_REQUEST_INVALID' ||
            code === 'HOST_MODULE_TRANSITION_ID_INVALID') &&
          this.#store.quarantineIntent
        ) {
          try {
            await this.#store.quarantineIntent(intent.transitionId, code);
          } catch (quarantineError) {
            throw quarantineError;
          }
          continue;
        } else {
          // Stop at the first retryable failure. Later intents may depend on
          // this one (activate before replace/deactivate) and must stay queued.
          throw error;
        }
      }
    }
    return Object.freeze(receipts);
  }

  async reconcile(): Promise<HostModuleReconcileResult> {
    return this.#enqueue(async () => {
      const state = await this.#store.readDesiredState();
      const applied: string[] = [];
      const unchanged: string[] = [];
      const reconciliationRequired: HostModuleReconcileIssue[] = [];
      if (!state) return Object.freeze({ applied: [], unchanged: [], reconciliationRequired: [] });
      for (const [moduleId, desired] of Object.entries(state.records).sort(([left], [right]) =>
        left.localeCompare(right),
      )) {
        if (desired.generation !== undefined) {
          this.#runtime.ensureGenerationFloor(moduleId, desired.generation);
        }
        const active = this.#runtime.inspect(moduleId);
        if (desired.state === 'inactive') {
          if (!active) {
            unchanged.push(moduleId);
            continue;
          }
          try {
            await this.#runtime.deactivate(moduleId);
            applied.push(moduleId);
          } catch (error) {
            reconciliationRequired.push({
              moduleId,
              errorCode: runtimeErrorCode(error, 'HOST_MODULE_RECONCILE_FAILED'),
            });
          }
          continue;
        }
        const registration = this.#catalog.resolve(moduleId, desired.version);
        if (!registration) {
          reconciliationRequired.push({ moduleId, errorCode: 'HOST_MODULE_NOT_FOUND' });
          continue;
        }
        try {
          if (!active) {
            const snapshot = await this.#runtime.activate(registration.module);
            if (snapshot.state === 'active') applied.push(moduleId);
            else reconciliationRequired.push({ moduleId, errorCode: 'HOST_MODULE_NOT_ACTIVE' });
            continue;
          }
          if (active.version === desired.version && active.state === 'active') {
            unchanged.push(moduleId);
            continue;
          }
          if (!active.replaceable || !registration.descriptor.replaceable) {
            reconciliationRequired.push({ moduleId, errorCode: 'HOST_MODULE_NOT_REPLACEABLE' });
            continue;
          }
          const replaced = await this.#runtime.replace(moduleId, registration.module);
          if (replaced.outcome === 'replaced') applied.push(moduleId);
          else reconciliationRequired.push({ moduleId, errorCode: 'HOST_MODULE_RECONCILE_FAILED' });
        } catch (error) {
          reconciliationRequired.push({
            moduleId,
            errorCode: runtimeErrorCode(error, 'HOST_MODULE_RECONCILE_FAILED'),
          });
        }
      }
      return Object.freeze({
        applied: Object.freeze(applied),
        unchanged: Object.freeze(unchanged),
        reconciliationRequired: Object.freeze(reconciliationRequired),
      });
    });
  }

  async dispose(): Promise<void> {
    await this.#runtime.dispose();
  }
}

export type { HostModuleRegistration };
