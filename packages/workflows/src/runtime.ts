import type {
  BudgetState,
  ClaudeBudgetAPI,
  ExecutionMode,
  WorkflowMeta,
  WorkflowRuntime,
  WorkflowCheckpointRuntime,
  AgentOptions,
  ParallelOptions,
  PipelineOptions,
  PhaseCheckpoint,
  PrmsDoctorResult,
  WorkflowCall,
  WorkflowCheckpointCommitInput,
} from './types.js';
import { resolvePermissions } from './permission-checker.js';
import { executeAgentCall, computeAgentCacheKey } from './agent-shim.js';
import type { AgentCacheStore, AgentLauncher, AgentEventEmitter } from './agent-shim.js';
import { runParallel } from './parallel-runner.js';
import { runPipeline, runMultiStagePipeline } from './pipeline-runner.js';
import type { PipelineCacheStore } from './pipeline-runner.js';
import { resolveAgentType } from './agent-resolver.js';
import type { RunStore } from './run-store.js';
import { classifyPathGroups } from './risk-classification.js';
import type {
  WorkflowEffectBoundary,
  WorkflowEffectBoundaryHandle,
} from './workflow-runner-effect-boundary.js';
import { canonicalJson, CanonicalJsonError } from './internal/canonical-json.js';
import { cloneWorkflowArguments } from './internal/workflow-arguments.js';
import { loadWorkflowCostConfig, type WorkflowCostConfig } from './cost.js';
import {
  workflowCheckpointBindingFromAuthority,
  type WorkflowCheckpointLeaseAuthority,
} from './internal/workflow-checkpoint-lease-authority.js';
import { workflowCheckpointError } from './workflow-checkpoint-shadow-contract.js';
import {
  assertWorkflowEffectAuthorizationPort,
  WorkflowEffectApprovalPendingError,
  WorkflowEffectAuthorizationBusyError,
  WorkflowEffectAuthorizationRequiredError,
  WorkflowEffectAuthorizationRejectedError,
  WorkflowEffectReconciliationRequiredError,
  type WorkflowEffectAuthorizationDisposition,
  type WorkflowEffectAuthorizationPort,
} from './internal/workflow-effect-authorization-contract.js';
import type { ResolvedAgentConfig } from './agent-resolver.js';
import {
  createRepositoryCapabilityExecutor,
  getWorkflowCapabilityDefinition,
  invokeWorkflowCapability,
  prepareHostModuleTransitionRequest,
  validateWorkflowCapabilityResult,
  type WorkflowHostModulePort,
} from './workflow-capability.js';
import { executeWorkflowSpec, previewWorkflowSpec } from './workflow-spec-executor.js';

/**
 * Maximum nesting depth for ctx.workflow() calls.
 * A child workflow at depth 1 cannot call ctx.workflow() again.
 */
const MAX_NESTING_DEPTH = 1;

/**
 * Minimal log entry structure.
 */
interface LogEntry {
  ts: string;
  phase?: string;
  message: string;
  runId: string;
}

/**
 * Legacy admission callback for execute mode.
 * Returning true admits evaluation to the exact v2 authorization boundary;
 * it does not grant effect execution authority.
 */
export type ConfirmCallback = (operation: string, detail: string) => Promise<boolean>;

/**
 * Options for creating a runtime instance.
 */
export interface RuntimeOptions {
  runId: string;
  mode: ExecutionMode;
  manifest: WorkflowMeta;
  /** Exact run arguments exposed through ctx.args. */
  args?: Record<string, unknown>;
  budget?: { tokens: number; costUsd: number };
  /** Previously persisted cumulative state used only by strict resume paths. */
  initialBudgetState?: BudgetState;
  /** Awaited after every non-cached provider call, including charged failures. */
  onBudgetChange?: (budget: BudgetState) => Promise<void>;
  permissions?: {
    declared: WorkflowMeta['permissions'];
    granted: WorkflowMeta['permissions'];
    trustLevel: 'untrusted' | 'trusted' | 'core';
  };
  agentLauncher?: AgentLauncher;
  agentCache?: AgentCacheStore;
  pipelineCache?: PipelineCacheStore;
  nestingDepth?: number;
  parentPermissions?: Set<string>;
  onWorkflowCall?: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** Legacy admission gate for execute mode; never an effect authority. */
  onConfirm?: ConfirmCallback;
  /** Optional event emitter for agent conversation lifecycle events. */
  agentEventEmitter?: AgentEventEmitter;
  /** Root directory for resolving agent types. Defaults to cwd. */
  rootDir?: string;
  /** Workflow run store used for evidence, replay, budget warnings, and approvals. */
  runStore?: RunStore;
  /** Cooperative cancellation owned by the TypeScript worker host. */
  signal?: AbortSignal;
  /** Absolute wall-clock deadline for cooperative authoring cancellation. */
  deadlineAtMs?: number;
  /** Durable runner observation only; never an approval or execution authority. */
  effectBoundary?: WorkflowEffectBoundary;
  /** Host-owned trusted host-module port; never available to untrusted or sealed worker contexts by default. */
  hostModules?: WorkflowHostModulePort;
}

export interface RuntimeWithPersistence extends WorkflowRuntime {
  flushPersistence(): Promise<void>;
  assertEffectTerminalState(): void;
}

/**
 * Create a WorkflowRuntime instance with phase tracking, budget enforcement,
 * permission checks, agent shim, and parallel/pipeline runners.
 */
/**
 * Error thrown when an execute-mode operation is denied by the confirmation gate.
 */
export class ExecuteDeniedError extends Error {
  readonly operation: string;
  readonly detail: string;

  constructor(operation: string, detail: string) {
    super(`Execute denied: ${operation} — ${detail}`);
    this.name = 'ExecuteDeniedError';
    this.operation = operation;
    this.detail = detail;
  }
}

/**
 * Error thrown when a workflow is paused because an unexpected side effect
 * requires human approval.
 */
export class WorkflowPausedError extends Error {
  readonly operation: string;
  readonly detail: string;
  readonly runId: string;

  constructor(operation: string, detail: string, runId: string) {
    super(`Workflow paused: unexpected effect "${operation}" requires approval`);
    this.name = 'WorkflowPausedError';
    this.operation = operation;
    this.detail = detail;
    this.runId = runId;
  }
}

export class WorkflowExecutionCancelledError extends Error {
  constructor(
    readonly runId: string,
    readonly reason: string,
    readonly boundary: WorkflowRunnerCancellationBoundary = 'runtime_api',
  ) {
    super(`Workflow run ${runId} cancelled at ${boundary}: ${reason}`);
    this.name = 'WorkflowExecutionCancelledError';
  }
}

export const WORKFLOW_RUNNER_CANCELLATION_BOUNDARIES = Object.freeze([
  'pre_javascript',
  'accept_receipt_wait',
  'runtime_api',
  'agent_call',
  'parallel_dispatch',
  'pipeline_dispatch',
  'effect_intent',
  'effect_execution',
  'effect_outcome',
  'terminal_commit',
] as const);
export type WorkflowRunnerCancellationBoundary =
  (typeof WORKFLOW_RUNNER_CANCELLATION_BOUNDARIES)[number];

function initialBudgetState(options: RuntimeOptions): BudgetState {
  const state: BudgetState = options.initialBudgetState
    ? { ...options.initialBudgetState }
    : {
        tokensUsed: 0,
        tokensRemaining: options.budget?.tokens ?? null,
        costUsd: options.budget?.costUsd ?? 0,
        agentCalls: 0,
      };
  if (
    !Number.isSafeInteger(state.tokensUsed) ||
    state.tokensUsed < 0 ||
    (state.tokensRemaining !== null && !Number.isSafeInteger(state.tokensRemaining)) ||
    !Number.isFinite(state.costUsd) ||
    state.costUsd < 0 ||
    !Number.isSafeInteger(state.agentCalls) ||
    state.agentCalls < 0
  ) {
    throw new Error('Workflow initial budget state is invalid.');
  }
  if (
    options.initialBudgetState !== undefined &&
    options.budget !== undefined &&
    state.tokensRemaining !== options.budget.tokens - state.tokensUsed
  ) {
    throw new Error('Workflow initial budget state does not match its original token limit.');
  }
  return state;
}

export class WorkflowAuditDetailInvalidError extends TypeError {
  readonly code = 'WORKFLOW_AUDIT_DETAIL_INVALID' as const;

  constructor(cause?: unknown) {
    super('Workflow audit details must contain only plain canonical JSON data.', { cause });
    this.name = 'WorkflowAuditDetailInvalidError';
  }
}

function canonicalAuditDetail(value: unknown): string {
  try {
    return canonicalJson(value);
  } catch (error) {
    throw new WorkflowAuditDetailInvalidError(
      error instanceof CanonicalJsonError ? error : undefined,
    );
  }
}

async function invokeHostModuleTransition(
  port: WorkflowHostModulePort,
  request: Record<string, unknown>,
  executionTimeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  if (signal?.aborted) {
    throw new Error('WORKFLOW_CAPABILITY_ABORTED: openslack.host_module.transition');
  }
  try {
    // The trusted port owns the execution deadline so a slow human approval
    // does not consume the execution budget. The caller signal is propagated.
    return await port.requestTransition(request, {
      executionTimeoutMs,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === 'HOST_MODULE_OPERATION_TIMEOUT') {
      throw new Error('WORKFLOW_CAPABILITY_TIMEOUT: openslack.host_module.transition');
    }
    if (
      code === 'HOST_MODULE_OPERATION_ABORTED' ||
      code === 'HOST_MODULE_CONTROL_ABORTED' ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      throw new Error('WORKFLOW_CAPABILITY_ABORTED: openslack.host_module.transition');
    }
    if (code === 'HOST_MODULE_CONTROL_TIMEOUT') {
      throw new Error('WORKFLOW_CAPABILITY_TIMEOUT: openslack.host_module.transition');
    }
    throw error;
  }
}

function hostModuleExecutionTimeoutMs(
  capabilityTimeoutMs: number,
  requestedTimeoutMs: number | undefined,
  deadlineAtMs: number | undefined,
): number {
  const label = 'WORKFLOW_CAPABILITY_TIMEOUT_INVALID: openslack.host_module.transition';
  if (
    requestedTimeoutMs !== undefined &&
    (!Number.isSafeInteger(requestedTimeoutMs) || requestedTimeoutMs <= 0)
  ) {
    throw new Error(label);
  }
  if (!Number.isSafeInteger(capabilityTimeoutMs) || capabilityTimeoutMs <= 0) {
    throw new Error(label);
  }
  let timeoutMs = Math.min(capabilityTimeoutMs, requestedTimeoutMs ?? capabilityTimeoutMs);
  if (deadlineAtMs !== undefined) {
    if (typeof deadlineAtMs !== 'number' || !Number.isFinite(deadlineAtMs)) {
      throw new Error(label);
    }
    const remaining = Math.floor(deadlineAtMs - Date.now());
    if (remaining <= 0) {
      throw new Error('WORKFLOW_CAPABILITY_TIMEOUT: openslack.host_module.transition');
    }
    timeoutMs = Math.min(timeoutMs, remaining);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error(label);
  }
  return timeoutMs;
}

export function createRuntime(options: RuntimeOptions): WorkflowRuntime {
  return createRuntimeInternal(options);
}

/** @internal Accepted worker path; intentionally not exported from the package root. */
export function createRuntimeWithHostAuthorities(
  options: RuntimeOptions,
  checkpointAuthority: WorkflowCheckpointLeaseAuthority,
  effectAuthorizationPort: WorkflowEffectAuthorizationPort,
): WorkflowCheckpointRuntime {
  if (!options.runStore) {
    throw workflowCheckpointError(
      'WORKFLOW_CHECKPOINT_BINDING_INVALID',
      'Workflow host authority requires the accepted runner RunStore.',
    );
  }
  return createRuntimeInternal(
    options,
    checkpointAuthority,
    assertWorkflowEffectAuthorizationPort(effectAuthorizationPort),
  ) as WorkflowCheckpointRuntime;
}

function createRuntimeInternal(
  options: RuntimeOptions,
  checkpointAuthority?: WorkflowCheckpointLeaseAuthority,
  effectAuthorizationPort?: WorkflowEffectAuthorizationPort,
): WorkflowRuntime {
  const { runId, mode, manifest, nestingDepth = 0, onWorkflowCall, onConfirm } = options;
  const checkpointBinding = checkpointAuthority
    ? workflowCheckpointBindingFromAuthority(checkpointAuthority)
    : undefined;
  const runtimeArgs = cloneWorkflowArguments(options.args ?? {});
  const rootDir = options.rootDir ?? process.cwd();
  let repositoryCapabilityExecutor:
    | ReturnType<typeof createRepositoryCapabilityExecutor>
    | undefined;
  let costConfigPromise: Promise<WorkflowCostConfig | null> | undefined;
  const getCostConfig = (): Promise<WorkflowCostConfig | null> => {
    costConfigPromise ??= loadWorkflowCostConfig(options.rootDir).catch(() => null);
    return costConfigPromise;
  };

  // --- State ---
  let currentPhase: string | undefined;
  let currentPhaseIndex = -1;
  const phaseCheckpoints: PhaseCheckpoint[] = [];
  const logEntries: LogEntry[] = [];
  const phaseStatusMap = new Map<string, 'running' | 'completed' | 'failed'>();
  const persistenceTasks: Promise<void>[] = [];
  let effectEvaluationIndex = 0;
  let latchedEffectFailure: Error | undefined;

  function throwIfAborted(boundary: WorkflowRunnerCancellationBoundary): void {
    if (!options.signal?.aborted) return;
    const reason = options.signal.reason;
    throw new WorkflowExecutionCancelledError(
      runId,
      reason instanceof Error ? reason.message : String(reason ?? 'workflow control cancelled'),
      boundary,
    );
  }

  function boundedErrorEvidence(error: unknown): Readonly<Record<string, string>> {
    if (!(error instanceof Error)) return Object.freeze({ name: 'Error' });
    const code = (error as Error & { code?: unknown }).code;
    return Object.freeze({
      name: error.name || 'Error',
      ...(typeof code === 'string' ? { code: code.slice(0, 128) } : {}),
    });
  }

  async function reportOutcome(
    handle: WorkflowEffectBoundaryHandle | undefined,
    status: 'rejected' | 'executed' | 'failed' | 'reconciliation_required',
    evidence: unknown,
  ): Promise<void> {
    if (handle && options.effectBoundary) {
      await options.effectBoundary.outcome(handle, { status, evidence });
    }
  }

  function asEffectIntegrityFailure(error: unknown): Error | undefined {
    if (!(error instanceof Error)) return undefined;
    const code = (error as Error & { readonly code?: unknown }).code;
    if (
      typeof code === 'string' &&
      [
        'WORKFLOW_EFFECT_AUTHORITY_PATH_UNSAFE',
        'WORKFLOW_EFFECT_AUTHORITY_FILE_UNSAFE',
        'WORKFLOW_EFFECT_AUTHORITY_RECORD_INVALID',
        'WORKFLOW_EFFECT_AUTHORITY_IDENTITY_MISMATCH',
        'WORKFLOW_EFFECT_AUTHORITY_LIMIT_EXCEEDED',
      ].includes(code)
    ) {
      return new WorkflowEffectReconciliationRequiredError(
        'Workflow effect authority integrity could not be proved.',
        { cause: error },
      );
    }
    return undefined;
  }

  async function executeConfirmedEffect<T>(
    operation: string,
    detail: string,
    effect: () => Promise<T> | T,
  ): Promise<T> {
    if (latchedEffectFailure) throw latchedEffectFailure;
    throwIfAborted('effect_intent');
    if (!onConfirm) {
      throw new ExecuteDeniedError(operation, 'Execute mode requires confirmation callback');
    }
    const nextEffectEvaluationIndex = effectEvaluationIndex + 1;
    let preparedAuthorization:
      | Awaited<ReturnType<WorkflowEffectAuthorizationPort['prepare']>>
      | undefined;
    try {
      preparedAuthorization = effectAuthorizationPort
        ? await effectAuthorizationPort.prepare({
            runId,
            evaluationIndex: nextEffectEvaluationIndex,
            operation,
            detail,
          })
        : undefined;
      if (preparedAuthorization) effectEvaluationIndex = nextEffectEvaluationIndex;
    } catch (error) {
      if (
        error instanceof WorkflowEffectApprovalPendingError ||
        error instanceof WorkflowEffectReconciliationRequiredError
      ) {
        latchedEffectFailure = error;
      }
      if (error instanceof WorkflowEffectAuthorizationBusyError) {
        throw error;
      }
      const integrityFailure = asEffectIntegrityFailure(error);
      if (integrityFailure) {
        latchedEffectFailure = integrityFailure;
        throw integrityFailure;
      }
      throw error;
    }
    let handle: WorkflowEffectBoundaryHandle | undefined = preparedAuthorization?.handle;
    if (!handle && options.effectBoundary) {
      handle = await options.effectBoundary.intent({ runId, operation, detail });
    }
    throwIfAborted('effect_intent');
    let approved: boolean;
    try {
      approved = await onConfirm(operation, detail);
    } catch (error) {
      await reportOutcome(handle, 'failed', boundedErrorEvidence(error));
      throw error;
    }
    if (!approved) {
      await reportOutcome(handle, 'failed', { code: 'WORKFLOW_EFFECT_LEGACY_ADMISSION_DENIED' });
      throw new ExecuteDeniedError(operation, `User denied ${operation}`);
    }
    if (!effectAuthorizationPort || !preparedAuthorization) {
      const error = new WorkflowEffectAuthorizationRequiredError(operation);
      latchedEffectFailure = error;
      await reportOutcome(handle, 'failed', boundedErrorEvidence(error));
      throw error;
    }
    throwIfAborted('effect_execution');
    let authorization: WorkflowEffectAuthorizationDisposition;
    try {
      authorization = await effectAuthorizationPort.authorize(
        preparedAuthorization,
        options.signal,
      );
    } catch (error) {
      if (error instanceof WorkflowEffectAuthorizationRejectedError) {
        await reportOutcome(handle, 'rejected', {
          approvalId: error.approvalId,
          approvalDecisionHash: error.approvalDecisionHash,
        });
      } else if (error instanceof WorkflowEffectApprovalPendingError) {
        latchedEffectFailure = error;
        await reportOutcome(handle, 'failed', boundedErrorEvidence(error));
      } else if (error instanceof WorkflowEffectReconciliationRequiredError) {
        latchedEffectFailure = error;
        await reportOutcome(handle, 'reconciliation_required', boundedErrorEvidence(error));
      } else if (error instanceof WorkflowEffectAuthorizationBusyError) {
        // Claim contention is neither a terminal effect outcome nor a consumed
        // occurrence. Let an exact retry reuse the same durable evaluation
        // index; a different effect at that index will fail its identity bind.
        if (effectEvaluationIndex === nextEffectEvaluationIndex) effectEvaluationIndex -= 1;
      } else {
        if (error instanceof Error) latchedEffectFailure = error;
        await reportOutcome(handle, 'failed', boundedErrorEvidence(error));
      }
      throw error;
    }
    if (authorization.disposition === 'replay') {
      await reportOutcome(handle, 'executed', {
        executionId: authorization.executionId,
        outcomeHash: authorization.outcomeHash,
        replay: true,
      });
      throwIfAborted('effect_outcome');
      return authorization.value as T;
    }
    const claim = authorization.authority;
    let value: T;
    try {
      throwIfAborted('effect_execution');
      await effectAuthorizationPort.assertExecutable?.(claim);
      throwIfAborted('effect_execution');
      value = await effect();
    } catch (error) {
      try {
        await effectAuthorizationPort.reconcile(
          claim,
          error instanceof WorkflowExecutionCancelledError
            ? 'cancelled_after_claim'
            : 'effect_outcome_unknown',
        );
      } catch (reconciliationError) {
        const reconciliation = new WorkflowEffectReconciliationRequiredError(
          'Workflow effect failed after its durable execution claim and reconciliation could not be fully recorded.',
          { cause: new AggregateError([error, reconciliationError]) },
        );
        latchedEffectFailure = reconciliation;
        throw reconciliation;
      }
      await reportOutcome(handle, 'reconciliation_required', boundedErrorEvidence(error));
      const reconciliation = new WorkflowEffectReconciliationRequiredError(
        'Workflow effect outcome is unknown after its durable execution claim.',
        { cause: error },
      );
      latchedEffectFailure = reconciliation;
      throw reconciliation;
    }
    let completion: { readonly outcomeHash: string };
    try {
      completion = await effectAuthorizationPort.complete(claim, value);
    } catch (error) {
      await reportOutcome(handle, 'reconciliation_required', boundedErrorEvidence(error));
      const reconciliation =
        error instanceof WorkflowEffectReconciliationRequiredError
          ? error
          : new WorkflowEffectReconciliationRequiredError(
              'Workflow effect completion could not be proved after its durable execution claim.',
              { cause: error },
            );
      latchedEffectFailure = reconciliation;
      throw reconciliation;
    }
    await reportOutcome(handle, 'executed', {
      executionId: authorization.executionId,
      outcomeHash: completion.outcomeHash,
    });
    throwIfAborted('effect_outcome');
    return value;
  }

  function persist(task: Promise<void> | undefined): void {
    if (!task) return;
    persistenceTasks.push(task.catch(() => undefined));
  }

  // --- Budget ---
  const budget = initialBudgetState(options);

  // --- Permissions ---
  const declaredPerms = options.permissions?.declared ?? {};
  const grantedPerms = options.permissions?.granted ?? {};
  const trustLevel = options.permissions?.trustLevel ?? 'untrusted';
  let effectivePermissions = resolvePermissions(
    declaredPerms ?? {},
    grantedPerms ?? {},
    trustLevel,
  );

  // If this is a child workflow, intersect with parent permissions
  if (options.parentPermissions) {
    const parent = options.parentPermissions;
    const child = effectivePermissions;
    effectivePermissions = new Set<string>();
    for (const perm of child) {
      if (parent.has(perm)) {
        effectivePermissions.add(perm);
      }
    }
  }

  // --- Default stubs for agent/cache ---
  const agentCache: AgentCacheStore = options.agentCache ?? {
    async load() {
      return null;
    },
    async save() {},
  };

  // Phase AR — use OpenSlack local agent launcher as default (lazy-init)
  let _resolvedLauncher: AgentLauncher | undefined;
  async function resolveLauncher(): Promise<AgentLauncher> {
    if (_resolvedLauncher) return _resolvedLauncher;
    if (options.agentLauncher) {
      _resolvedLauncher = options.agentLauncher;
      return _resolvedLauncher;
    }
    const { createOpenSlackAgentLauncher, createRunStore } =
      await import('@openslack/agent-runtime');
    const launcher = createOpenSlackAgentLauncher({
      runStore: createRunStore(options.rootDir),
      rootDir: options.rootDir,
    }) as unknown as AgentLauncher;
    _resolvedLauncher = launcher;
    return _resolvedLauncher;
  }

  const pipelineCache: PipelineCacheStore = options.pipelineCache ?? {
    async loadItem() {
      return null;
    },
    async saveItem() {},
  };

  // --- Readonly budget proxy (external consumers see a snapshot) ---
  // Satisfies both BudgetState and ClaudeBudgetAPI
  const readonlyBudget: BudgetState & ClaudeBudgetAPI = {
    get tokensUsed() {
      return budget.tokensUsed;
    },
    get tokensRemaining() {
      return budget.tokensRemaining;
    },
    get costUsd() {
      return budget.costUsd;
    },
    get agentCalls() {
      return budget.agentCalls;
    },
    get total() {
      if (budget.tokensRemaining === null) return null;
      return budget.tokensUsed + budget.tokensRemaining;
    },
    spent() {
      return budget.tokensUsed;
    },
    remaining() {
      return budget.tokensRemaining ?? Infinity;
    },
  };

  // --- Workflow helper function object ---
  const workflowCall = (async (name: string, args?: Record<string, unknown>): Promise<unknown> => {
    throwIfAborted('runtime_api');
    if (nestingDepth >= MAX_NESTING_DEPTH) {
      throw new Error(
        `Workflow nesting depth limit (${MAX_NESTING_DEPTH}) exceeded. ` +
          'Child workflows cannot call ctx.workflow() again.',
      );
    }

    if (mode === 'validate') {
      throw new Error('Nested workflow calls not allowed in validate mode');
    }

    if (onWorkflowCall) {
      return onWorkflowCall(name, args);
    }

    throw new Error(`No workflow loader configured to resolve "${name}"`);
  }) as WorkflowCall;

  workflowCall.fanoutSynthesize = async (helperOptions) => {
    const results = await runParallel(
      helperOptions.items.map((item, index) => async () => helperOptions.worker(item, index)),
      undefined,
      budget,
    );
    const synthesis = await helperOptions.synthesizer(results);
    return {
      pattern: 'fanout-synthesize',
      itemCount: helperOptions.items.length,
      results,
      synthesis,
    };
  };

  workflowCall.adversarialVerify = async (helperOptions) => {
    const decisions = await runParallel(
      helperOptions.candidates.map((candidate, index) => async () => ({
        candidate,
        verdict: await helperOptions.verifier(candidate, index),
      })),
      undefined,
      budget,
    );
    return { pattern: 'adversarial-verification', decisions };
  };

  workflowCall.generateAndFilter = async (helperOptions) => {
    const generated = await helperOptions.generate();
    const kept = await helperOptions.filter(generated);
    const capped =
      typeof helperOptions.topK === 'number' ? kept.slice(0, helperOptions.topK) : kept;
    return { pattern: 'generate-filter', generated: generated.length, kept: capped };
  };

  workflowCall.tournament = async (helperOptions) => {
    let contestants = [...helperOptions.contestants];
    const rounds: Array<{
      left: (typeof contestants)[number];
      right: (typeof contestants)[number];
      winner: (typeof contestants)[number];
    }> = [];
    while (contestants.length > 1) {
      const next: typeof contestants = [];
      for (let i = 0; i < contestants.length; i += 2) {
        const left = contestants[i];
        const right = contestants[i + 1];
        if (right === undefined) {
          next.push(left);
          continue;
        }
        const winner = await helperOptions.judge(left, right);
        rounds.push({ left, right, winner });
        next.push(winner);
      }
      contestants = next;
    }
    return { pattern: 'tournament', rounds, winner: contestants[0] ?? null };
  };

  workflowCall.loopUntilDone = async (helperOptions) => {
    if (helperOptions.maxIterations <= 0) {
      throw new Error('loopUntilDone requires maxIterations > 0');
    }
    let previous: unknown;
    for (let i = 0; i < helperOptions.maxIterations; i++) {
      const result = await helperOptions.step(i, previous as never);
      previous = result;
      if (helperOptions.done(result, i)) {
        return { pattern: 'loop-until-done', iterations: i + 1, completed: true, result };
      }
    }
    return {
      pattern: 'loop-until-done',
      iterations: helperOptions.maxIterations,
      completed: false,
      result: previous as never,
    };
  };

  workflowCall.routeModelAndIsolation = (task) => {
    const purpose = task.purpose?.toLowerCase() ?? task.label.toLowerCase();
    const strong =
      purpose.includes('security') ||
      purpose.includes('architecture') ||
      purpose.includes('verify') ||
      purpose.includes('synthesize');
    const model = strong ? 'strong' : 'cheap';
    const isolation = task.write ? 'worktree' : 'none';
    return {
      label: task.label,
      model,
      isolation,
      reason: task.write
        ? 'Write-capable workflow work requires worktree isolation.'
        : strong
          ? 'Verification, security, architecture, and synthesis tasks route to a stronger model.'
          : 'Classification and scan tasks use a cheaper model by default.',
    };
  };

  // --- Runtime interface ---
  const checkpoint =
    options.runStore && checkpointBinding
      ? Object.freeze({
          async commit(input: WorkflowCheckpointCommitInput) {
            if (latchedEffectFailure) throw latchedEffectFailure;
            throwIfAborted('runtime_api');
            if (currentPhaseIndex < 0 || currentPhase === undefined) {
              throw workflowCheckpointError(
                'WORKFLOW_CHECKPOINT_COMMIT_INVALID',
                'Workflow checkpoint commit requires an active phase.',
              );
            }
            return options.runStore!.commitWorkflowCheckpoint(
              runId,
              checkpointBinding,
              `phase-${currentPhaseIndex}`,
              currentPhaseIndex,
              input,
            );
          },
        })
      : undefined;
  const runtime: WorkflowRuntime = {
    get runId() {
      return runId;
    },
    get mode() {
      return mode;
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.deadlineAtMs !== undefined ? { deadlineAtMs: options.deadlineAtMs } : {}),
    get budget() {
      return readonlyBudget;
    },
    get args() {
      return cloneWorkflowArguments(runtimeArgs);
    },
    ...(checkpoint ? { checkpoint } : {}),

    async runSpec(spec, args = runtimeArgs) {
      throwIfAborted('runtime_api');
      return executeWorkflowSpec(runtime, spec, args);
    },

    async previewSpec(spec, args = runtimeArgs) {
      throwIfAborted('runtime_api');
      return previewWorkflowSpec(spec, args);
    },

    async tool(capabilityId, input, toolOptions) {
      throwIfAborted('runtime_api');
      const capability = getWorkflowCapabilityDefinition(capabilityId);
      if (!capability) throw new Error(`WORKFLOW_CAPABILITY_UNKNOWN: ${capabilityId}`);
      for (const [category, actions] of Object.entries(capability.permissions)) {
        for (const action of actions ?? []) {
          const key = `${category}.${action.replaceAll(':', '.')}`;
          if (!effectivePermissions.has(key)) {
            throw new Error(`WORKFLOW_CAPABILITY_PERMISSION_DENIED: ${capabilityId}`);
          }
        }
      }
      if (capabilityId === 'openslack.host_module.transition') {
        if (mode !== 'execute' || !options.hostModules) {
          throw new Error(`WORKFLOW_CAPABILITY_WRITE_DISABLED: ${capabilityId}`);
        }
        const prepared = prepareHostModuleTransitionRequest(input, runId);
        const detail = JSON.stringify({
          capabilityId,
          transitionId: prepared.transitionId,
          moduleId: prepared.moduleId,
          version: prepared.version,
          action: prepared.action,
          ...(prepared.reason !== undefined ? { reason: prepared.reason } : {}),
          workflowRunId: prepared.workflowRunId,
        });
        const totalTimeoutMs = hostModuleExecutionTimeoutMs(
          capability.timeoutMs,
          toolOptions?.timeoutMs,
          options.deadlineAtMs,
        );
        const absoluteDeadlineAtMs = Date.now() + totalTimeoutMs;
        const controller = new AbortController();
        let timedOut = false;
        let rejectGuard: ((error: Error) => void) | undefined;
        const guard = new Promise<never>((_, reject) => {
          rejectGuard = reject;
        });
        const onExternalAbort = () => {
          controller.abort();
          rejectGuard?.(new Error('WORKFLOW_CAPABILITY_ABORTED: openslack.host_module.transition'));
        };
        if (options.signal?.aborted) onExternalAbort();
        else options.signal?.addEventListener('abort', onExternalAbort, { once: true });
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          rejectGuard?.(new Error('WORKFLOW_CAPABILITY_TIMEOUT: openslack.host_module.transition'));
        }, totalTimeoutMs);
        try {
          const operation = executeConfirmedEffect(
            'workflow.host_module.transition',
            detail,
            async () => {
              if (timedOut || controller.signal.aborted || Date.now() >= absoluteDeadlineAtMs) {
                throw new Error(
                  `WORKFLOW_CAPABILITY_${timedOut ? 'TIMEOUT' : 'ABORTED'}: openslack.host_module.transition`,
                );
              }
              // Recompute after confirmation/authorization so slow approval
              // cannot consume or exceed the remaining absolute budget.
              const remainingTimeoutMs = hostModuleExecutionTimeoutMs(
                capability.timeoutMs,
                toolOptions?.timeoutMs,
                absoluteDeadlineAtMs,
              );
              const result = await invokeHostModuleTransition(
                options.hostModules!,
                prepared as unknown as Record<string, unknown>,
                remainingTimeoutMs,
                controller.signal,
              );
              const validated = validateWorkflowCapabilityResult(capabilityId, result);
              const receipt = validated as Record<string, unknown>;
              if (
                receipt.transitionId !== prepared.transitionId ||
                receipt.moduleId !== prepared.moduleId ||
                receipt.version !== prepared.version ||
                receipt.action !== prepared.action ||
                receipt.workflowRunId !== prepared.workflowRunId ||
                receipt.reason !== prepared.reason
              ) {
                throw new Error(
                  `WORKFLOW_CAPABILITY_OUTPUT_INVALID: ${capabilityId}: receipt does not match the prepared transition`,
                );
              }
              return validated;
            },
          );
          return await Promise.race([operation, guard]);
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onExternalAbort);
        }
      }
      repositoryCapabilityExecutor ??= createRepositoryCapabilityExecutor(rootDir, runId);
      const invoke = () =>
        invokeWorkflowCapability(
          {
            capabilityId,
            input,
            ...(toolOptions?.timeoutMs !== undefined ? { timeoutMs: toolOptions.timeoutMs } : {}),
            repositoryExecutor: repositoryCapabilityExecutor,
          },
          {
            rootDir,
            runId,
            mode,
            ...(options.signal ? { signal: options.signal } : {}),
            prmsClassify: async (paths) => {
              if (!runtimeRef) throw new Error('WORKFLOW_CAPABILITY_RUNTIME_UNAVAILABLE');
              return runtimeRef.openslack.prms.classify(paths);
            },
            taskPreview: async (issueData) => {
              if (!runtimeRef) throw new Error('WORKFLOW_CAPABILITY_RUNTIME_UNAVAILABLE');
              return runtimeRef.openslack.task.createPreview(issueData);
            },
            ...(options.hostModules
              ? {
                  hostModuleInspect: (
                    request: Record<string, unknown>,
                    inspectOptions?: { readonly signal?: AbortSignal },
                  ) =>
                    options.hostModules!.inspectModule(
                      {
                        moduleId: String(request.moduleId),
                        ...(typeof request.version === 'string'
                          ? { version: request.version }
                          : {}),
                      },
                      inspectOptions,
                    ),
                }
              : {}),
          },
        );
      if (!capability.readOnly || capability.effects.length > 0) {
        throw new Error(`WORKFLOW_CAPABILITY_WRITE_DISABLED: ${capabilityId}`);
      }
      return invoke();
    },

    phase(name: string): void {
      throwIfAborted('runtime_api');
      // 1. Validate name exists in manifest.phases
      const phaseDef = manifest.phases.find((p) => p.title === name);
      if (!phaseDef) {
        throw new Error(`Unknown phase: "${name}"`);
      }

      // 2. Check sequential ordering
      const phaseIndex = manifest.phases.indexOf(phaseDef);
      if (phaseIndex < currentPhaseIndex) {
        throw new Error(`Phase "${name}" already completed (current: ${currentPhase})`);
      }

      // 3. Check if a previous phase was skipped (gap)
      if (phaseIndex > currentPhaseIndex + 1) {
        throw new Error(
          `Cannot jump to phase "${name}" (index ${phaseIndex}) from current index ${currentPhaseIndex}. ` +
            'Phases must execute in declared order.',
        );
      }

      // 4. Update state
      currentPhase = name;
      currentPhaseIndex = phaseIndex;

      // 5. Record checkpoint
      const checkpoint: PhaseCheckpoint = {
        phase: name,
        timestamp: new Date().toISOString(),
        status: 'completed',
      };
      phaseCheckpoints.push(checkpoint);
      phaseStatusMap.set(name, 'completed');
      persist(options.runStore?.setCurrentPhase(runId, name));
      persist(options.runStore?.savePhaseCheckpoint(runId, checkpoint));
    },

    log(message: string): void {
      throwIfAborted('runtime_api');
      const entry: LogEntry = {
        ts: new Date().toISOString(),
        phase: currentPhase,
        message,
        runId,
      };
      logEntries.push(entry);
      persist(options.runStore?.appendLog(runId, entry));
    },

    async agent<T>(prompt: string, agentOptions: AgentOptions): Promise<T> {
      throwIfAborted('agent_call');
      // Resolve agentType if provided
      let resolvedAgent: ResolvedAgentConfig | null = null;
      if (agentOptions.agentType) {
        resolvedAgent = resolveAgentType(agentOptions.agentType, options.rootDir ?? process.cwd());
      }

      const resolvedAgentId = resolvedAgent?.agentId ?? agentOptions.resolvedAgentId;

      // Phase AR: pass resolved config through to launcher
      const agentOptionsWithConfig = resolvedAgent
        ? { ...agentOptions, resolvedAgentConfig: resolvedAgent }
        : agentOptions;

      const cacheKey = computeAgentCacheKey(
        manifest.name,
        agentOptions.phase,
        agentOptions.label,
        prompt,
        resolvedAgentId,
      );

      const launcher = await resolveLauncher();
      return executeAgentCall<T>(prompt, agentOptionsWithConfig, {
        runId,
        mode,
        budget,
        permissions: effectivePermissions,
        cache: agentCache,
        launcher: launcher as AgentLauncher<T>,
        log: runtime.log.bind(runtime),
        cacheKey,
        eventEmitter: options.agentEventEmitter,
        resolvedAgent,
        rootDir: options.rootDir,
        runStore: options.runStore,
        budgetPolicy: manifest.budgetPolicy,
        onBudgetChange: options.onBudgetChange,
        loadCostConfig: getCostConfig,
        signal: options.signal,
      });
    },

    async parallel<T>(
      tasks: Array<() => Promise<T>>,
      parallelOptions?: ParallelOptions,
    ): Promise<T[]> {
      throwIfAborted('parallel_dispatch');
      if (mode === 'validate') {
        throw new Error('Parallel execution not allowed in validate mode');
      }
      return runParallel(tasks, parallelOptions, budget);
    },

    async pipeline<T, R>(
      items: T[],
      fnOrStages:
        | ((item: T, index: number) => Promise<R>)
        | Array<(prev: unknown, item: T, index: number) => Promise<unknown>>,
      pipelineOptions?: PipelineOptions,
    ): Promise<R[]> {
      throwIfAborted('pipeline_dispatch');
      if (mode === 'validate') {
        throw new Error('Pipeline execution not allowed in validate mode');
      }

      // Multi-stage form: array of stage functions
      if (Array.isArray(fnOrStages)) {
        return runMultiStagePipeline<T, R>(items, fnOrStages, pipelineOptions) as Promise<R[]>;
      }

      // Single-fn form
      return runPipeline(
        runId,
        currentPhase ?? 'unknown',
        items,
        fnOrStages as (item: T, index: number) => Promise<R>,
        pipelineOptions,
        pipelineCache,
        budget,
        runtime.log.bind(runtime),
      ) as Promise<R[]>;
    },

    workflow: workflowCall,

    openslack: {
      task: {
        async createPreview(issueData: unknown) {
          runtime.log('openslack.task.createPreview called');
          return { preview: true, data: issueData };
        },
        async createIssue(issueData: unknown) {
          if (mode === 'preview') {
            throw new Error('openslack.task.createIssue is not allowed in preview mode');
          }
          if (mode === 'dry-run') {
            runtime.log(`[DRY-RUN] openslack.task.createIssue: would create issue`);
            return {
              issueUrl: `https://github.com/example/issue/dry-run`,
              issueNumber: -1,
            };
          }
          const detail =
            typeof issueData === 'object' && issueData !== null
              ? JSON.stringify(issueData)
              : String(issueData);
          return executeConfirmedEffect('openslack.task.createIssue', detail, () => {
            runtime.log('openslack.task.createIssue called');
            return {
              issueUrl: `https://github.com/example/issue/1`,
              issueNumber: 1,
            };
          });
        },
        async checkout(issueNumber: number, agentId: string) {
          if (mode === 'preview') {
            throw new Error('openslack.task.checkout is not allowed in preview mode');
          }
          if (mode === 'dry-run') {
            runtime.log(
              `[DRY-RUN] openslack.task.checkout: would checkout #${issueNumber} for ${agentId}`,
            );
            return {
              worktreePath: `.openslack.local/worktrees/dry-run-${issueNumber}`,
              branchName: `agent/${agentId}/dry-run-${issueNumber}`,
            };
          }
          return executeConfirmedEffect(
            'openslack.task.checkout',
            `Checkout issue #${issueNumber} for agent ${agentId}`,
            () => {
              runtime.log(`openslack.task.checkout called for #${issueNumber}`);
              return {
                worktreePath: `.openslack.local/worktrees/${issueNumber}`,
                branchName: `agent/${agentId}/${issueNumber}`,
              };
            },
          );
        },
        async sync(issueNumber: number) {
          if (mode === 'preview') {
            throw new Error('openslack.task.sync is not allowed in preview mode');
          }
          if (mode === 'dry-run') {
            runtime.log(`[DRY-RUN] openslack.task.sync: would sync #${issueNumber}`);
            return { pushed: false };
          }
          return executeConfirmedEffect('openslack.task.sync', `Sync issue #${issueNumber}`, () => {
            runtime.log(`openslack.task.sync called for #${issueNumber}`);
            return { pushed: false };
          });
        },
      },
      prms: {
        async classify(paths: string[]) {
          runtime.log(`openslack.prms.classify called with ${paths.length} paths`);
          return classifyPathGroups(paths);
        },
        async doctor(prNumber: number): Promise<PrmsDoctorResult> {
          runtime.log(`openslack.prms.doctor called for PR #${prNumber}`);
          return {
            status: 'BLOCKED',
            blockers: [],
            zone: 'yellow',
            why: 'PR not yet checked',
            next: 'Run checks',
            gates: {},
          };
        },
        async queue() {
          runtime.log('openslack.prms.queue called');
          return [];
        },
        async requestMerge(prNumber: number) {
          if (mode === 'preview') {
            throw new Error('openslack.prms.requestMerge is not allowed in preview mode');
          }
          if (mode === 'dry-run') {
            runtime.log(
              `[DRY-RUN] openslack.prms.requestMerge: would request merge for PR #${prNumber}`,
            );
            return { merged: false, prmsStatus: 'dry-run' };
          }
          return executeConfirmedEffect(
            'openslack.prms.requestMerge',
            `Request merge for PR #${prNumber}`,
            () => {
              runtime.log(`openslack.prms.requestMerge called for PR #${prNumber}`);
              return { merged: false, prmsStatus: 'pending' };
            },
          );
        },
      },
      collaboration: {
        async recordEvent(event: unknown) {
          if (mode === 'preview') {
            throw new Error('openslack.collaboration.recordEvent is not allowed in preview mode');
          }
          if (mode === 'dry-run') {
            runtime.log(`[DRY-RUN] openslack.collaboration.recordEvent: would record event`);
            return;
          }
          const detail =
            typeof event === 'object' && event !== null ? JSON.stringify(event) : String(event);
          await executeConfirmedEffect('openslack.collaboration.recordEvent', detail, () => {
            runtime.log('openslack.collaboration.recordEvent called');
          });
        },
        async createHandoff(details: unknown) {
          if (mode === 'preview') {
            throw new Error('openslack.collaboration.createHandoff is not allowed in preview mode');
          }
          if (mode === 'dry-run') {
            runtime.log(`[DRY-RUN] openslack.collaboration.createHandoff: would create handoff`);
            return details;
          }
          const detail =
            typeof details === 'object' && details !== null
              ? JSON.stringify(details)
              : String(details);
          return executeConfirmedEffect('openslack.collaboration.createHandoff', detail, () => {
            runtime.log('openslack.collaboration.createHandoff called');
            return details;
          });
        },
        async recordDecision(details: unknown) {
          if (mode === 'preview') {
            throw new Error(
              'openslack.collaboration.recordDecision is not allowed in preview mode',
            );
          }
          if (mode === 'dry-run') {
            runtime.log(`[DRY-RUN] openslack.collaboration.recordDecision: would record decision`);
            return details;
          }
          const detail =
            typeof details === 'object' && details !== null
              ? JSON.stringify(details)
              : String(details);
          return executeConfirmedEffect('openslack.collaboration.recordDecision', detail, () => {
            runtime.log('openslack.collaboration.recordDecision called');
            return details;
          });
        },
      },
      governance: {
        async audit(action: string, details?: unknown) {
          if (mode === 'preview') {
            throw new Error('openslack.governance.audit is not allowed in preview mode');
          }
          if (mode === 'dry-run') {
            runtime.log(`[DRY-RUN] openslack.governance.audit: ${action}`);
            return;
          }
          const detail = details !== undefined ? canonicalAuditDetail(details) : action;
          await executeConfirmedEffect('openslack.governance.audit', detail, async () => {
            if (!options.runStore) {
              throw new Error('Workflow governance audit requires a durable run store.');
            }
            await options.runStore.appendAuditRecord(runId, action, detail);
            runtime.log(`openslack.governance.audit: ${action}`);
          });
        },
      },
    },
  };
  const runtimeRef = runtime;

  Object.defineProperty(runtime, 'flushPersistence', {
    value: async () => {
      await Promise.all(persistenceTasks);
    },
    enumerable: false,
  });

  Object.defineProperty(runtime, 'assertEffectTerminalState', {
    value: () => {
      if (latchedEffectFailure) throw latchedEffectFailure;
    },
    enumerable: false,
  });

  return runtime;
}

/**
 * Export internals for testing and advanced use.
 */
export interface RuntimeInternals {
  logEntries: LogEntry[];
  phaseCheckpoints: PhaseCheckpoint[];
  currentPhase: string | undefined;
  currentPhaseIndex: number;
}
