import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  createActionRegistry,
  createConversationStoreBinding,
  createLLMPlannerProviderRegistry,
  listRegisteredActions,
  type ActionRegistryPort,
  type ConversationStoreAdapter,
  type ConversationStoreBindingPort,
  type LLMPlannerProvider,
  type LLMPlannerProviderRegistryPort,
} from '@openslack/operator';
import type { HostPlanStep, HostPolicyPort } from '@openslack/plugin-api';
import { HostRuntime, type HostRuntimeMode } from '@openslack/host-runtime';
import {
  lockPathForWorkspace,
  PluginHost,
  type ReviewedBundledPluginRegistration,
} from '@openslack/plugin-host';

import { createCollaborationConversationAdapter } from './conversation-adapter.js';
import { createOperatorActionTargetCatalog } from './operator-action-adapter.js';
import {
  createPluginActionRunner,
  type ActivationEvidenceResolver,
  type PluginActionRunnerPort,
} from './plugin-action-runner.js';
import { createUnconfiguredPluginPolicy } from './plugin-policy.js';

export interface OperatorApplicationContext {
  readonly actionRegistry: ActionRegistryPort;
  readonly llmProviderRegistry: LLMPlannerProviderRegistryPort;
  readonly conversationStore: ConversationStoreBindingPort;
}

export interface OpenSlackCliContext {
  readonly workspaceRoot: string;
  readonly pluginHost: PluginHost;
  readonly pluginActions: PluginActionRunnerPort;
  readonly operator: OperatorApplicationContext;
  readonly hostRuntime?: HostRuntime;
}

export interface OpenSlackCliContextOptions {
  readonly workspaceRoot?: string;
  readonly openslackVersion: string;
  readonly pluginPolicy?: HostPolicyPort<HostPlanStep>;
  readonly llmProviders?: readonly LLMPlannerProvider[];
  readonly conversationStoreAdapter?: ConversationStoreAdapter;
  readonly bundledPlugins?: readonly ReviewedBundledPluginRegistration[];
  readonly resolvePluginActivationEvidence?: ActivationEvidenceResolver;
  /** Host-owned opt-in for the trusted Cordis runtime; defaults to the explicit environment flag. */
  readonly hostRuntime?: HostRuntimeMode;
}

export class HostRuntimeSelectionError extends Error {
  readonly code = 'OPENSLACK_HOST_RUNTIME_INVALID' as const;
  constructor() {
    super('OPENSLACK_HOST_RUNTIME_INVALID');
    this.name = 'HostRuntimeSelectionError';
  }
}

export function isHostRuntimeSelectionError(error: unknown): error is HostRuntimeSelectionError {
  try {
    if (error instanceof HostRuntimeSelectionError) return true;
    if (typeof error !== 'object' || error === null) return false;
    if (!('code' in error)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    if (!descriptor || !('value' in descriptor)) return false;
    return descriptor.value === 'OPENSLACK_HOST_RUNTIME_INVALID';
  } catch {
    return false;
  }
}

/** Explicit host-owned option wins; the environment is consulted only without it. */
export function resolveHostRuntimeMode(
  options: Pick<OpenSlackCliContextOptions, 'hostRuntime'>,
): HostRuntimeMode {
  if (options.hostRuntime !== undefined) {
    if (options.hostRuntime !== 'off' && options.hostRuntime !== 'cordis') {
      throw new HostRuntimeSelectionError();
    }
    return options.hostRuntime;
  }
  const configured = process.env.OPENSLACK_HOST_RUNTIME;
  if (configured === undefined || configured === '' || configured === 'off') return 'off';
  if (configured === 'cordis') return 'cordis';
  throw new HostRuntimeSelectionError();
}

function withHostRuntime(context: OpenSlackCliContext, mode: HostRuntimeMode): OpenSlackCliContext {
  if (mode === 'off') return context;
  const hostRuntime = new HostRuntime({
    services: {
      workspace: Object.freeze({ root: context.workspaceRoot }),
      actionRegistry: context.operator.actionRegistry,
      llmProviderRegistry: context.operator.llmProviderRegistry,
      conversationStore: context.operator.conversationStore,
      pluginHost: context.pluginHost,
    },
  });
  return Object.freeze({ ...context, hostRuntime });
}

function buildOpenSlackCliContextGraph(options: OpenSlackCliContextOptions): OpenSlackCliContext {
  const workspaceRoot = resolve(options.workspaceRoot ?? process.cwd());
  const actionRegistry = createActionRegistry(listRegisteredActions());
  const llmProviderRegistry = createLLMPlannerProviderRegistry(options.llmProviders);
  const conversationStore = createConversationStoreBinding();
  conversationStore.bind(
    options.conversationStoreAdapter ?? createCollaborationConversationAdapter(workspaceRoot),
  );

  const pluginHost = new PluginHost({
    policy: options.pluginPolicy ?? createUnconfiguredPluginPolicy(),
    binding: {
      compositionId: 'openslack.cli',
      openslackVersion: options.openslackVersion,
      gateIds: ['host.read-only', 'host.bundled'],
      targets: createOperatorActionTargetCatalog(actionRegistry),
    },
    bundledPlugins: options.bundledPlugins,
  });
  const pluginActions = createPluginActionRunner({
    host: pluginHost,
    actionRegistry,
    resolveActivationEvidence: options.resolvePluginActivationEvidence,
  });

  return Object.freeze({
    workspaceRoot,
    pluginHost,
    pluginActions,
    operator: Object.freeze({ actionRegistry, llmProviderRegistry, conversationStore }),
  });
}

/** Build one sealed, instance-scoped application graph without workspace plugin loading. */
export function createOpenSlackCliContext(
  options: OpenSlackCliContextOptions,
): OpenSlackCliContext {
  const mode = resolveHostRuntimeMode(options);
  const context = buildOpenSlackCliContextGraph(options);
  context.pluginHost.seal();
  return withHostRuntime(context, mode);
}

/**
 * Build the proof route for locked workspace manifests.
 *
 * Loading is completed before the single host is sealed. The unsealed graph is
 * never returned, and ordinary CLI entrypoints keep the synchronous no-load
 * composition path.
 */
export async function createWorkspacePluginOpenSlackCliContext(
  options: OpenSlackCliContextOptions,
): Promise<OpenSlackCliContext> {
  const mode = resolveHostRuntimeMode(options);
  const context = buildOpenSlackCliContextGraph(options);
  if (existsSync(lockPathForWorkspace(context.workspaceRoot))) {
    await context.pluginHost.loadWorkspacePlugins({ workspaceRoot: context.workspaceRoot });
  }
  context.pluginHost.seal();
  return withHostRuntime(context, mode);
}
