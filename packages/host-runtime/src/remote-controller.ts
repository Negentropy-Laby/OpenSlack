import {
  HostModuleControlClientError,
  type HostModuleControlClient,
  type HostModuleControlTransitionRecord,
} from './control-client.js';
import type { HostModuleCatalog, HostModuleDescriptor } from './module-catalog.js';
import type { HostRuntime, RuntimeModuleSnapshot, RuntimeModuleState } from './runtime.js';
import {
  HostModuleError,
  HOST_MODULE_TRANSITION_RECEIPT_SCHEMA,
  createReceipt,
  normalizeTransitionRequest,
  type HostModuleApprovalPort,
  type HostModuleDesiredRecord,
  type HostModuleTransitionReceipt,
  type HostModuleTransitionRequest,
} from './transition-contract.js';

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
    ...(record.updatedAt ? { appliedAt: record.updatedAt } : {}),
  });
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
    const hostId = options.hostId ?? 'local';
    const leaseSeconds = options.leaseSeconds ?? 60;
    if (hostId.length === 0 || hostId.length > 160) {
      throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
    }
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 5 || leaseSeconds > 3600) {
      throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
    }
    this.#hostId = hostId;
    this.#leaseSeconds = leaseSeconds;
  }

  async listModules(): Promise<readonly HostModuleDescriptor[]> {
    return this.#client.listCatalog();
  }

  async inspectModule(moduleId: string, version?: string): Promise<RemoteHostModuleInspection> {
    const descriptors = await this.#client.listCatalog();
    const descriptor = version
      ? descriptors.find((entry) => entry.id === moduleId && entry.version === version)
      : descriptors.find((entry) => entry.id === moduleId);
    const active = this.#runtime.inspect(moduleId);
    const desired = (await this.#client.desiredState())
      .filter((entry) => entry.hostId === this.#hostId && entry.moduleId === moduleId)
      .map((entry) => ({
        version: entry.version,
        state: entry.state,
        transitionId: entry.transitionId,
        updatedAt: entry.updatedAt,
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
  ): Promise<HostModuleTransitionReceipt> {
    const request = normalizeTransitionRequest(input);
    const local = this.#catalog.resolve(request.moduleId, request.version);
    if (!local) {
      return createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_NOT_FOUND' });
    }
    const remoteCatalog = await this.#client.listCatalog();
    const remote = remoteCatalog.find(
      (entry) => entry.id === request.moduleId && entry.version === request.version,
    );
    if (!remote) {
      return createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_NOT_FOUND' });
    }
    if (remote.digest !== local.descriptor.digest) {
      return createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_CATALOG_MISMATCH' });
    }
    const created = await this.#client.createTransition({
      ...request,
      hostId: this.#hostId,
    });
    return this.#advance(request, created);
  }

  async consumePendingTransitions(): Promise<readonly HostModuleTransitionReceipt[]> {
    const pending = await this.#client.pendingTransitions(this.#hostId);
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
      receipts.push(await this.#advance(request, record));
    }
    return Object.freeze(receipts);
  }

  async #advance(
    request: HostModuleTransitionRequest,
    initial: HostModuleControlTransitionRecord,
  ): Promise<HostModuleTransitionReceipt> {
    let record = initial;
    if (record.status === 'pending_approval') {
      if (!this.#approvalPort) {
        record = await this.#client
          .approveTransition(record.transitionId, false, 'HOST_MODULE_APPROVAL_UNAVAILABLE')
          .catch(() => record);
        return createReceipt(request, 'rejected', {
          errorCode: 'HOST_MODULE_APPROVAL_UNAVAILABLE',
        });
      }
      let decision;
      try {
        const local = this.#catalog.resolve(request.moduleId, request.version);
        if (!local) {
          record = await this.#client.approveTransition(
            record.transitionId,
            false,
            'HOST_MODULE_NOT_FOUND',
          );
          return toReceipt(record);
        }
        decision = await this.#approvalPort.authorize(request, { descriptor: local.descriptor });
      } catch {
        record = await this.#client
          .approveTransition(record.transitionId, false, 'HOST_MODULE_APPROVAL_FAILED')
          .catch(() => record);
        return createReceipt(request, 'rejected', { errorCode: 'HOST_MODULE_APPROVAL_FAILED' });
      }
      if (!decision.approved) {
        record = await this.#client.approveTransition(
          record.transitionId,
          false,
          decision.reasonCode ?? 'HOST_MODULE_APPROVAL_DENIED',
        );
        return toReceipt(record);
      }
      record = await this.#client.approveTransition(
        record.transitionId,
        true,
        decision.approvalRef ?? `approval:${record.transitionId}`,
      );
    }
    if (record.status === 'rejected') return toReceipt(record);
    if (record.status === 'approved' || record.status === 'claimed') {
      try {
        record = await this.#client.claimTransition(
          record.transitionId,
          this.#hostId,
          this.#leaseSeconds,
        );
      } catch (error) {
        if (
          error instanceof HostModuleControlClientError &&
          error.code === 'HOST_MODULE_INVALID_STATE'
        ) {
          return toReceipt(await this.#latest(record));
        }
        throw error;
      }
    }
    if (record.status !== 'claimed') return toReceipt(record);
    const local = this.#catalog.resolve(request.moduleId, request.version);
    if (!local) {
      record = await this.#client.completeTransition(record.transitionId, {
        hostId: this.#hostId,
        fencingToken: record.fencingToken ?? 0,
        outcome: 'failed',
        generation: 0,
        errorCode: 'HOST_MODULE_NOT_FOUND',
      });
      return toReceipt(record);
    }
    try {
      let snapshot: RuntimeModuleSnapshot;
      if (request.action === 'activate') {
        snapshot = await this.#runtime.activate(local.module);
      } else if (request.action === 'replace') {
        const result = await this.#runtime.replace(request.moduleId, local.module);
        if (result.outcome !== 'replaced') {
          record = await this.#client.completeTransition(record.transitionId, {
            hostId: this.#hostId,
            fencingToken: record.fencingToken ?? 0,
            outcome: 'failed',
            generation: result.module.generation,
            observedState: result.module.state,
            errorCode: result.errorCode ?? 'HOST_MODULE_REPLACE_FAILED',
          });
          return toReceipt(record);
        }
        snapshot = result.module;
      } else {
        snapshot = await this.#runtime.deactivate(request.moduleId);
      }
      record = await this.#client.completeTransition(record.transitionId, {
        hostId: this.#hostId,
        fencingToken: record.fencingToken ?? 0,
        outcome: 'applied',
        generation: snapshot.generation,
        observedState: snapshot.state,
      });
      return toReceipt(record);
    } catch (error) {
      record = await this.#client.completeTransition(record.transitionId, {
        hostId: this.#hostId,
        fencingToken: record.fencingToken ?? 0,
        outcome: 'failed',
        generation: 0,
        errorCode: runtimeErrorCode(error, 'HOST_MODULE_RUNTIME_FAILED'),
      });
      return toReceipt(record);
    }
  }

  async dispose(): Promise<void> {
    await this.#runtime.dispose();
  }

  async #latest(
    record: HostModuleControlTransitionRecord,
  ): Promise<HostModuleControlTransitionRecord> {
    try {
      return await this.#client.getTransition(record.transitionId);
    } catch {
      return record;
    }
  }
}

export { HostModuleError };
