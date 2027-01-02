import type { HostModuleStateStore } from './state-store.js';
import {
  HostModuleError,
  createReceipt,
  normalizeTransitionRequest,
  sameTransition,
  type HostModuleDesiredRecord,
  type HostModuleTransitionReceipt,
} from './transition-contract.js';

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error('HOST_MODULE_OPERATION_ABORTED');
    error.name = 'AbortError';
    throw error;
  }
}

export interface HostModuleWorkerInspection {
  readonly moduleId: string;
  readonly desired?: HostModuleDesiredRecord;
}

/**
 * Worker-side transport for hosts that cannot call HostRuntime in-process.
 * It only writes bounded intents and reads receipts/desired state; the host
 * controller owns all approvals and module mutations.
 */
export class DurableHostModuleTransitionPort {
  readonly #store: HostModuleStateStore;

  constructor(options: { readonly store: HostModuleStateStore }) {
    this.#store = options.store;
  }

  async inspectModule(
    input: {
      readonly moduleId: string;
      readonly version?: string;
    },
    options?: { readonly signal?: AbortSignal },
  ): Promise<HostModuleWorkerInspection> {
    throwIfAborted(options?.signal);
    const state = await this.#store.readDesiredState();
    throwIfAborted(options?.signal);
    const desired =
      state && Object.hasOwn(state.records, input.moduleId)
        ? state.records[input.moduleId]
        : undefined;
    return Object.freeze({
      moduleId: input.moduleId,
      ...(desired ? { desired } : {}),
    });
  }

  async requestTransition(
    request: unknown,
    options?: { readonly signal?: AbortSignal; readonly executionTimeoutMs?: number },
  ): Promise<HostModuleTransitionReceipt> {
    throwIfAborted(options?.signal);
    if (
      options?.executionTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.executionTimeoutMs) ||
        options.executionTimeoutMs < 1 ||
        options.executionTimeoutMs > 2_147_483_647)
    ) {
      throw new Error('HOST_MODULE_REQUEST_INVALID');
    }
    const deadline =
      options?.executionTimeoutMs === undefined
        ? undefined
        : Date.now() + options.executionTimeoutMs;
    const checkBudget = () => {
      throwIfAborted(options?.signal);
      if (deadline !== undefined && Date.now() > deadline) {
        throw new HostModuleError('HOST_MODULE_OPERATION_TIMEOUT');
      }
    };
    const normalized = normalizeTransitionRequest(request);
    const existing = await this.#store.readReceipt(normalized.transitionId);
    checkBudget();
    if (existing) {
      if (!sameTransition(normalized, existing)) {
        throw new Error('HOST_MODULE_TRANSITION_CONFLICT');
      }
      return existing;
    }
    checkBudget();
    const intentCreated = await this.#store.writeIntentIfAbsent(normalized);
    if (!intentCreated) {
      const existingIntent = await this.#store.readIntent(normalized.transitionId);
      if (
        !existingIntent ||
        !sameTransition(normalized, createReceipt(existingIntent, 'pending'))
      ) {
        throw new Error('HOST_MODULE_TRANSITION_CONFLICT');
      }
    }
    // The durable intent write is the acceptance commit point. A deadline
    // expiring while it settles must not report failure after the host may
    // already observe and apply the intent.
    const pending = createReceipt(normalized, 'pending');
    const reservation = await this.#store.writeReceiptIfAbsent(pending);
    if (!sameTransition(normalized, reservation.receipt)) {
      throw new Error('HOST_MODULE_TRANSITION_CONFLICT');
    }
    return reservation.receipt;
  }
}
