import { compareWorkflowBinding } from './internal/workflow-identity.js';
import { cloneWorkflowArguments } from './internal/workflow-arguments.js';
import {
  createWorkflowSourceSnapshot,
  verifyWorkflowSourceSnapshot,
  type WorkflowSourceSnapshot,
  WorkflowSourceEvidenceError,
} from './internal/workflow-source-snapshot.js';
import { WorkflowResumeRecoveryRequiredError } from './resume.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ConfirmationPolicy, RunResult, WorkflowMeta, WorkflowSource } from './types.js';
import {
  isWorkflowControlAuthorityHeadBoundToRoute,
  workflowControlAuthorityInitialRecord,
  type WorkflowControlAuthorityPort,
  type WorkflowControlAuthorityRunRead,
} from './workflow-control-authority-client.js';
import { openWorkflowRunReadOnly, locateWorkflowRunProjection } from './workflow-run-projection.js';
import { assertPortableWorkflowRunId, WorkflowRunReadError } from './workflow-run-read-errors.js';
import {
  createWorkflowRunRoutingExecutionContext,
  loadWorkflowRunRoutingConfig,
  type WorkflowRunRoutingExecutionContext,
} from './workflow-run-routing-config.js';
import { type WorkflowRunRouteReceipt } from './workflow-run-routing.js';
import type { WorkflowRunRouteJournalEntry } from './workflow-run-routing.js';
import { WORKFLOW_RUNNER_CAPABILITIES } from './workflow-runner-contract.js';
import {
  loadWorkflowRunnerControlConfig,
  WorkflowRunnerStatusClient,
  WorkflowRunnerControlError,
  type WorkflowRunnerControlConfig,
  type WorkflowRunnerStatusPort,
  type WorkflowRunnerJobView,
} from './workflow-runner-control-client.js';
import { WorkflowRunnerDescriptorStore } from './workflow-runner-descriptor-store.js';
import {
  prepareWorkflowRunnerV2JobSpec,
  WORKFLOW_RUNNER_V2_JOB_SPEC_SCHEMA,
} from './workflow-runner-v2-control-client.js';
import {
  createWorkflowRunnerV2ExecutionDescriptor,
  hashWorkflowRunnerV2Input,
  hashWorkflowRunnerV2Result,
  hashWorkflowRunnerV2Source,
  WORKFLOW_RUNNER_V2_DESCRIPTOR_CODEC,
} from './workflow-runner-v2-descriptor.js';

export interface ExecuteWorkflowThroughRunnerInput {
  readonly workspaceRoot: string;
  readonly workflowRunId?: string;
  readonly correlationId?: string;
  readonly workflowSource: WorkflowSource;
  readonly workflowSourceBytes: Uint8Array;
  readonly sourceSnapshot?: WorkflowSourceSnapshot;
  readonly manifest: WorkflowMeta;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly budget?: { readonly tokens: number; readonly costUsd: number };
  readonly confirmationPolicy: ConfirmationPolicy;
  readonly wholeTimeoutMs?: number;
  readonly descriptorLifetimeMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Host-owned bridge that services durable worker intents while the job runs.
   * This callback is process-local and is never serialized into the job.
   */
  readonly hostModuleConsumer?: (options: {
    readonly signal: AbortSignal;
    readonly executionTimeoutMs: number;
  }) => Promise<unknown>;
}

/** @internal Closed test/runtime seam; never exported from the package surface. */
export interface WorkflowRunnerExecutionRuntimeInput extends ExecuteWorkflowThroughRunnerInput {
  readonly config: WorkflowRunnerControlConfig;
  readonly client: WorkflowRunnerStatusPort;
  readonly now: () => Date;
  readonly routing: WorkflowRunRoutingExecutionContext;
}

export interface WorkflowRunnerPausedResult extends RunResult {
  readonly status: 'paused' | 'paused_waiting_approval';
  readonly runId: string;
}

export async function readWorkflowRunnerSourceBytes(input: {
  readonly workflowName: string;
  readonly discoveredPath: string;
  readonly source: WorkflowSource;
}): Promise<Uint8Array> {
  if (input.source === 'builtin' && input.discoveredPath.startsWith('openslack:builtin/')) {
    throw new WorkflowSourceEvidenceError(
      'SOURCE_KIND_UNSUPPORTED',
      'Embedded builtin execution is unsupported: it has no file-loader source evidence. Preview or export it; use a reviewed file workflow for execution.',
    );
  }
  return readFile(input.discoveredPath);
}

function safeGeneratedId(prefix: string): string {
  return `${prefix}.${randomUUID()}`;
}

async function resolveRunRoute(input: {
  readonly execution: ExecuteWorkflowThroughRunnerInput;
  readonly routing?: WorkflowRunRoutingExecutionContext;
  readonly existing?: WorkflowRunRouteReceipt | null;
  readonly workspaceId: string;
  readonly workflowRunId: string;
  readonly correlationId: string;
  readonly identity: {
    readonly workflowId: string;
    readonly workflowVersion: string;
    readonly workflowSourceHash: string;
    readonly manifestHash: string;
    readonly inputHash: string;
  };
  readonly selectedAt: string;
}): Promise<WorkflowRunRouteReceipt | null> {
  const existing =
    input.existing === undefined
      ? ((await input.routing?.journal.locateReadOnly(input.workflowRunId))?.receipt ?? null)
      : input.existing;
  if (existing) {
    if (
      compareWorkflowBinding(existing, {
        ...input.identity,
        workspaceId: input.workspaceId,
        runId: input.workflowRunId,
      }) !== undefined ||
      (input.execution.correlationId !== undefined &&
        input.execution.correlationId !== existing.correlationId)
    ) {
      throw new WorkflowRunnerControlError(
        'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
        'Existing routed run identity differs from the requested execution.',
      );
    }
    return existing;
  }
  if (!input.routing || input.routing.mode === 'disabled') return null;
  const router = input.routing.router!;
  const route = router.select({
    workspaceId: input.workspaceId,
    runId: input.workflowRunId,
    ...input.identity,
    correlationId: input.correlationId,
    selectedAt: input.selectedAt,
  });
  return input.routing.journal.commit(route);
}

function assertGoAuthorityHead(
  route: WorkflowRunRouteReceipt,
  head: Awaited<ReturnType<WorkflowControlAuthorityPort['read']>>,
): void {
  if (!isWorkflowControlAuthorityHeadBoundToRoute(route, head)) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_RESPONSE_INVALID',
      'Workflow Control authority head does not bind the immutable route receipt.',
    );
  }
}

function isExactGoAuthorityHead(
  route: WorkflowRunRouteReceipt,
  head: WorkflowControlAuthorityRunRead,
): boolean {
  return isWorkflowControlAuthorityHeadBoundToRoute(route, head);
}

function isCreatedGoAuthorityHead(
  route: WorkflowRunRouteReceipt,
  head: WorkflowControlAuthorityRunRead,
): boolean {
  return (
    isExactGoAuthorityHead(route, head) &&
    head.state === 'created' &&
    head.revision === 1 &&
    head.currentPhaseId === null &&
    head.currentPhaseIndex === null &&
    head.resumeGeneration === 0
  );
}

function isResumableGoAuthorityHead(
  route: WorkflowRunRouteReceipt,
  head: WorkflowControlAuthorityRunRead,
): boolean {
  return (
    isExactGoAuthorityHead(route, head) &&
    head.revision >= 2 &&
    (head.state === 'running' ||
      head.state === 'paused' ||
      head.state === 'paused_waiting_approval' ||
      head.state === 'resuming')
  );
}

function initialAuthorityReconciliation(
  message: string,
  mutationError: unknown,
  readError?: unknown,
): WorkflowRunnerControlError {
  return new WorkflowRunnerControlError(
    'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
    message,
    {
      cause:
        readError === undefined
          ? mutationError
          : new AggregateError(
              [mutationError, readError],
              'Authority mutation and reconciliation read both failed.',
            ),
    },
  );
}

async function establishInitialGoAuthority(input: {
  readonly authority: WorkflowControlAuthorityPort;
  readonly route: WorkflowRunRouteReceipt;
  readonly fresh: boolean;
  readonly signal?: AbortSignal;
}): Promise<{ readonly runRevision: number; readonly resumeGeneration: number }> {
  const { authority, route } = input;
  let recoveredHead: WorkflowControlAuthorityRunRead | null = null;

  if (!input.fresh) {
    try {
      recoveredHead = await authority.readIfExists(route.runId, route.route, input.signal);
    } catch (readError) {
      throw initialAuthorityReconciliation(
        'The existing Go authority head could not be read for resume.',
        readError,
      );
    }
    if (recoveredHead === null || !isExactGoAuthorityHead(route, recoveredHead)) {
      throw initialAuthorityReconciliation(
        'The existing Go authority head does not match the routed run.',
        new Error('Existing routed run authority is missing or drifted.'),
      );
    }
    if (isResumableGoAuthorityHead(route, recoveredHead)) {
      return {
        runRevision: recoveredHead.revision,
        resumeGeneration: recoveredHead.resumeGeneration,
      };
    }
    if (!isCreatedGoAuthorityHead(route, recoveredHead)) {
      throw initialAuthorityReconciliation(
        'The existing Go authority head is not resumable.',
        new Error(`Existing routed run is ${recoveredHead.state}.`),
      );
    }
  } else {
    try {
      await authority.accept(route, input.signal);
    } catch (acceptError) {
      if (acceptError instanceof WorkflowRunReadError) throw acceptError;
      try {
        recoveredHead = await authority.readIfExists(route.runId, route.route, input.signal);
      } catch (readError) {
        throw initialAuthorityReconciliation(
          'The initial Go authority accept outcome could not be reconciled.',
          acceptError,
          readError,
        );
      }
      if (recoveredHead === null || !isExactGoAuthorityHead(route, recoveredHead)) {
        throw initialAuthorityReconciliation(
          'The initial Go authority accept outcome does not match the requested run.',
          acceptError,
        );
      }
      if (isResumableGoAuthorityHead(route, recoveredHead)) {
        return {
          runRevision: recoveredHead.revision,
          resumeGeneration: recoveredHead.resumeGeneration,
        };
      }
      if (!isCreatedGoAuthorityHead(route, recoveredHead)) {
        throw initialAuthorityReconciliation(
          'The initial Go authority accept outcome is not a resumable run.',
          acceptError,
        );
      }
    }
  }

  const createdRecord = workflowControlAuthorityInitialRecord(route);
  try {
    await authority.transition(
      { ...createdRecord, state: 'running', revision: 2 },
      {
        revision: createdRecord.revision,
        state: createdRecord.state,
        currentPhaseId: createdRecord.currentPhaseId,
        currentPhaseIndex: createdRecord.currentPhaseIndex,
        resumeGeneration: createdRecord.resumeGeneration,
      },
      route.correlationId,
      input.signal,
    );
    return { runRevision: 2, resumeGeneration: 0 };
  } catch (transitionError) {
    let head: WorkflowControlAuthorityRunRead | null;
    try {
      head = await authority.readIfExists(route.runId, route.route, input.signal);
    } catch (readError) {
      throw initialAuthorityReconciliation(
        'The initial Go authority running transition could not be reconciled.',
        transitionError,
        readError,
      );
    }
    if (head !== null && isResumableGoAuthorityHead(route, head)) {
      return { runRevision: head.revision, resumeGeneration: head.resumeGeneration };
    }
    throw initialAuthorityReconciliation(
      'The initial Go authority running transition was not durably committed.',
      transitionError,
    );
  }
}

async function preflightGoRouting(input: {
  readonly routing: WorkflowRunRoutingExecutionContext;
  readonly workspaceId: string;
  readonly route: WorkflowRunRouteReceipt['route'];
  readonly fresh: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const router = input.routing.router;
  const authority = input.routing.authority;
  const runner = input.routing.v2Client;
  const expected = input.routing.binding;
  if (!router || !authority || !runner || !expected) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_CONFIG_INVALID',
      'Go routing requires complete authenticated startup bindings.',
    );
  }
  const [authorityBinding, runnerBinding] = await Promise.all([
    authority.inspectBinding(input.route.routingEpoch, input.signal),
    runner.inspectBinding(input.signal),
  ]);
  if (
    authorityBinding.workspaceId !== input.workspaceId ||
    authorityBinding.callerId !== expected.authorityCallerId ||
    authorityBinding.mode !== 'new-record-canary-v1' ||
    (authorityBinding.activeRoutingEpoch !== input.route.routingEpoch &&
      !authorityBinding.drainRoutingEpochs.includes(input.route.routingEpoch)) ||
    authorityBinding.buildSha !== input.route.authorityBuildHash ||
    (input.fresh &&
      (!authorityBinding.acceptNewRecords ||
        authorityBinding.activeRoutingEpoch !== input.route.routingEpoch)) ||
    runnerBinding.workspaceId !== expected.runnerWorkspaceId ||
    runnerBinding.buildSha !== expected.runnerBuildSha ||
    runnerBinding.runnerTokenSha256 !== expected.runnerTokenSha256 ||
    !runnerBinding.v2Enabled ||
    !runnerBinding.runtimeDeliveryEnabled ||
    !runnerBinding.newRecordCanary ||
    runnerBinding.authorityOrigin !== expected.authorityOrigin ||
    runnerBinding.authorityCallerId !== expected.authorityCallerId ||
    runnerBinding.authorityBuildSha !== expected.authorityBuildSha ||
    runnerBinding.authorityTokenSha256 !== expected.authorityTokenSha256
  ) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_CONFIG_INVALID',
      'CLI, runner, and Workflow Control authority bindings do not match.',
    );
  }
}

async function replayClosedProjection(input: {
  readonly workspaceRoot: string;
  readonly entry: WorkflowRunRouteJournalEntry;
  readonly authority?: WorkflowControlAuthorityPort;
  readonly signal?: AbortSignal;
}): Promise<RunResult> {
  const { receipt } = input.entry;
  const store = openWorkflowRunReadOnly(input.workspaceRoot, receipt.route.backend);
  const status = await store.loadStatus(receipt.runId);
  if (receipt.route.backend === 'go') {
    if (!input.authority) {
      throw new WorkflowRunnerControlError(
        'WORKFLOW_RUNNER_CONTROL_CONFIG_INVALID',
        'A closed Go route requires its matching authority configuration.',
      );
    }
    const head = await input.authority.readIfExists(receipt.runId, receipt.route, input.signal);
    if (!head || head.state !== status?.status) {
      throw new WorkflowRunnerControlError(
        'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
        'Closed Go route authority and projection do not agree.',
      );
    }
  }
  if (status?.status !== 'completed') {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_REJECTED',
      `Closed workflow run cannot be executed again (${status?.status ?? 'missing'}).`,
    );
  }
  const output = await store.loadOutput(receipt.runId);
  if (output === null || typeof output !== 'object') {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
      'Closed completed workflow run is missing its output projection.',
    );
  }
  return output as RunResult;
}

function assertTerminalIdentity(input: {
  readonly terminal: WorkflowRunnerJobView;
  readonly workspaceId: string;
  readonly jobId: string;
  readonly workflowRunId: string;
  readonly correlationId: string;
}): void {
  if (
    input.terminal.workspaceId !== input.workspaceId ||
    input.terminal.jobId !== input.jobId ||
    input.terminal.workflowRunId !== input.workflowRunId ||
    input.terminal.correlationId !== input.correlationId
  ) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_RESPONSE_INVALID',
      'Runner terminal view does not bind the submitted job.',
    );
  }
}

function terminalError(view: WorkflowRunnerJobView): never {
  const status = view.terminalStatus ?? view.state;
  const reconciliation =
    status === 'reconciliation_required' || view.state === 'reconciliation_required';
  throw new WorkflowRunnerControlError(
    reconciliation
      ? 'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED'
      : status === 'timed_out'
        ? 'WORKFLOW_RUNNER_CONTROL_TIMEOUT'
        : 'WORKFLOW_RUNNER_CONTROL_REJECTED',
    `Workflow runner job terminated with status ${status}.`,
  );
}

/**
 * Freeze one immutable run route and submit through its bound runner protocol.
 * GS9-H permits only explicitly allowlisted Go new-record routes and existing
 * Go drain/recovery routes. TypeScript ownership remains readable as historical
 * evidence, but this execution surface can no longer create or resume it.
 */
export async function executeWorkflowThroughRunner(
  input: ExecuteWorkflowThroughRunnerInput,
): Promise<RunResult | WorkflowRunnerPausedResult> {
  const config = loadWorkflowRunnerControlConfig();
  return executeWorkflowThroughRunnerWithRuntime({
    ...input,
    config,
    client: new WorkflowRunnerStatusClient(config),
    now: () => new Date(),
    routing: createWorkflowRunRoutingExecutionContext({
      runner: config,
      workspaceRoot: input.workspaceRoot,
      config: loadWorkflowRunRoutingConfig(config),
    }),
  });
}

/** @internal Used only by closed tests; package consumers cannot inject authority clients. */
export async function executeWorkflowThroughRunnerWithRuntime(
  input: WorkflowRunnerExecutionRuntimeInput,
): Promise<RunResult | WorkflowRunnerPausedResult> {
  const now = input.now;
  const created = now();
  // Own caller data before the first await, but defer identity work until the
  // route is eligible. Missing source data must not mask a retired TS route.
  input = {
    ...input,
    workflowSourceBytes:
      input.workflowSourceBytes === undefined
        ? input.workflowSourceBytes
        : Buffer.from(input.workflowSourceBytes),
    manifest: structuredClone(input.manifest),
    args: input.args === undefined ? undefined : cloneWorkflowArguments(input.args),
  };
  const wholeTimeoutMs = input.wholeTimeoutMs ?? 60 * 60_000;
  if (
    input.manifest.sideEffects?.includes('openslack.host_module.transition') === true &&
    !input.hostModuleConsumer
  ) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_CONFIG_INVALID',
      'HOST_MODULE_COMPOSITION_REQUIRED: this workflow requires a host-owned trust-module coordinator and consumer.',
    );
  }
  const descriptorLifetimeMs = input.descriptorLifetimeMs ?? wholeTimeoutMs;
  const workflowRunId = input.workflowRunId ?? safeGeneratedId('run');
  const jobId = safeGeneratedId('job');
  const descriptorRef = safeGeneratedId('descriptor');
  if (input.confirmationPolicy.runId !== workflowRunId) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_INPUT_INVALID',
      'Runner confirmation policy must bind the workflow run identity.',
    );
  }
  if (
    !Number.isSafeInteger(wholeTimeoutMs) ||
    wholeTimeoutMs < 1_000 ||
    wholeTimeoutMs > 24 * 60 * 60_000 ||
    !Number.isSafeInteger(descriptorLifetimeMs) ||
    descriptorLifetimeMs < wholeTimeoutMs ||
    descriptorLifetimeMs > 24 * 60 * 60_000
  ) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_INPUT_INVALID',
      'Runner execution time bounds are invalid.',
    );
  }
  const config = input.config;
  const client = input.client;
  if (client.descriptorRoot !== config.descriptorRoot) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_CONFIG_INVALID',
      'Runner client and descriptor store roots do not match.',
    );
  }
  const routing = input.routing;
  const existingEntry = await routing?.journal.locateReadOnly(workflowRunId);
  const existingRoute = existingEntry?.receipt ?? (routing ? null : undefined);
  const selectedGo =
    existingRoute?.route.backend === 'go' ||
    (existingRoute === null &&
      routing?.mode === 'explicit' &&
      routing.router?.policy.backend === 'go');
  if (!selectedGo) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_TS_MUTATION_RETIRED',
      existingRoute?.route.backend === 'ts-local'
        ? 'TypeScript-owned workflow runs are read-only and require operator recovery.'
        : 'New workflow execution requires an explicit Go authority route.',
    );
  }
  if (input.workflowSourceBytes === undefined) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_INPUT_INVALID',
      'Go workflow execution requires source bytes.',
    );
  }
  let sourceSnapshot: WorkflowSourceSnapshot;
  try {
    // Internal raw-byte submissions own their bytes before await. Loaded-module
    // frontends must supply the loader snapshot, never a synthesized substitute.
    sourceSnapshot = input.sourceSnapshot
      ? verifyWorkflowSourceSnapshot(
          input.sourceSnapshot,
          input.workflowSourceBytes,
          input.manifest,
        )
      : createWorkflowSourceSnapshot(input.workflowSourceBytes, input.manifest);
  } catch (cause) {
    if (!(cause instanceof WorkflowSourceEvidenceError)) throw cause;
    if (existingRoute) {
      throw new WorkflowResumeRecoveryRequiredError(
        workflowRunId,
        cause.message,
        { cause },
        cause.reasonCode,
        cause.identities,
      );
    }
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_INPUT_INVALID',
      `${cause.reasonCode}: ${cause.message} Reload the workflow and repeat dry-run before approval.`,
      { cause },
    );
  }
  const correlationId =
    existingRoute?.correlationId ?? input.correlationId ?? safeGeneratedId('correlation');
  const selectedAt = existingRoute?.selectedAt ?? created.toISOString();
  const goAuthority = routing?.authority;
  const goBudgetPolicy = routing?.v2BudgetPolicy;
  const goV2Client = routing?.v2Client;
  if (!goAuthority || !goBudgetPolicy || !goV2Client) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_CONFIG_INVALID',
      'A selected Go route requires the Workflow Control authority and exact v2 budget policy.',
    );
  }
  if (goV2Client && goV2Client.descriptorRoot !== config.descriptorRoot) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_CONFIG_INVALID',
      'V2 runner client and descriptor store roots do not match.',
    );
  }
  const args = input.args ?? {};
  if (input.manifest.name === 'r-ext-go-qualification') {
    const { readWorkflowSendCampaign } = await import('./internal/workflow-send-admission.js');
    if (
      typeof args.campaignBindingHash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(args.campaignBindingHash)
    )
      throw new WorkflowRunnerControlError(
        'WORKFLOW_RUNNER_CONTROL_INPUT_INVALID',
        'R-EXT requires a registered campaignBindingHash before Go run admission.',
      );
    const campaign = await readWorkflowSendCampaign(
      input.workspaceRoot,
      workflowRunId,
      args.campaignBindingHash,
    );
    if (
      campaign.binding.workspaceId !== config.workspaceId ||
      campaign.binding.campaignId !== args.campaignId ||
      campaign.binding.workflowSourceHash !== hashWorkflowRunnerV2Source(input.workflowSourceBytes)
    )
      throw new WorkflowRunnerControlError(
        'WORKFLOW_RUNNER_CONTROL_INPUT_INVALID',
        'R-EXT registration differs from the submitted run and source.',
      );
  }
  const authority = goAuthority!;
  const budgetPolicy = goBudgetPolicy!;
  const v2Client = goV2Client!;
  if (routing?.mode === 'explicit') {
    const routeBinding = existingRoute?.route ?? {
      backend: 'go' as const,
      authority: 'workflow-control' as const,
      routingEpoch: routing.router!.policy.routingEpoch,
      authorityBuildHash: routing.router!.policy.authorityBuildHash,
    };
    await preflightGoRouting({
      routing,
      workspaceId: config.workspaceId,
      route: routeBinding,
      fresh: existingRoute === null,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
  if (existingRoute === null) {
    const location = await locateWorkflowRunProjection(input.workspaceRoot, workflowRunId);
    if (location.state !== 'missing') {
      if (location.state !== 'found') throw new WorkflowRunReadError(location.diagnostics);
      throw new WorkflowRunReadError([
        { code: 'WORKFLOW_RUN_ROUTE_RECONCILIATION_REQUIRED', scope: 'run', runId: workflowRunId },
      ]);
    }
    const selected = {
      backend: 'go' as const,
      authority: 'workflow-control' as const,
      routingEpoch: routing!.router!.policy.routingEpoch,
      authorityBuildHash: routing!.router!.policy.authorityBuildHash,
    };
    let prior;
    try {
      prior = await authority.readIfExists(workflowRunId, selected, input.signal);
    } catch (cause) {
      throw initialAuthorityReconciliation(
        'Cannot establish whether this run already has an authority.',
        cause,
      );
    }
    if (prior)
      throw new WorkflowRunReadError([
        {
          code: 'WORKFLOW_RUN_ROUTE_RECONCILIATION_REQUIRED',
          scope: 'run',
          backend: 'go',
          runId: workflowRunId,
        },
      ]);
    assertPortableWorkflowRunId(workflowRunId);
  }
  const route = await resolveRunRoute({
    execution: input,
    routing,
    existing: existingRoute,
    workspaceId: config.workspaceId,
    workflowRunId,
    correlationId,
    identity: {
      workflowId: input.manifest.name,
      workflowVersion: input.manifest.version ?? '0.0.0',
      workflowSourceHash: sourceSnapshot.workflowSourceHash,
      manifestHash: sourceSnapshot.manifestHash,
      inputHash: hashWorkflowRunnerV2Input(args),
    },
    selectedAt,
  });
  if (!route || route.route.backend !== 'go') {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_CONFIG_INVALID',
      'A Go-owned run requires its immutable Go route receipt.',
    );
  }
  if (existingEntry?.state === 'closed') {
    return replayClosedProjection({
      workspaceRoot: input.workspaceRoot,
      entry: existingEntry,
      authority,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
  const authorityHead = await establishInitialGoAuthority({
    authority,
    route,
    fresh: existingRoute === null,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const v2Descriptor = createWorkflowRunnerV2ExecutionDescriptor({
    descriptorRef,
    workspaceId: config.workspaceId,
    workflowRunId,
    correlationId,
    workflowId: input.manifest.name,
    workflowVersion: input.manifest.version ?? '0.0.0',
    workflowSource: input.workflowSource,
    workflowSourceBytes: input.workflowSourceBytes,
    sourceSnapshot,
    manifest: input.manifest,
    input: args,
    confirmationPolicy: input.confirmationPolicy,
    requiredCapabilities: WORKFLOW_RUNNER_CAPABILITIES,
    authorityRoute: route.route,
    runRevision: authorityHead.runRevision,
    resumeGeneration: authorityHead.resumeGeneration,
    budgetPolicy,
    createdAt: created.toISOString(),
    expiresAt: new Date(created.getTime() + descriptorLifetimeMs).toISOString(),
  });
  if (
    v2Descriptor.workflowSourceHash !== route.workflowSourceHash ||
    v2Descriptor.manifestHash !== route.manifestHash ||
    v2Descriptor.inputHash !== route.inputHash
  ) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_INPUT_INVALID',
      'V2 descriptor content does not match the immutable route receipt.',
    );
  }
  const descriptorStore = new WorkflowRunnerDescriptorStore(
    config.descriptorRoot,
    undefined,
    WORKFLOW_RUNNER_V2_DESCRIPTOR_CODEC,
  );
  const sealed = await descriptorStore.create(v2Descriptor);
  const prepared = prepareWorkflowRunnerV2JobSpec({
    schema: WORKFLOW_RUNNER_V2_JOB_SPEC_SCHEMA,
    workspaceId: config.workspaceId,
    jobId,
    workflowRunId,
    correlationId,
    executionDescriptorRef: v2Descriptor.descriptorRef,
    executionDescriptorHash: sealed.descriptorHash,
    workflowId: v2Descriptor.workflowId,
    workflowVersion: v2Descriptor.workflowVersion,
    workflowSourceHash: v2Descriptor.workflowSourceHash,
    manifestHash: v2Descriptor.manifestHash,
    inputHash: v2Descriptor.inputHash,
    wholeTimeoutMs,
    submittedAt: created.toISOString(),
    requiredProtocolVersion: v2Descriptor.requiredProtocolVersion,
    requiredCapabilities: v2Descriptor.requiredCapabilities,
    authorityRoute: v2Descriptor.authorityRoute,
    runRevision: v2Descriptor.runRevision,
    resumeGeneration: v2Descriptor.resumeGeneration,
  });
  await v2Client.submit(prepared, input.signal);
  const needsHostModuleBridge =
    input.manifest.sideEffects?.includes('openslack.host_module.transition') === true;
  const bridge =
    needsHostModuleBridge && input.hostModuleConsumer ? new AbortController() : undefined;
  let wakeBridgeDelay: (() => void) | undefined;
  const delayBridge = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(() => {
        wakeBridgeDelay = undefined;
        resolve();
      }, ms);
      wakeBridgeDelay = () => {
        clearTimeout(timer);
        wakeBridgeDelay = undefined;
        resolve();
      };
    });
  const hostModuleLoop =
    bridge && input.hostModuleConsumer
      ? (async () => {
          let idleRounds = 0;
          while (!bridge.signal.aborted) {
            try {
              const result = (await input.hostModuleConsumer!({
                signal: bridge.signal,
                executionTimeoutMs: Math.min(30_000, wholeTimeoutMs),
              })) as
                | { readonly blocked?: boolean; readonly receipts?: readonly unknown[] }
                | undefined;
              if (result?.blocked === true) {
                idleRounds = 0;
              } else if ((result?.receipts?.length ?? 0) > 0) {
                idleRounds = 1;
              } else {
                idleRounds += 1;
              }
            } catch {
              idleRounds += 1;
            }
            const backoff = Math.min(5_000, 100 * 2 ** Math.min(6, idleRounds));
            await delayBridge(backoff, bridge.signal);
          }
        })()
      : undefined;
  const onInputAbortForBridge = () => bridge?.abort();
  input.signal?.addEventListener('abort', onInputAbortForBridge, { once: true });
  let terminal;
  try {
    terminal = await client.waitForTerminal(jobId, {
      timeoutMs: wholeTimeoutMs,
      signal: input.signal,
    });
  } finally {
    bridge?.abort();
    wakeBridgeDelay?.();
    if (hostModuleLoop) {
      await Promise.race([
        hostModuleLoop,
        new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
      ]);
    }
    input.signal?.removeEventListener('abort', onInputAbortForBridge);
  }
  if (bridge && input.hostModuleConsumer && !input.signal?.aborted) {
    const cleanup = new AbortController();
    const cleanupTimer = setTimeout(() => cleanup.abort(), 2_000);
    try {
      const finalResult = await Promise.race([
        input.hostModuleConsumer({
          signal: cleanup.signal,
          executionTimeoutMs: 2_000,
        }) as Promise<{ readonly blocked?: boolean } | undefined>,
        new Promise<never>((_, reject) =>
          cleanup.signal.addEventListener(
            'abort',
            () =>
              reject(
                new WorkflowRunnerControlError(
                  'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
                  'Host-module bridge cleanup exceeded its bounded final-drain budget.',
                ),
              ),
            { once: true },
          ),
        ),
      ]);
      if (finalResult?.blocked === true) {
        throw new WorkflowRunnerControlError(
          'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
          'Host-module transitions remain pending or require reconciliation after the job ended.',
        );
      }
    } catch (error) {
      if (error instanceof WorkflowRunnerControlError) throw error;
      throw new WorkflowRunnerControlError(
        'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
        'Host-module bridge final drain failed.',
        { cause: error },
      );
    } finally {
      clearTimeout(cleanupTimer);
    }
  }
  assertTerminalIdentity({
    terminal,
    workspaceId: config.workspaceId,
    jobId,
    workflowRunId,
    correlationId,
  });
  const head = await authority.read(workflowRunId, route.route, input.signal);
  assertGoAuthorityHead(route, head);
  const projection = openWorkflowRunReadOnly(input.workspaceRoot, 'go');
  const status = await projection.loadStatus(workflowRunId);
  if (status?.status === 'paused' || status?.status === 'paused_waiting_approval') {
    if (head.state !== status.status) {
      throw new WorkflowRunnerControlError(
        'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
        'Go authority and recovery projection disagree on the paused terminal.',
      );
    }
    if (terminal.state === 'terminal' && terminal.terminalStatus === 'failed') {
      return Object.freeze({ status: status.status, runId: workflowRunId });
    }
    return terminalError(terminal);
  }
  if (terminal.terminalStatus !== 'completed' || terminal.resultHash === null) {
    if (head.state === 'created' || head.state === 'running' || head.state === 'resuming') {
      throw new WorkflowRunnerControlError(
        'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
        'Runner terminated before the Go authority reached a matching terminal state.',
      );
    }
    return terminalError(terminal);
  }
  if (head.state !== 'completed' || status?.status !== 'completed') {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_RECONCILIATION_REQUIRED',
      'Runner completed without a matching Go authority terminal state.',
    );
  }
  const output = await projection.loadOutput(workflowRunId);
  if (
    output === null ||
    typeof output !== 'object' ||
    hashWorkflowRunnerV2Result(output) !== terminal.resultHash
  ) {
    throw new WorkflowRunnerControlError(
      'WORKFLOW_RUNNER_CONTROL_RESPONSE_INVALID',
      'Runner result does not match the Go recovery projection output artifact.',
    );
  }
  await routing?.journal.close(workflowRunId);
  return output as RunResult;
}
