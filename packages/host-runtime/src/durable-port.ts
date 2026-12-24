import type { HostModuleStateStore } from './state-store.js';
import {
  createReceipt,
  normalizeTransitionRequest,
  sameTransition,
  type HostModuleDesiredRecord,
  type HostModuleTransitionReceipt,
} from './transition-contract.js';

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

  async inspectModule(input: {
    readonly moduleId: string;
    readonly version?: string;
  }): Promise<HostModuleWorkerInspection> {
    const state = await this.#store.readDesiredState();
    const desired = state?.records[input.moduleId];
    return Object.freeze({
      moduleId: input.moduleId,
      ...(desired ? { desired } : {}),
    });
  }

  async requestTransition(request: unknown): Promise<HostModuleTransitionReceipt> {
    const normalized = normalizeTransitionRequest(request);
    const existing = await this.#store.readReceipt(normalized.transitionId);
    if (existing) {
      if (!sameTransition(normalized, existing)) {
        throw new Error('HOST_MODULE_TRANSITION_CONFLICT');
      }
      if (existing.outcome !== 'pending') return existing;
      return existing;
    }
    const pending = createReceipt(normalized, 'pending');
    await this.#store.writeIntent(normalized);
    await this.#store.writeReceipt(pending);
    return pending;
  }
}
