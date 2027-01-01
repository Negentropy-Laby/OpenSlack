import { createHash } from 'node:crypto';

import {
  HostModuleControlClientError,
  type HostModuleControlClient,
  type HostModuleControlRequestOptions,
  type HostModuleControlTransitionRecord,
} from './control-client.js';
import type { HostModuleCatalog, HostModuleDescriptor } from './module-catalog.js';
import type { HostRuntime, RuntimeModuleSnapshot, RuntimeModuleState } from './runtime.js';
import {
  HostModuleError,
  HOST_MODULE_TRANSITION_RECEIPT_SCHEMA,
  createReceipt,
  normalizeTransitionRequest,
  safeHostModuleCode,
  type HostModuleApprovalPort,
  type HostModuleDesiredRecord,
  type HostModuleTransitionReceipt,
  type HostModuleTransitionRequest,
} from './transition-contract.js';
import { normalizeRequiredHostId, validSingleLineText } from './validation.js';

const MODULE_STATES = new Set<RuntimeModuleState>([
  'pending',
  'loading',
  'active',
  'failed',
  'unloading',
  'disposed',
]);

// Only explicit Go domain errors are business rejections. Proxy/client errors
// (HOST_MODULE_CONTROL_*) never prove that the authority rejected the request.
const GO_DOMAIN_ERROR_CODES = new Set([
  'HOST_MODULE_APPROVAL_DENIED',
  'HOST_MODULE_APPROVAL_INVALID',
  'HOST_MODULE_APPROVAL_UNAVAILABLE',
  'HOST_MODULE_CATALOG_INVALID',
  'HOST_MODULE_CLAIM_INVALID',
  'HOST_MODULE_CONFLICT',
  'HOST_MODULE_INVALID_STATE',
  'HOST_MODULE_NOT_FOUND',
  'HOST_MODULE_NOT_REPLACEABLE',
  'HOST_MODULE_REQUEST_INVALID',
  'HOST_MODULE_RESULT_INVALID',
  'HOST_MODULE_TRANSITION_FAILED',
]);

export interface RemoteHostModuleInspection {
  readonly moduleId: string;
  readonly descriptor?: HostModuleDescriptor;
  readonly active?: RuntimeModuleSnapshot;
  readonly desired?: HostModuleDesiredRecord;
}

export interface RemoteHostModuleControllerOptions {
  readonly runtime: HostRuntime;
  readonly catalog: HostModuleCatalog;
  readonly client: HostModuleControlClient;
  readonly approvalPort?: HostModuleApprovalPort;
  readonly hostId?: string;
  readonly leaseSeconds?: number;
}

export interface RemoteHostModuleRequestOptions extends HostModuleControlRequestOptions {
  /** Timeout for post-approval execution. Approval waiting is intentionally excluded. */
  readonly executionTimeoutMs?: number;
}

export interface RemoteHostModuleReconcileIssue {
  readonly moduleId: string;
  readonly errorCode: string;
}

export interface RemoteHostModuleReconcileResult {
  readonly applied: readonly string[];
  readonly unchanged: readonly string[];
  readonly reconciliationRequired: readonly RemoteHostModuleReconcileIssue[];
}

interface RunScope {
  readonly options: HostModuleControlRequestOptions;
  assertActive(): void;
  release(): void;
}

interface OwnedClaim {
  readonly acquired: true;
  readonly record: HostModuleControlTransitionRecord;
}

interface UnownedClaim {
  readonly acquired: false;
  readonly receipt: HostModuleTransitionReceipt;
}

function runtimeErrorCode(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,95}$/u.test(code)) return code;
  }
  return fallback;
}

function abortError(): Error {
  const error = new Error('HOST_MODULE_OPERATION_ABORTED');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

function receiptOutcome(
  record: HostModuleControlTransitionRecord,
): HostModuleTransitionReceipt['outcome'] {
  if (record.status === 'pending_approval') return 'pending';
  if (record.status === 'approved' || record.status === 'claimed') return 'approved';
  if (record.status === 'rejected') return 'rejected';
  if (record.status === 'applied') return 'applied';
  return 'failed';
}

function toReceipt(record: HostModuleControlTransitionRecord): HostModuleTransitionReceipt {
  const outcome = receiptOutcome(record);
  return Object.freeze({
    schema: HOST_MODULE_TRANSITION_RECEIPT_SCHEMA,
    transitionId: record.transitionId,
    moduleId: record.moduleId,
    version: record.version,
    action: record.action,
    outcome,
    ...(record.generation !== undefined ? { generation: record.generation } : {}),
    ...(record.observedState && MODULE_STATES.has(record.observedState as RuntimeModuleState)
      ? { observedState: record.observedState as RuntimeModuleState }
      : {}),
    ...(record.errorCode ? { errorCode: record.errorCode } : {}),
    ...(record.approvalRef ? { approvalRef: record.approvalRef } : {}),
    ...(record.workflowRunId ? { workflowRunId: record.workflowRunId } : {}),
    ...(record.workflowStepId ? { workflowStepId: record.workflowStepId } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
    // Go's updatedAt changes for every state. Only an actually applied record
    // carries appliedAt in the TypeScript receipt vocabulary.
    ...(outcome === 'applied' ? { appliedAt: record.updatedAt } : {}),
  });
}

function descriptorsEqual(left: HostModuleDescriptor, right: HostModuleDescriptor): boolean {
  return (
    left.id === right.id &&
    left.version === right.version &&
    left.description === right.description &&
    left.digest === right.digest &&
    left.replaceable === right.replaceable &&
    left.requiresApproval === right.requiresApproval &&
    left.risk === right.risk &&
    left.requiredCapabilities.length === right.requiredCapabilities.length &&
    left.requiredCapabilities.every(
      (entry, index) => entry === right.requiredCapabilities[index],
    ) &&
    left.effects.length === right.effects.length &&
    left.effects.every((entry, index) => entry === right.effects[index])
  );
}

function derivedApprovalRef(transitionId: string): string {
  return `approval:${createHash('sha256').update(transitionId).digest('hex').slice(0, 48)}`;
}

function domainRejection(error: unknown): string | undefined {
  if (!(error instanceof HostModuleControlClientError)) return undefined;
  if (error.status !== 400 && error.status !== 404 && error.status !== 409) return undefined;
  return GO_DOMAIN_ERROR_CODES.has(error.code) ? error.code : undefined;
}

function leaseExpired(record: HostModuleControlTransitionRecord, now = Date.now()): boolean {
  if (record.status !== 'claimed' || !record.leaseExpiresAt) return false;
  const expires = Date.parse(record.leaseExpiresAt);
  return Number.isFinite(expires) && expires <= now;
}

interface LocalApproval {
  readonly approved: boolean;
  readonly errorCode: string;
  readonly approvalRef: string;
}

export class RemoteHostModuleController {
  readonly #runtime: HostRuntime;
  readonly #catalog: HostModuleCatalog;
  readonly #client: HostModuleControlClient;
  readonly #approvalPort: HostModuleApprovalPort | undefined;
  readonly #hostId: string;
  readonly #leaseSeconds: number;

  constructor(options: RemoteHostModuleControllerOptions) {
    this.#runtime = options.runtime;
    this.#catalog = options.catalog;
    this.#client = options.client;
    this.#approvalPort = options.approvalPort;
    let hostId: string;
    try {
      hostId = normalizeRequiredHostId(options.hostId ?? 'local');
    } catch {
      throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
    }
    const leaseSeconds = options.leaseSeconds ?? 60;
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 5 || leaseSeconds > 3600) {
      throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
    }
    this.#hostId = hostId;
    this.#leaseSeconds = leaseSeconds;
  }

  async listModules(
    options?: HostModuleControlRequestOptions,
  ): Promise<readonly HostModuleDescriptor[]> {
    return this.#client.listCatalog(options);
  }

  async inspectModule(
    moduleId: string,
    version?: string,
    options?: HostModuleControlRequestOptions,
  ): Promise<RemoteHostModuleInspection> {
    const descriptors = await this.#client.listCatalog(options);
    const descriptor = version
      ? descriptors.find((entry) => entry.id === moduleId && entry.version === version)
      : descriptors.find((entry) => entry.id === moduleId);
    const active = this.#runtime.inspect(moduleId);
    const desired = (await this.#client.desiredState(options))
      .filter((entry) => entry.hostId === this.#hostId && entry.moduleId === moduleId)
      .map((entry) => ({
        version: entry.version,
        state: entry.state,
        transitionId: entry.transitionId,
        updatedAt: entry.updatedAt,
        ...(entry.generation !== undefined ? { generation: entry.generation } : {}),
      }))[0];
    return Object.freeze({
      moduleId,
      ...(descriptor ? { descriptor } : {}),
      ...(active ? { active } : {}),
      ...(desired ? { desired } : {}),
    });
  }

  async requestTransition(
    input: HostModuleTransitionRequest,
    requestOptions?: RemoteHostModuleRequestOptions,
  ): Promise<HostModuleTransitionReceipt> {
    const request = normalizeTransitionRequest(input);
    const timeout = requestOptions?.executionTimeoutMs;
    if (
      timeout !== undefined &&
      (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)
    ) {
      throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
    }
    if (!this.#catalog.resolve(request.moduleId, request.version)) {
      return createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_NOT_FOUND' });
    }
    const callerOptions: HostModuleControlRequestOptions | undefined = requestOptions?.signal
      ? { signal: requestOptions.signal }
      : undefined;
    const binding = await this.#catalogBinding(request, callerOptions);
    if (binding === 'missing') {
      return createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_NOT_FOUND' });
    }
    if (binding === 'mismatch') {
      return createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_CATALOG_MISMATCH' });
    }
    let created: HostModuleControlTransitionRecord;
    try {
      created = await this.#client.createTransition(
        {
          ...request,
          hostId: this.#hostId,
        },
        callerOptions,
      );
    } catch (error) {
      const code = domainRejection(error);
      if (code) {
        return createReceipt(request, 'rejected', { errorCode: code });
      }
      throw error;
    }
    return this.#advance(request, created, requestOptions);
  }

  async consumePendingTransitions(
    options?: RemoteHostModuleRequestOptions,
  ): Promise<readonly HostModuleTransitionReceipt[]> {
    const pending = await this.#client.pendingTransitions(this.#hostId, options);
    const receipts: HostModuleTransitionReceipt[] = [];
    for (const record of pending) {
      const request: HostModuleTransitionRequest = Object.freeze({
        schema: 'openslack.host_module_transition_request.v1',
        transitionId: record.transitionId,
        moduleId: record.moduleId,
        version: record.version,
        action: record.action,
        ...(record.workflowRunId ? { workflowRunId: record.workflowRunId } : {}),
        ...(record.workflowStepId ? { workflowStepId: record.workflowStepId } : {}),
        ...(record.reason ? { reason: record.reason } : {}),
      });
      try {
        receipts.push(await this.#advance(request, record, options));
      } catch (error) {
        // Leave the authority record untouched for retry. One unavailable
        // transition must not starve later pending transitions or crash startup.
        receipts.push(
          createReceipt(request, 'reconciliation_required', {
            errorCode: safeHostModuleCode(
              runtimeErrorCode(error, 'HOST_MODULE_TRANSITION_PENDING_RETRY'),
              'HOST_MODULE_TRANSITION_PENDING_RETRY',
            ),
          }),
        );
      }
    }
    return Object.freeze(receipts);
  }

  async reconcile(
    options?: RemoteHostModuleRequestOptions,
  ): Promise<RemoteHostModuleReconcileResult> {
    const desiredRecords = (await this.#client.desiredState(options)).filter(
      (entry) => entry.hostId === this.#hostId,
    );
    const applied: string[] = [];
    const unchanged: string[] = [];
    const reconciliationRequired: RemoteHostModuleReconcileIssue[] = [];
    for (const desired of desiredRecords.sort((left, right) =>
      left.moduleId.localeCompare(right.moduleId),
    )) {
      throwIfAborted(options?.signal);
      if (desired.generation !== undefined) {
        this.#runtime.ensureGenerationFloor(desired.moduleId, desired.generation);
      }
      const active = this.#runtime.inspect(desired.moduleId);
      if (desired.state === 'inactive') {
        if (!active) {
          unchanged.push(desired.moduleId);
          continue;
        }
        try {
          throwIfAborted(options?.signal);
          await this.#runtime.deactivate(desired.moduleId);
          applied.push(desired.moduleId);
        } catch (error) {
          reconciliationRequired.push({
            moduleId: desired.moduleId,
            errorCode: runtimeErrorCode(error, 'HOST_MODULE_RECONCILE_FAILED'),
          });
        }
        continue;
      }
      const registration = this.#catalog.resolve(desired.moduleId, desired.version);
      if (!registration) {
        reconciliationRequired.push({
          moduleId: desired.moduleId,
          errorCode: 'HOST_MODULE_NOT_FOUND',
        });
        continue;
      }
      try {
        if (!active) {
          throwIfAborted(options?.signal);
          const snapshot = await this.#runtime.activate(registration.module);
          if (snapshot.state === 'active') applied.push(desired.moduleId);
          else {
            reconciliationRequired.push({
              moduleId: desired.moduleId,
              errorCode: 'HOST_MODULE_NOT_ACTIVE',
            });
          }
          continue;
        }
        if (active.version === desired.version && active.state === 'active') {
          unchanged.push(desired.moduleId);
          continue;
        }
        if (!active.replaceable || !registration.descriptor.replaceable) {
          reconciliationRequired.push({
            moduleId: desired.moduleId,
            errorCode: 'HOST_MODULE_NOT_REPLACEABLE',
          });
          continue;
        }
        throwIfAborted(options?.signal);
        const replaced = await this.#runtime.replace(desired.moduleId, registration.module);
        if (replaced.outcome === 'replaced') applied.push(desired.moduleId);
        else {
          reconciliationRequired.push({
            moduleId: desired.moduleId,
            errorCode: runtimeErrorCode(replaced.errorCode, 'HOST_MODULE_RECONCILE_FAILED'),
          });
        }
      } catch (error) {
        reconciliationRequired.push({
          moduleId: desired.moduleId,
          errorCode: runtimeErrorCode(error, 'HOST_MODULE_RECONCILE_FAILED'),
        });
      }
    }
    return Object.freeze({
      applied: Object.freeze(applied),
      unchanged: Object.freeze(unchanged),
      reconciliationRequired: Object.freeze(reconciliationRequired),
    });
  }

  async #catalogBinding(
    request: HostModuleTransitionRequest,
    options?: HostModuleControlRequestOptions,
  ): Promise<'matched' | 'missing' | 'mismatch'> {
    const local = this.#catalog.resolve(request.moduleId, request.version);
    if (!local) return 'missing';
    const remoteCatalog = await this.#client.listCatalog(options);
    const remote = remoteCatalog.find(
      (entry) => entry.id === request.moduleId && entry.version === request.version,
    );
    if (!remote) return 'missing';
    return descriptorsEqual(local.descriptor, remote) ? 'matched' : 'mismatch';
  }

  #beginExecution(options?: RemoteHostModuleRequestOptions): RunScope {
    const caller = options?.signal;
    const timeout = options?.executionTimeoutMs;
    if (timeout === undefined) {
      return {
        options: caller ? { signal: caller } : {},
        assertActive: () => throwIfAborted(caller),
        release: () => undefined,
      };
    }
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (caller?.aborted) controller.abort();
    else caller?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
    let released = false;
    return {
      options: { signal: controller.signal },
      assertActive: () => {
        if (timedOut) throw new HostModuleError('HOST_MODULE_OPERATION_TIMEOUT');
        if (controller.signal.aborted) throw abortError();
      },
      release: () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        caller?.removeEventListener('abort', onAbort);
      },
    };
  }

  async #withExecution<T>(
    options: RemoteHostModuleRequestOptions | undefined,
    operation: (scope: RunScope) => Promise<T>,
  ): Promise<T> {
    const scope = this.#beginExecution(options);
    try {
      return await operation(scope);
    } finally {
      scope.release();
    }
  }

  async #authorize(
    request: HostModuleTransitionRequest,
    signal: AbortSignal | undefined,
  ): Promise<LocalApproval> {
    const local = this.#catalog.resolve(request.moduleId, request.version);
    if (!local) {
      return {
        approved: false,
        errorCode: 'HOST_MODULE_NOT_FOUND',
        approvalRef: 'HOST_MODULE_NOT_FOUND',
      };
    }
    if (!this.#approvalPort) {
      return {
        approved: false,
        errorCode: 'HOST_MODULE_APPROVAL_UNAVAILABLE',
        approvalRef: 'HOST_MODULE_APPROVAL_UNAVAILABLE',
      };
    }
    let rawDecision: unknown;
    try {
      rawDecision = await this.#approvalPort.authorize(request, {
        descriptor: local.descriptor,
        ...(signal ? { signal } : {}),
      });
    } catch {
      throwIfAborted(signal);
      return {
        approved: false,
        errorCode: 'HOST_MODULE_APPROVAL_FAILED',
        approvalRef: 'HOST_MODULE_APPROVAL_FAILED',
      };
    }
    throwIfAborted(signal);
    let approved: unknown;
    let reason: unknown;
    let approvalRef: unknown;
    try {
      if (typeof rawDecision !== 'object' || rawDecision === null) {
        return {
          approved: false,
          errorCode: 'HOST_MODULE_APPROVAL_DENIED',
          approvalRef: 'HOST_MODULE_APPROVAL_DENIED',
        };
      }
      approved = (rawDecision as { approved?: unknown }).approved;
      reason = (rawDecision as { reasonCode?: unknown }).reasonCode;
      approvalRef = (rawDecision as { approvalRef?: unknown }).approvalRef;
    } catch {
      return {
        approved: false,
        errorCode: 'HOST_MODULE_APPROVAL_FAILED',
        approvalRef: 'HOST_MODULE_APPROVAL_FAILED',
      };
    }
    if (approved !== true) {
      const reasonCode = safeHostModuleCode(reason, 'HOST_MODULE_APPROVAL_DENIED');
      return {
        approved: false,
        errorCode: reasonCode,
        approvalRef: reasonCode,
      };
    }
    if (approvalRef === undefined || approvalRef === '') {
      return {
        approved: true,
        errorCode: '',
        approvalRef: derivedApprovalRef(request.transitionId),
      };
    }
    if (!validSingleLineText(approvalRef, 160)) {
      return {
        approved: false,
        errorCode: 'HOST_MODULE_APPROVAL_FAILED',
        approvalRef: 'HOST_MODULE_APPROVAL_FAILED',
      };
    }
    return { approved: true, errorCode: '', approvalRef };
  }

  async #latest(
    record: HostModuleControlTransitionRecord,
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleControlTransitionRecord> {
    return this.#client.getTransition(record.transitionId, options);
  }

  async #claimForExecution(
    record: HostModuleControlTransitionRecord,
    scope: RunScope,
  ): Promise<OwnedClaim | UnownedClaim> {
    try {
      const claimed = await this.#client.claimTransition(
        record.transitionId,
        this.#hostId,
        this.#leaseSeconds,
        scope.options,
      );
      if (claimed.status !== 'claimed') {
        return { acquired: false, receipt: toReceipt(claimed) };
      }
      if (
        typeof claimed.fencingToken !== 'number' ||
        !Number.isSafeInteger(claimed.fencingToken) ||
        claimed.fencingToken < 1
      ) {
        return {
          acquired: false,
          receipt: createReceipt(
            record as unknown as HostModuleTransitionRequest,
            'reconciliation_required',
            {
              errorCode: 'HOST_MODULE_RESULT_REPORT_FAILED',
            },
          ),
        };
      }
      return { acquired: true, record: claimed };
    } catch (error) {
      const code = domainRejection(error);
      if (!code) {
        scope.assertActive();
        throw error;
      }
      let latest: HostModuleControlTransitionRecord;
      try {
        latest = await this.#latest(record, scope.options);
      } catch {
        scope.assertActive();
        return {
          acquired: false,
          receipt: createReceipt(
            record as unknown as HostModuleTransitionRequest,
            'reconciliation_required',
            { errorCode: 'HOST_MODULE_RESULT_REPORT_FAILED' },
          ),
        };
      }
      // Terminal state wins. Otherwise return the real in-progress state
      // (pending/approved), never a fabricated terminal failed receipt.
      return { acquired: false, receipt: toReceipt(latest) };
    }
  }

  async #closeBeforeExecution(
    request: HostModuleTransitionRequest,
    record: HostModuleControlTransitionRecord,
    errorCode: string,
    approvalRef: string,
    scope: RunScope,
  ): Promise<HostModuleTransitionReceipt> {
    if (record.status === 'rejected' || record.status === 'applied' || record.status === 'failed') {
      return toReceipt(record);
    }
    if (record.status === 'pending_approval') {
      let closed: HostModuleControlTransitionRecord;
      try {
        closed = await this.#client.approveTransition(
          record.transitionId,
          false,
          safeHostModuleCode(approvalRef, 'HOST_MODULE_APPROVAL_DENIED'),
          scope.options,
        );
      } catch (error) {
        scope.assertActive();
        if (!domainRejection(error)) throw error;
        try {
          closed = await this.#latest(record, scope.options);
        } catch {
          return createReceipt(request, 'reconciliation_required', {
            errorCode: 'HOST_MODULE_RESULT_REPORT_FAILED',
          });
        }
        if (closed.status === 'pending_approval') {
          return createReceipt(request, 'reconciliation_required', {
            errorCode: 'HOST_MODULE_RESULT_REPORT_FAILED',
          });
        }
      }
      return toReceipt(closed);
    }
    if (record.status !== 'approved' && !(record.status === 'claimed' && leaseExpired(record))) {
      // A live lease belongs to another executor. Never complete its claim.
      return toReceipt(record);
    }
    const claim = await this.#claimForExecution(record, scope);
    if (!claim.acquired) return claim.receipt;
    return this.#reportFailed(
      request,
      claim.record,
      {
        generation: 0,
        errorCode: safeHostModuleCode(errorCode, 'HOST_MODULE_TRANSITION_FAILED'),
      },
      undefined,
    );
  }

  async #reportFailed(
    request: HostModuleTransitionRequest,
    claimed: HostModuleControlTransitionRecord,
    failure: {
      readonly generation: number;
      readonly observedState?: RuntimeModuleState;
      readonly errorCode: string;
    },
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleTransitionReceipt> {
    const token = claimed.fencingToken;
    if (typeof token !== 'number' || !Number.isSafeInteger(token) || token < 1) {
      return createReceipt(request, 'reconciliation_required', {
        generation: failure.generation,
        ...(failure.observedState ? { observedState: failure.observedState } : {}),
        errorCode: 'HOST_MODULE_RESULT_REPORT_FAILED',
      });
    }
    try {
      const failed = await this.#client.completeTransition(
        claimed.transitionId,
        {
          hostId: this.#hostId,
          fencingToken: token,
          outcome: 'failed',
          generation: failure.generation,
          ...(failure.observedState ? { observedState: failure.observedState } : {}),
          errorCode: safeHostModuleCode(failure.errorCode, 'HOST_MODULE_TRANSITION_FAILED'),
        },
        options,
      );
      return toReceipt(failed);
    } catch (error) {
      let latest: HostModuleControlTransitionRecord;
      try {
        latest = await this.#latest(claimed, options);
      } catch {
        return createReceipt(request, 'reconciliation_required', {
          generation: failure.generation,
          ...(failure.observedState ? { observedState: failure.observedState } : {}),
          errorCode: 'HOST_MODULE_RESULT_REPORT_FAILED',
        });
      }
      if (
        latest.status === 'failed' ||
        latest.status === 'applied' ||
        latest.status === 'rejected'
      ) {
        return toReceipt(latest);
      }
      // The old claim lost its lease. The transition can still complete under
      // another fencing token, so the locally known failure is not terminal.
      return createReceipt(request, 'reconciliation_required', {
        generation: failure.generation,
        ...(failure.observedState ? { observedState: failure.observedState } : {}),
        errorCode: safeHostModuleCode(
          domainRejection(error) ?? failure.errorCode,
          'HOST_MODULE_RESULT_REPORT_FAILED',
        ),
      });
    }
  }

  #matchesTarget(
    request: HostModuleTransitionRequest,
    active: RuntimeModuleSnapshot | undefined,
  ): active is RuntimeModuleSnapshot | undefined {
    if (request.action === 'deactivate') return active === undefined;
    return active?.state === 'active' && active.version === request.version;
  }

  #syntheticSnapshot(
    request: HostModuleTransitionRequest,
    local: NonNullable<ReturnType<HostModuleCatalog['resolve']>>,
    active: RuntimeModuleSnapshot | undefined,
  ): RuntimeModuleSnapshot {
    const generation = this.#runtime.reserveGeneration(request.moduleId);
    if (request.action === 'deactivate') {
      return Object.freeze({
        id: request.moduleId,
        version: request.version,
        generation,
        state: 'disposed',
        replaceable: local.descriptor.replaceable,
      });
    }
    return Object.freeze({
      id: request.moduleId,
      version: request.version,
      generation,
      state: 'active',
      replaceable: active?.replaceable ?? local.descriptor.replaceable,
    });
  }

  async #advance(
    request: HostModuleTransitionRequest,
    initial: HostModuleControlTransitionRecord,
    options?: RemoteHostModuleRequestOptions,
  ): Promise<HostModuleTransitionReceipt> {
    let record = initial;
    if (record.status === 'rejected' || record.status === 'applied' || record.status === 'failed') {
      return toReceipt(record);
    }
    if (record.status === 'claimed' && !leaseExpired(record)) {
      // The lease belongs to an executor whose claim is still live. Do not
      // authorize, reclaim, or report on its behalf.
      return toReceipt(record);
    }
    const binding = await this.#catalogBinding(request, options);
    if (binding !== 'matched') {
      const code = binding === 'missing' ? 'HOST_MODULE_NOT_FOUND' : 'HOST_MODULE_CATALOG_MISMATCH';
      return this.#withExecution(options, (scope) =>
        this.#closeBeforeExecution(request, record, code, code, scope),
      );
    }
    const local = this.#catalog.resolve(request.moduleId, request.version);
    if (!local) {
      return this.#withExecution(options, (scope) =>
        this.#closeBeforeExecution(
          request,
          record,
          'HOST_MODULE_NOT_FOUND',
          'HOST_MODULE_NOT_FOUND',
          scope,
        ),
      );
    }
    if (request.action === 'deactivate') {
      const active = this.#runtime.inspect(request.moduleId);
      if (active && active.version !== request.version) {
        return this.#withExecution(options, (scope) =>
          this.#closeBeforeExecution(
            request,
            record,
            'HOST_MODULE_VERSION_MISMATCH',
            'HOST_MODULE_VERSION_MISMATCH',
            scope,
          ),
        );
      }
    }
    // Approval is outside the execution timeout and receives only the caller's
    // cancellation signal. An aborted approval leaves a pending record intact.
    throwIfAborted(options?.signal);
    const decision = await this.#authorize(request, options?.signal);
    throwIfAborted(options?.signal);
    return this.#withExecution(options, async (scope) => {
      scope.assertActive();
      if (!decision.approved) {
        return this.#closeBeforeExecution(
          request,
          record,
          decision.errorCode,
          decision.approvalRef,
          scope,
        );
      }
      if (record.status === 'pending_approval') {
        try {
          record = await this.#client.approveTransition(
            record.transitionId,
            true,
            decision.approvalRef,
            scope.options,
          );
        } catch (error) {
          scope.assertActive();
          const code = domainRejection(error);
          if (!code) throw error;
          try {
            const latest = await this.#latest(record, scope.options);
            return toReceipt(latest);
          } catch {
            scope.assertActive();
            return createReceipt(request, 'reconciliation_required', {
              errorCode: 'HOST_MODULE_RESULT_REPORT_FAILED',
            });
          }
        }
      }
      if (record.status === 'rejected') return toReceipt(record);
      if (record.status === 'claimed' && !leaseExpired(record)) return toReceipt(record);

      let claimedRecord: HostModuleControlTransitionRecord;
      if (record.status === 'approved' || record.status === 'claimed') {
        const claim = await this.#claimForExecution(record, scope);
        if (!claim.acquired) return claim.receipt;
        claimedRecord = claim.record;
      } else {
        return toReceipt(record);
      }

      scope.assertActive();
      let desiredFloor = 0;
      try {
        const desired = await this.#client.desiredState(scope.options);
        const recordForModule = desired.find(
          (entry) => entry.hostId === this.#hostId && entry.moduleId === request.moduleId,
        );
        desiredFloor = recordForModule?.generation ?? 0;
        this.#runtime.ensureGenerationFloor(request.moduleId, desiredFloor);
      } catch (error) {
        scope.assertActive();
        throw error;
      }

      const before = this.#runtime.inspect(request.moduleId);
      if (this.#matchesTarget(request, before)) {
        const snapshot = this.#syntheticSnapshot(request, local, before);
        scope.release();
        return this.#reportApplied(request, claimedRecord, snapshot);
      }

      let snapshot: RuntimeModuleSnapshot | undefined;
      let failedGeneration = desiredFloor;
      let failedObserved: RuntimeModuleState | undefined;
      let failedCode: string | undefined;
      let attempted = false;
      try {
        scope.assertActive();
        attempted = true;
        if (request.action === 'activate') {
          snapshot = await this.#runtime.activate(local.module);
        } else if (request.action === 'replace') {
          const result = await this.#runtime.replace(request.moduleId, local.module);
          if (result.outcome === 'replaced') {
            snapshot = result.module;
          } else {
            failedGeneration = result.module.generation;
            failedObserved = result.module.state;
            failedCode = result.errorCode ?? 'HOST_MODULE_REPLACE_FAILED';
          }
        } else {
          snapshot = await this.#runtime.deactivate(request.moduleId);
        }
      } catch (error) {
        failedCode = runtimeErrorCode(error, 'HOST_MODULE_RUNTIME_FAILED');
      }
      // The mutation attempt crossed the commit boundary. Reporting must not be
      // cancelled by a workflow timeout or caller abort.
      scope.release();
      if (!snapshot) {
        const current = this.#runtime.inspect(request.moduleId);
        if (this.#matchesTarget(request, current)) {
          snapshot = this.#syntheticSnapshot(request, local, current);
        }
      }
      if (!snapshot) {
        return this.#reportFailed(request, claimedRecord, {
          generation: attempted ? failedGeneration : 0,
          ...(failedObserved ? { observedState: failedObserved } : {}),
          errorCode: failedCode ?? 'HOST_MODULE_RUNTIME_FAILED',
        });
      }
      return this.#reportApplied(request, claimedRecord, snapshot);
    });
  }

  async #reportApplied(
    request: HostModuleTransitionRequest,
    claimed: HostModuleControlTransitionRecord,
    snapshot: RuntimeModuleSnapshot,
  ): Promise<HostModuleTransitionReceipt> {
    try {
      const applied = await this.#client.completeTransition(
        claimed.transitionId,
        {
          hostId: this.#hostId,
          fencingToken: claimed.fencingToken ?? 0,
          outcome: 'applied',
          generation: snapshot.generation,
          observedState: snapshot.state,
        },
        undefined,
      );
      return toReceipt(applied);
    } catch (error) {
      let latest: HostModuleControlTransitionRecord | undefined;
      try {
        latest = await this.#latest(claimed, undefined);
      } catch {
        latest = undefined;
      }
      if (latest?.status === 'applied') return toReceipt(latest);
      return createReceipt(request, 'reconciliation_required', {
        generation: snapshot.generation,
        observedState: snapshot.state,
        errorCode:
          domainRejection(error) ??
          (latest ? 'HOST_MODULE_RESULT_REPORT_FAILED' : 'HOST_MODULE_RESULT_REPORT_FAILED'),
      });
    }
  }

  async dispose(): Promise<void> {
    await this.#runtime.dispose();
  }
}

export { HostModuleError };
