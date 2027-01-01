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
import {
  FileHostModuleStateStore,
  HostModuleCatalog,
  HostModuleControlClient,
  HostModuleController,
  HostRuntime,
  HostRuntimeError,
  RemoteHostModuleController,
  type HostModuleApprovalPort,
  type HostModuleRegistration,
  type HostRuntimeMode,
  type HostModuleTransitionRequest,
} from '@openslack/host-runtime';
import type { WorkflowHostModulePort } from '@openslack/workflows';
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
  readonly disposeHostRuntime?: () => Promise<void>;
  readonly hostModuleController?: HostModuleController;
  readonly hostModuleControlClient?: HostModuleControlClient;
  readonly hostModuleRemoteController?: RemoteHostModuleController;
  readonly hostModules?: WorkflowHostModulePort;
  readonly initializeHostModules?: () => Promise<void>;
  readonly consumeHostModules?: () => Promise<void>;
}

export interface OpenSlackCliHostModuleOptions {
  readonly registrations: readonly HostModuleRegistration[];
  readonly approvalPort: HostModuleApprovalPort;
  readonly hostId?: string;
  readonly leaseSeconds?: number;
}

export interface OpenSlackCliContextOptions {
  readonly workspaceRoot?: string;
  readonly openslackVersion: string;
  readonly pluginPolicy?: HostPolicyPort<HostPlanStep>;
  readonly llmProviders?: readonly LLMPlannerProvider[];
  readonly conversationStoreAdapter?: ConversationStoreAdapter;
  readonly bundledPlugins?: readonly ReviewedBundledPluginRegistration[];
  readonly resolvePluginActivationEvidence?: ActivationEvidenceResolver;
  /** Host-owned opt-in for the trusted Cordis runtime; shared factories default to off. */
  readonly hostRuntime?: HostRuntimeMode;
  /** Explicit host-owned module composition; never derived from workspace plugins. */
  readonly hostModuleHost?: OpenSlackCliHostModuleOptions;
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

/** Shared factories honor only the explicit host-owned option; missing means off. */
export function resolveHostRuntimeMode(
  options: Pick<OpenSlackCliContextOptions, 'hostRuntime'>,
): HostRuntimeMode {
  if (options.hostRuntime !== undefined) {
    if (options.hostRuntime !== 'off' && options.hostRuntime !== 'cordis') {
      throw new HostRuntimeSelectionError();
    }
    return options.hostRuntime;
  }
  return 'off';
}

/** CLI bootstrap resolves the environment flag, with an explicit option taking precedence. */
export function resolveCliHostRuntimeMode(
  options: Pick<OpenSlackCliContextOptions, 'hostRuntime'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): HostRuntimeMode {
  if (options.hostRuntime !== undefined) return resolveHostRuntimeMode(options);
  const configured = env.OPENSLACK_HOST_RUNTIME;
  if (configured === undefined || configured === '' || configured === 'off') return 'off';
  if (configured === 'cordis') return 'cordis';
  throw new HostRuntimeSelectionError();
}

export function isHostRuntimeBootstrapError(
  error: unknown,
): error is HostRuntimeSelectionError | HostRuntimeError {
  if (isHostRuntimeSelectionError(error)) return true;
  try {
    return error instanceof HostRuntimeError;
  } catch {
    return false;
  }
}

function hostModuleBootstrapError(): HostRuntimeError {
  return new HostRuntimeError(
    'HOST_RUNTIME_HOST_MODULE_BOOTSTRAP_FAILED',
    'Trusted host-module composition is incomplete or invalid.',
  );
}

function withHostRuntime(
  context: OpenSlackCliContext,
  mode: HostRuntimeMode,
  options: OpenSlackCliContextOptions,
): OpenSlackCliContext {
  if (mode === 'off') {
    if (options.hostModuleHost !== undefined) throw hostModuleBootstrapError();
    return context;
  }
  const hostRuntime = new HostRuntime({
    services: {
      workspace: Object.freeze({ root: context.workspaceRoot }),
      actionRegistry: context.operator.actionRegistry,
      llmProviderRegistry: context.operator.llmProviderRegistry,
      conversationStore: context.operator.conversationStore,
      pluginHost: context.pluginHost,
    },
  });
  const controlUrl = process.env.OPENSLACK_HOST_MODULE_CONTROL_URL?.trim();
  if (!options.hostModuleHost) {
    if (controlUrl) throw hostModuleBootstrapError();
    return Object.freeze({
      ...context,
      hostRuntime,
      disposeHostRuntime: () => hostRuntime.dispose(),
    });
  }
  if (
    !Array.isArray(options.hostModuleHost.registrations) ||
    options.hostModuleHost.registrations.length === 0 ||
    !options.hostModuleHost.approvalPort ||
    typeof options.hostModuleHost.approvalPort.authorize !== 'function'
  ) {
    throw hostModuleBootstrapError();
  }
  let localCatalog: HostModuleCatalog;
  try {
    localCatalog = new HostModuleCatalog(options.hostModuleHost.registrations);
  } catch {
    throw hostModuleBootstrapError();
  }
  if (controlUrl) {
    let client: HostModuleControlClient;
    let remoteController: RemoteHostModuleController;
    try {
      client = new HostModuleControlClient({
        baseUrl: controlUrl,
        token: process.env.OPENSLACK_HOST_MODULE_CONTROL_TOKEN ?? '',
        buildSha: process.env.OPENSLACK_HOST_MODULE_CONTROL_BUILD_SHA ?? '',
        workspaceId: process.env.OPENSLACK_HOST_MODULE_CONTROL_WORKSPACE_ID ?? '',
        callerId: process.env.OPENSLACK_HOST_MODULE_CONTROL_CALLER_ID ?? 'typescript:openslack-cli',
      });
      remoteController = new RemoteHostModuleController({
        runtime: hostRuntime,
        catalog: localCatalog,
        client,
        approvalPort: options.hostModuleHost.approvalPort,
        hostId: options.hostModuleHost.hostId,
        leaseSeconds: options.hostModuleHost.leaseSeconds,
      });
    } catch {
      throw hostModuleBootstrapError();
    }
    const hostModules: WorkflowHostModulePort = {
      inspectModule: (input, requestOptions) =>
        remoteController.inspectModule(input.moduleId, input.version, requestOptions),
      requestTransition: (request, requestOptions) =>
        remoteController.requestTransition(
          request as unknown as HostModuleTransitionRequest,
          requestOptions,
        ),
    };
    const durableStore = new FileHostModuleStateStore({ rootDir: context.workspaceRoot });
    return Object.freeze({
      ...context,
      hostRuntime,
      disposeHostRuntime: () => hostRuntime.dispose(),
      hostModuleControlClient: client,
      hostModuleRemoteController: remoteController,
      hostModules,
      initializeHostModules: async () => {
        await remoteController.reconcile();
        await remoteController.consumePendingTransitions();
      },
      consumeHostModules: async () => {
        for (const intent of await durableStore.listIntents()) {
          try {
            const receipt = await remoteController.requestTransition(intent);
            await durableStore.writeReceipt(receipt);
            if (
              receipt.outcome === 'applied' ||
              receipt.outcome === 'rejected' ||
              receipt.outcome === 'failed'
            ) {
              await durableStore.deleteIntent(intent.transitionId);
            }
          } catch {
            // Keep the durable intent for a later bridge tick.
          }
        }
        await remoteController.consumePendingTransitions();
      },
    });
  }
  let hostModuleController: HostModuleController;
  try {
    hostModuleController = new HostModuleController({
      runtime: hostRuntime,
      catalog: localCatalog,
      store: new FileHostModuleStateStore({ rootDir: context.workspaceRoot }),
      approvalPort: options.hostModuleHost.approvalPort,
    });
  } catch {
    throw hostModuleBootstrapError();
  }
  const hostModules: WorkflowHostModulePort = {
    inspectModule: (input, requestOptions) =>
      hostModuleController.inspectModule(input.moduleId, input.version, requestOptions),
    requestTransition: (request, requestOptions) =>
      hostModuleController.requestTransition(
        request as unknown as HostModuleTransitionRequest,
        requestOptions,
      ),
  };
  return Object.freeze({
    ...context,
    hostRuntime,
    disposeHostRuntime: () => hostRuntime.dispose(),
    hostModuleController,
    hostModules,
    initializeHostModules: async () => {
      await hostModuleController.reconcile();
      await hostModuleController.consumePendingIntents();
    },
    consumeHostModules: async () => {
      await hostModuleController.consumePendingIntents();
    },
  });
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
  return withHostRuntime(context, mode, options);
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
  return withHostRuntime(context, mode, options);
}
