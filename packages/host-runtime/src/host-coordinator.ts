import type { HostModuleControllerRequestOptions, HostModuleController } from './controller.js';
import {
  RemoteHostModuleController,
  type RemoteHostModuleRequestOptions,
} from './remote-controller.js';
import { FileHostModuleStateStore } from './state-store.js';
import type { HostModuleTransitionReceipt } from './transition-contract.js';

export interface HostModuleDrainResult {
  readonly receipts: readonly HostModuleTransitionReceipt[];
  /** True when a nonterminal head intent must be retried before later work. */
  readonly blocked: boolean;
}

export type HostModuleDrainOptions = HostModuleControllerRequestOptions &
  RemoteHostModuleRequestOptions;

function isTerminal(receipt: HostModuleTransitionReceipt): boolean {
  return (
    receipt.outcome === 'applied' || receipt.outcome === 'rejected' || receipt.outcome === 'failed'
  );
}

/**
 * Host-owned coordinator for durable worker intents. CLI and embedded hosts
 * only orchestrate this class; ordering, receipts, deletion and retry policy
 * stay in the host-runtime package.
 */
export class HostModuleHostCoordinator {
  readonly #controller: HostModuleController | RemoteHostModuleController;
  readonly #store: FileHostModuleStateStore;
  readonly #remote: boolean;

  constructor(options: {
    readonly workspaceRoot: string;
    readonly controller: HostModuleController | RemoteHostModuleController;
    readonly store?: FileHostModuleStateStore;
  }) {
    this.#controller = options.controller;
    this.#store =
      options.store ??
      new FileHostModuleStateStore({
        rootDir: options.workspaceRoot,
      });
    this.#remote = options.controller instanceof RemoteHostModuleController;
  }

  async initialize(options?: HostModuleDrainOptions): Promise<HostModuleDrainResult> {
    await this.#controller.reconcile(options);
    return this.consumeOnce(options);
  }

  async consumeOnce(options?: HostModuleDrainOptions): Promise<HostModuleDrainResult> {
    const receipts: HostModuleTransitionReceipt[] = [];
    if (!this.#remote) {
      const localReceipts = await (this.#controller as HostModuleController).consumePendingIntents(
        options,
      );
      receipts.push(...localReceipts);
      return Object.freeze({
        receipts: Object.freeze(receipts),
        blocked: receipts.length > 0 && !isTerminal(receipts[receipts.length - 1]!),
      });
    }
    const remote = this.#controller as RemoteHostModuleController;
    for (const intent of await this.#store.listIntents()) {
      if (options?.signal?.aborted) throw options.signal.reason ?? new Error('aborted');
      const receipt = await remote.requestTransition(intent, options);
      await this.#store.writeReceipt(receipt);
      receipts.push(receipt);
      if (isTerminal(receipt)) {
        await this.#store.deleteIntent(intent.transitionId);
      } else {
        return Object.freeze({
          receipts: Object.freeze(receipts),
          blocked: true,
        });
      }
    }
    const pending = await remote.consumePendingTransitions(options);
    receipts.push(...pending);
    return Object.freeze({
      receipts: Object.freeze(receipts),
      blocked: pending.length > 0 && !isTerminal(pending[pending.length - 1]!),
    });
  }
}
