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

function runtimeErrorCode(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,95}$/u.test(code)) return code;
  }
  return fallback;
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
  return Object.freeze({
    schema: HOST_MODULE_TRANSITION_RECEIPT_SCHEMA,
    transitionId: record.transitionId,
    moduleId: record.moduleId,
    version: record.version,
    action: record.action,
    outcome: receiptOutcome(record),
    ...(record.generation !== undefined ? { generation: record.generation } : {}),
    ...(record.observedState && MODULE_STATES.has(record.observedState as RuntimeModuleState)
      ? { observedState: record.observedState as RuntimeModuleState }
      : {}),
    ...(record.errorCode ? { errorCode: record.errorCode } : {}),
    ...(record.workflowRunId ? { workflowRunId: record.workflowRunId } : {}),
    ...(record.workflowStepId ? { workflowStepId: record.workflowStepId } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.updatedAt ? { appliedAt: record.updatedAt } : {}),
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

interface LocalApproval {
  readonly approved: boolean;
  readonly errorCode: string;
  readonly approvalRef: string;
}

function domainRejection(error: unknown): string | undefined {
  if (!(error instanceof HostModuleControlClientError)) return undefined;
  if (error.status !== 400 && error.status !== 404 && error.status !== 409) return undefined;
  return safeHostModuleCode(error.code, 'HOST_MODULE_REQUEST_INVALID');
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
    requestOptions?: HostModuleControlRequestOptions,
  ): Promise<HostModuleTransitionReceipt> {
    const request = normalizeTransitionRequest(input);
    if (!this.#catalog.resolve(request.moduleId, request.version)) {
      return createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_NOT_FOUND' });
    }
    const binding = await this.#catalogBinding(request, requestOptions);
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
        requestOptions,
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
    options?: HostModuleControlRequestOptions,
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
      receipts.push(await this.#advance(request, record, options));
    }
    return Object.freeze(receipts);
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

  async #authorize(
    request: HostModuleTransitionRequest,
    options?: HostModuleControlRequestOptions,
  ): Promise<LocalApproval> {
    void options;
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
      });
    } catch {
      return {
        approved: false,
        errorCode: 'HOST_MODULE_APPROVAL_FAILED',
        approvalRef: 'HOST_MODULE_APPROVAL_FAILED',
      };
    }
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

  async #closeBeforeExecution(
    request: HostModuleTransitionRequest,
    record: HostModuleControlTransitionRecord,
    errorCode: string,
    approvalRef: string,
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleTransitionReceipt> {
    if (record.status === 'pending_approval') {
      try {
        await this.#client.approveTransition(record.transitionId, false, approvalRef, options);
      } catch (error) {
        if (!domainRejection(error)) throw error;
      }
      return createReceipt(request, 'rejected', { errorCode });
    }
    if (record.status === 'claimed') {
      return this.#reportFailed(request, record, { generation: 0, errorCode }, options);
    }
    if (record.status === 'rejected' || record.status === 'applied' || record.status === 'failed') {
      return toReceipt(record);
    }
    return createReceipt(request, 'rejected', { errorCode });
  }

  async #reportFailed(
    request: HostModuleTransitionRequest,
    record: HostModuleControlTransitionRecord,
    failure: {
      readonly generation: number;
      readonly observedState?: RuntimeModuleState;
      readonly errorCode: string;
    },
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleTransitionReceipt> {
    try {
      const failed = await this.#client.completeTransition(
        record.transitionId,
        {
          hostId: this.#hostId,
          fencingToken: record.fencingToken ?? 0,
          outcome: 'failed',
          generation: failure.generation,
          ...(failure.observedState ? { observedState: failure.observedState } : {}),
          errorCode: safeHostModuleCode(failure.errorCode, 'HOST_MODULE_TRANSITION_FAILED'),
        },
        options,
      );
      return toReceipt(failed);
    } catch (error) {
      const latest = await this.#latest(record, options);
      if (latest.status === 'failed' || latest.status === 'applied') return toReceipt(latest);
      if (domainRejection(error)) {
        return createReceipt(request, 'failed', {
          generation: failure.generation,
          ...(failure.observedState ? { observedState: failure.observedState } : {}),
          errorCode: failure.errorCode,
        });
      }
      return createReceipt(request, 'reconciliation_required', {
        generation: failure.generation,
        ...(failure.observedState ? { observedState: failure.observedState } : {}),
        errorCode: 'HOST_MODULE_RESULT_REPORT_FAILED',
      });
    }
  }

  async #advance(
    request: HostModuleTransitionRequest,
    initial: HostModuleControlTransitionRecord,
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleTransitionReceipt> {
    let record = initial;
    if (record.status === 'rejected' || record.status === 'applied' || record.status === 'failed') {
      return toReceipt(record);
    }
    const binding = await this.#catalogBinding(request, options);
    if (binding !== 'matched') {
      const code = binding === 'missing' ? 'HOST_MODULE_NOT_FOUND' : 'HOST_MODULE_CATALOG_MISMATCH';
      return this.#closeBeforeExecution(request, record, code, code, options);
    }
    const local = this.#catalog.resolve(request.moduleId, request.version);
    if (!local) {
      return this.#closeBeforeExecution(
        request,
        record,
        'HOST_MODULE_NOT_FOUND',
        'HOST_MODULE_NOT_FOUND',
        options,
      );
    }
    if (request.action === 'deactivate') {
      const active = this.#runtime.inspect(request.moduleId);
      if (active && active.version !== request.version) {
        return this.#closeBeforeExecution(
          request,
          record,
          'HOST_MODULE_VERSION_MISMATCH',
          'HOST_MODULE_VERSION_MISMATCH',
          options,
        );
      }
    }
    const decision = await this.#authorize(request, options);
    if (!decision.approved) {
      return this.#closeBeforeExecution(
        request,
        record,
        decision.errorCode,
        decision.approvalRef,
        options,
      );
    }
    if (record.status === 'pending_approval') {
      try {
        record = await this.#client.approveTransition(
          record.transitionId,
          true,
          decision.approvalRef,
          options,
        );
      } catch (error) {
        const code = domainRejection(error);
        if (code) return createReceipt(request, 'rejected', { errorCode: code });
        throw error;
      }
    }
    if (record.status === 'rejected')
      return createReceipt(request, 'rejected', {
        errorCode: safeHostModuleCode(record.errorCode, 'HOST_MODULE_APPROVAL_DENIED'),
      });
    if (record.status === 'approved' || record.status === 'claimed') {
      try {
        record = await this.#client.claimTransition(
          record.transitionId,
          this.#hostId,
          this.#leaseSeconds,
          options,
        );
      } catch (error) {
        const latest = await this.#latest(record, options);
        if (
          latest.status === 'applied' ||
          latest.status === 'failed' ||
          latest.status === 'rejected'
        ) {
          return toReceipt(latest);
        }
        const code = domainRejection(error);
        if (code) return createReceipt(request, 'failed', { errorCode: code });
        throw error;
      }
    }
    if (record.status !== 'claimed') return toReceipt(record);
    let snapshot: RuntimeModuleSnapshot;
    try {
      if (request.action === 'activate') {
        snapshot = await this.#runtime.activate(local.module);
      } else if (request.action === 'replace') {
        const result = await this.#runtime.replace(request.moduleId, local.module);
        if (result.outcome !== 'replaced') {
          return this.#reportFailed(
            request,
            record,
            {
              generation: result.module.generation,
              observedState: result.module.state,
              errorCode: result.errorCode ?? 'HOST_MODULE_REPLACE_FAILED',
            },
            options,
          );
        }
        snapshot = result.module;
      } else {
        snapshot = await this.#runtime.deactivate(request.moduleId);
      }
    } catch (error) {
      return this.#reportFailed(
        request,
        record,
        {
          generation: 0,
          errorCode: runtimeErrorCode(error, 'HOST_MODULE_RUNTIME_FAILED'),
        },
        options,
      );
    }
    try {
      record = await this.#client.completeTransition(
        record.transitionId,
        {
          hostId: this.#hostId,
          fencingToken: record.fencingToken ?? 0,
          outcome: 'applied',
          generation: snapshot.generation,
          observedState: snapshot.state,
        },
        options,
      );
      return toReceipt(record);
    } catch (error) {
      const latest = await this.#latest(record, options);
      if (latest.status === 'applied') return toReceipt(latest);
      const domain = domainRejection(error);
      return createReceipt(request, 'reconciliation_required', {
        generation: snapshot.generation,
        observedState: snapshot.state,
        errorCode: domain ?? 'HOST_MODULE_RESULT_REPORT_FAILED',
      });
    }
  }

  async dispose(): Promise<void> {
    await this.#runtime.dispose();
  }

  async #latest(
    record: HostModuleControlTransitionRecord,
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleControlTransitionRecord> {
    try {
      return await this.#client.getTransition(record.transitionId, options);
    } catch {
      return record;
    }
  }
}

export { HostModuleError };
