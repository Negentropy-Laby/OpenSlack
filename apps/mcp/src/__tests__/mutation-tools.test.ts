import { callGovernedMutationTool } from '../tools/mutations.js';
import * as mutationTools from '../tools/mutations.js';
import { safeToolError } from '../errors.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types as nodeTypes } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createGovernedActionExecutionRegistry,
  createGovernedPlanService,
  LocalGovernedPlanStore,
  GovernedPlanStoreError,
  GovernedPlanServiceError,
  type GovernedActionExecutorDefinition,
} from '@openslack/operator';
import {
  createWorkflowEffectDecisionAuthority,
  LocalWorkflowEffectApprovalStore,
} from '@openslack/workflows';
import { readEvents } from '@openslack/collaboration';
import {
  OPENSLACK_GOVERNED_MUTATION_TOOL_NAMES,
  OPENSLACK_MUTATION_TOOL_NAMES,
  OPENSLACK_READ_TOOL_NAMES,
  OPENSLACK_TOOL_CATALOG_COMPOSITION,
  validateOpenSlackMcpResultV2,
} from '@openslack/mcp-adapter';
import {
  createOpenSlackGovernedMutationPort,
  createOpenSlackMcpContext,
  createOpenSlackWorkflowApprovalPort,
  createOpenSlackWorkflowApprovalAttestationPort,
  createGovernedPlanCollaborationAuditSink,
  createOpenSlackMcpServer,
  type OperatorApplicationContextPort,
} from '../index.js';
import { OpenSlackMcpCore } from '../core.js';

const roots: string[] = [];
interface DeadlineCaseResources {
  roots: string[];
  releases: (() => void)[];
  lateWork: Promise<unknown>[];
  producers: Promise<unknown>[];
  expectedProducers: number;
  settlements: Promise<void>[];
  settlementObserved: boolean;
  settlement?: { failed: boolean; aborted: boolean; failureCode: string; recordState: string };
  auditPhases: {
    name: string;
    outcome: string;
    code: string;
    milliseconds: number;
    wallMilliseconds: number;
  }[];
  confirmationResult?: {
    status: string;
    blocker: string;
    state: string;
    executionObserved: boolean;
    milliseconds: number;
    wallMilliseconds: number;
  };
}
let ownedDeadlineCase: { resources: DeadlineCaseResources; work: Promise<void> } | undefined;
function trackDeadlineCase(operation: (owned: DeadlineCaseResources) => Promise<void>) {
  const resources: DeadlineCaseResources = {
    roots: [],
    releases: [],
    lateWork: [],
    producers: [],
    expectedProducers: 0,
    settlements: [],
    settlementObserved: false,
    auditPhases: [],
  };
  const work = Promise.resolve().then(() => operation(resources));
  void work.catch(() => undefined);
  ownedDeadlineCase = { resources, work };
  return work;
}

function mutationCleanupCode(error: unknown) {
  if (!error || typeof error !== 'object' || nodeTypes.isProxy(error)) return 'UNKNOWN';
  const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
  const code = descriptor && 'value' in descriptor ? descriptor.value : undefined;
  return typeof code === 'string' &&
    ['EACCES', 'EPERM', 'EIO', 'ENOENT', 'ETIMEDOUT'].includes(code)
    ? code
    : 'UNKNOWN';
}

async function joinDeadlineCaseWork<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('MCP_MUTATION_TEST_WORK_UNCONFIRMED')),
          Math.max(0, deadline - performance.now()),
        );
      }),
    ]);
    if (performance.now() >= deadline) throw new Error('MCP_MUTATION_TEST_WORK_UNCONFIRMED');
    return value;
  } finally {
    clearTimeout(timer);
  }
}

afterEach(async (context) => {
  const phase = ownedDeadlineCase;
  ownedDeadlineCase = undefined;
  const ordinaryRoots = roots.splice(0);
  const ordinaryRemaining = new Set(ordinaryRoots);
  let primaryFailed = context.task.result?.state === 'fail';
  const publish = (stage: string) =>
    Object.assign(context.task.meta, {
      mutationDeadlineFixture: {
        stage,
        confirmationExpected: (phase?.resources.settlements.length ?? 0) > 0,
        expectedProducers: phase?.resources.expectedProducers ?? 0,
        observedProducers: phase?.resources.producers.length ?? 0,
        settlementObserved: phase?.resources.settlementObserved ?? null,
        confirmationResult: phase?.resources.confirmationResult ?? null,
        settlement: phase?.resources.settlement ?? null,
        auditPhases: phase?.resources.auditPhases ?? [],
        retainedRoots: phase?.resources.roots.length ?? 0,
        retainedOrdinaryRoots: ordinaryRemaining.size,
      },
    });
  if (phase) {
    publish('waiting_owned_work');
    const deadline = performance.now() + 5_000;
    let releaseFailures = 0;
    for (const release of phase.resources.releases) {
      try {
        release();
      } catch {
        releaseFailures += 1;
      }
    }
    try {
      const work = await joinDeadlineCaseWork(Promise.allSettled([phase.work]), deadline);
      if (work.some((result) => result.status === 'rejected')) primaryFailed = true;
      if (phase.resources.producers.length < phase.resources.expectedProducers) {
        throw new Error('MCP_MUTATION_TEST_WORK_UNCONFIRMED');
      }
      await joinDeadlineCaseWork(Promise.allSettled(phase.resources.producers), deadline);
      await joinDeadlineCaseWork(Promise.allSettled(phase.resources.lateWork), deadline);
      await joinDeadlineCaseWork(Promise.allSettled(phase.resources.settlements), deadline);
    } catch {
      publish('ownership_unconfirmed');
      Object.assign(context.task.meta, {
        mutationCleanup: { error: 'OWNED_WORK_UNCONFIRMED', releaseFailures },
      });
      if (!primaryFailed) throw new Error('MCP_MUTATION_TEST_WORK_UNCONFIRMED');
      return;
    }
    if (releaseFailures) {
      publish('cleanup_failed');
      Object.assign(context.task.meta, {
        mutationCleanup: { error: 'GATE_RELEASE_FAILED', releaseFailures },
      });
      if (!primaryFailed) throw new Error('MCP_MUTATION_TEST_RELEASE_FAILED');
      return;
    }
    if (phase.resources.settlements.length > 0 && !phase.resources.settlementObserved) {
      publish('ownership_unconfirmed');
      if (!primaryFailed) throw new Error('MCP_MUTATION_TEST_SETTLEMENT_UNCONFIRMED');
      return;
    }
  }
  try {
    vi.useRealTimers();
    vi.restoreAllMocks();
  } catch {
    publish('cleanup_failed');
    Object.assign(context.task.meta, { mutationCleanup: { error: 'SPY_RESTORE_FAILED' } });
    if (!primaryFailed) throw new Error('MCP_MUTATION_TEST_SPY_RESTORE_FAILED');
    return;
  }
  let cleanupFailures = 0;
  const removable = [...ordinaryRoots, ...(!primaryFailed ? (phase?.resources.roots ?? []) : [])];
  for (const [index, path] of removable.entries()) {
    try {
      rmSync(path, { recursive: true, force: true });
      ordinaryRemaining.delete(path);
      const ownedIndex = phase?.resources.roots.indexOf(path) ?? -1;
      if (ownedIndex >= 0) phase!.resources.roots.splice(ownedIndex, 1);
    } catch (error) {
      cleanupFailures += 1;
      Object.assign(context.task.meta, {
        mutationCleanup: {
          error: 'ROOT_REMOVAL_UNCONFIRMED',
          code: mutationCleanupCode(error),
          cleanupFailures,
          unconfirmedRemovals: 1,
          unattemptedRemovals: removable.length - index - 1,
        },
      });
      break;
    }
  }
  publish(
    cleanupFailures ? 'cleanup_failed' : primaryFailed ? 'failed_fixture_retained' : 'removed',
  );
  if (cleanupFailures && !primaryFailed) throw new Error('MCP_MUTATION_TEST_CLEANUP_FAILED');
});

function root(ownedRoots = roots): string {
  const value = mkdtempSync(join(tmpdir(), 'openslack-mcp-mutation-'));
  ownedRoots.push(value);
  return value;
}

function operator(): OperatorApplicationContextPort {
  return Object.freeze({}) as unknown as OperatorApplicationContextPort;
}

function harness(
  workspaceRoot: string,
  definitions?: readonly GovernedActionExecutorDefinition[],
  options: {
    beforeExecute?: () => Promise<void>;
    timeoutMs?: number;
    onConfirmationSettled?: Parameters<
      typeof createOpenSlackGovernedMutationPort
    >[0]['onConfirmationSettled'];
    onAuditObservation?: (name: string, state: string) => void;
  } = {},
) {
  const { timeoutMs = 10_000 } = options;
  const execute = vi.fn(async () => {
    await options.beforeExecute?.();
    return {
      status: 'succeeded' as const,
      summary: 'Created the governed object.',
      data: { objectId: 'scenario-instance-1' },
      evidenceRefs: ['artifact:scenario-instance-1'],
    };
  });
  const registry = createGovernedActionExecutionRegistry(
    definitions ?? [
      {
        actionId: 'scenario.instantiate',
        version: '1.0.0',
        bindingId: 'local-scenario-instance-store:v1',
        description: 'Persist one sealed Scenario instance.',
        execute,
      },
      {
        actionId: 'workflow.start',
        version: '1.0.0',
        bindingId: 'sealed-workflow-executor:v1',
        description: 'Start one sealed Workflow plan.',
        execute,
      },
    ],
  );
  const service = createGovernedPlanService({
    store: new LocalGovernedPlanStore(join(workspaceRoot, 'governed-plans')),

    registry,
    getBindingSnapshot: () => ({
      sourceVersions: { scenarioLockHash: 'a'.repeat(64), githubHead: 'b'.repeat(40) },
      permissionSnapshot: { capabilities: ['scenario.project.instantiate'] },
      buildNonce: 'qg5-test-build-nonce-0123456789',
    }),
    audit: async (event) => {
      options.onAuditObservation?.(event.type, event.state);
    },
    executionTimeoutMs: timeoutMs,
  });
  const mutations = createOpenSlackGovernedMutationPort({
    service,
    ...(options.onConfirmationSettled === undefined
      ? {}
      : { onConfirmationSettled: options.onConfirmationSettled }),
    authority: {
      actorId: 'mcp-client.human.interviewer',
      workspaceId: 'workspace.contract-demo',
    },
    compileScenario: ({ input, compilation }) => ({
      kind: 'scenario.instantiate',
      goal: `Instantiate ${String(input.scenarioId)}.`,
      input: {
        scenarioId: input.scenarioId,
        businessInput: input.input,
        correlationId: compilation.correlationId,
      },
      actions: [
        {
          actionId: 'scenario.instantiate',
          input: {
            scenarioId: input.scenarioId,
            businessInput: input.input,
            correlationId: compilation.correlationId,
          },
        },
      ],
      effects: [
        {
          type: 'scenario.instantiate',
          summary: `Create ${String(input.scenarioId)} Scenario instance.`,
          risk: 'medium',
          target: String(input.scenarioId),
        },
      ],
    }),
    compileWorkflow: ({ input, compilation }) => ({
      kind: 'workflow.start',
      goal: `Start ${String(input.workflowId)}.`,
      input: {
        workflowId: input.workflowId,
        businessInput: input.input,
        correlationId: compilation.correlationId,
      },
      actions: [
        {
          actionId: 'workflow.start',
          input: {
            workflowId: input.workflowId,
            businessInput: input.input,
            correlationId: compilation.correlationId,
          },
        },
      ],
      effects: [
        {
          type: 'workflow.start',
          summary: `Start sealed Workflow ${String(input.workflowId)}.`,
          risk: 'medium',
          target: String(input.workflowId),
        },
      ],
    }),
  });
  const context = createOpenSlackMcpContext({
    workspaceRoot,
    operator: operator(),
    governedMutations: mutations,
    correlationIdFactory: () => 'mcp:transport-call',
  });
  return {
    core: new OpenSlackMcpCore(context, { timeoutMs: timeoutMs }),
    execute,
    mutations,
  };
}

async function approvalHarness(workspaceRoot: string, attestationDelayMs = 0) {
  const base = harness(workspaceRoot);
  const approvalRoot = join(workspaceRoot, 'workflow-effect-approvals');
  mkdirSync(approvalRoot);
  const authority = createWorkflowEffectDecisionAuthority({
    workspaceId: 'workspace.contract-demo',
    humanPrincipalIds: ['human.interviewer'],
    capabilities: ['workflow.effect.decide'],
    maxBindingTtlMs: 60_000,
  });
  const attest = vi.fn(
    async (
      request: Parameters<
        ReturnType<typeof createOpenSlackWorkflowApprovalAttestationPort>['attest']
      >[0],
    ) => {
      if (attestationDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, attestationDelayMs));
      }
      return authority.issueHumanDecisionBinding({
        principalId: 'human.interviewer',
        capability: request.requiredCapability,
        runId: request.runId,
        approvalId: request.approvalId,
        correlationId: request.correlationId,
        approvalExpiresAt: request.approvalExpiresAt,
        decision: request.decision,
        reasonHash: request.reasonHash,
        expiresAt: new Date(
          Math.min(Date.now() + 30_000, Date.parse(request.approvalExpiresAt)),
        ).toISOString(),
      });
    },
  );
  const attestation = createOpenSlackWorkflowApprovalAttestationPort(attest);
  const store = new LocalWorkflowEffectApprovalStore(approvalRoot, authority);
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.parse(createdAt) + 120_000).toISOString();
  const effectHash = 'c'.repeat(64);
  await store.createPending({
    runId: 'run-contract-001',
    approvalId: 'approval-security-review',
    correlationId: 'business-correlation-001',
    workflowId: 'contract.delivery',
    workflowVersion: '1.0.0',
    workflowHash: 'd'.repeat(64),
    inputHash: 'e'.repeat(64),
    effectId: `workflow-effect:sha256:${effectHash}`,
    effectHash,
    requiredCapability: 'workflow.effect.decide',
    createdAt,
    expiresAt,
  });
  const workflowApprovalAuthority = createOpenSlackWorkflowApprovalPort({
    store,
    attestation,
    audit: createGovernedPlanCollaborationAuditSink(workspaceRoot),
  });
  const context = createOpenSlackMcpContext({
    workspaceRoot,
    operator: operator(),
    governedMutations: base.mutations,
    workflowApprovalAuthority,
    correlationIdFactory: () => 'mcp:approval-transport-call',
  });
  const core = new OpenSlackMcpCore(context);
  return { ...base, attest, context, core, store, workflowApprovalAuthority };
}

describe('governed MCP mutation profile', () => {
  it('rejects forged ports, Proxy values, and option accessors without invoking traps', () => {
    const workspaceRoot = root();
    expect(() =>
      createOpenSlackMcpContext({
        workspaceRoot,
        operator: operator(),
        governedMutations: Object.freeze({}) as never,
      }),
    ).toThrow(/composition boundary/);

    let traps = 0;
    const proxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          traps += 1;
          throw new Error('trap');
        },
      },
    );
    expect(() =>
      createOpenSlackMcpContext({
        workspaceRoot,
        operator: operator(),
        governedMutations: proxy as never,
      }),
    ).toThrow(/composition boundary/);
    expect(traps).toBe(0);

    let getterHits = 0;
    const options = Object.defineProperty(
      {
        service: {},
        authority: {},
        compileWorkflow: () => ({}),
      },
      'compileScenario',
      {
        enumerable: true,
        get() {
          getterHits += 1;
          return () => ({});
        },
      },
    );
    expect(() => createOpenSlackGovernedMutationPort(options as never)).toThrow(
      /missing or unknown fields/,
    );
    expect(getterHits).toBe(0);
  });

  it('adds exactly four governed tools while the default server remains exact-read-12', () => {
    const workspaceRoot = root();
    const readCore = new OpenSlackMcpCore(
      createOpenSlackMcpContext({ workspaceRoot, operator: operator() }),
    );
    expect(readCore.listTools().map((tool) => tool.name)).toEqual(OPENSLACK_READ_TOOL_NAMES);

    const { core } = harness(workspaceRoot);
    expect(core.listTools().map((tool) => tool.name)).toEqual([
      ...OPENSLACK_READ_TOOL_NAMES,
      ...OPENSLACK_GOVERNED_MUTATION_TOOL_NAMES,
    ]);
    expect(core.listTools()).toHaveLength(OPENSLACK_TOOL_CATALOG_COMPOSITION.profiles.agentBound);
    expect(core.listTools().map((tool) => tool.name)).not.toContain(
      'openslack_decide_workflow_approval',
    );
  });

  it('previews without side effects and returns one root-only confirmation capability', async () => {
    const workspaceRoot = root();
    const { core, execute } = harness(workspaceRoot);
    const preview = await core.callTool('openslack_preview_scenario', {
      scenarioId: 'software-delivery',
      input: { objective: 'Explain delivery state.' },
    });

    expect(execute).not.toHaveBeenCalled();
    expect(preview.isError).toBe(false);
    expect(JSON.parse(preview.content[0]!.text)).toEqual(preview.structuredContent);
    expect(validateOpenSlackMcpResultV2(preview.structuredContent)).toBe(true);
    expect(preview.structuredContent).toMatchObject({
      schema: 'openslack.mcp_result.v2',
      correlationId: expect.stringMatching(/^CORR-/),
      status: 'needs_confirmation',
      planId: expect.stringMatching(/^GPLAN-/),
      planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      confirmationToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      authority: { mode: 'governed_mutation' },
      governance: {
        risk: 'medium',
        approvalRequired: true,
        approvalKind: 'openslack_confirm',
      },
    });
    expect(preview.structuredContent.correlationId).not.toBe('mcp:transport-call');
    expect(preview.structuredContent.nextActions).toEqual([
      expect.objectContaining({
        tool: 'openslack_confirm_plan',
        requiresConfirmation: true,
      }),
      expect.objectContaining({
        tool: 'openslack_cancel_plan',
        requiresConfirmation: false,
      }),
    ]);
    expect(JSON.stringify(preview.structuredContent.nextActions)).not.toContain(
      String(preview.structuredContent.confirmationToken),
    );

    const records = readdirSync(join(workspaceRoot, 'governed-plans', 'records'));
    expect(records).toHaveLength(1);
    const bytes = readFileSync(
      join(workspaceRoot, 'governed-plans', 'records', records[0]!),
      'utf8',
    );
    expect(bytes).not.toContain(String(preview.structuredContent.confirmationToken));
  });

  it('requires the token and executes one stored plan with its original correlation', async () => {
    const workspaceRoot = root();
    const { core, execute } = harness(workspaceRoot);
    const preview = await core.callTool('openslack_preview_workflow', {
      workflowId: 'contract.delivery',
      input: { objective: 'Prepare the delivery.' },
    });
    const planId = String(preview.structuredContent.planId);
    const confirmationToken = String(preview.structuredContent.confirmationToken);
    await expect(core.callTool('openslack_confirm_plan', { planId })).rejects.toThrow(
      /confirmationToken is required/,
    );

    const confirmed = await core.callTool('openslack_confirm_plan', {
      planId,
      confirmationToken,
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(confirmed.isError).toBe(false);
    expect(confirmed.structuredContent).toMatchObject({
      status: 'completed',
      correlationId: preview.structuredContent.correlationId,
      planId,
      planHash: preview.structuredContent.planHash,
      executionId: expect.stringMatching(/^GEXEC-/),
      governance: { approvalRequired: false },
    });
    expect(confirmed.structuredContent).not.toHaveProperty('confirmationToken');
    expect(JSON.parse(confirmed.content[0]!.text)).toEqual(confirmed.structuredContent);
  });

  it('allows only one executor invocation across one hundred concurrent confirmations', async () => {
    const workspaceRoot = root();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { core, execute, mutations } = harness(workspaceRoot, undefined, {
      timeoutMs: 30_000,
      beforeExecute: async () => {
        entered();
        await barrier;
      },
    });
    const preview = await core.callTool('openslack_preview_scenario', {
      scenarioId: 'software-delivery',
      input: {},
    });
    const request = {
      planId: String(preview.structuredContent.planId),
      confirmationToken: String(preview.structuredContent.confirmationToken),
    };
    let settled = 0;
    let contendersDone!: () => void;
    const contenders = new Promise<void>((resolve) => {
      contendersDone = resolve;
    });
    let watchdog!: ReturnType<typeof setTimeout>;
    const competitionDeadline = new Promise<never>((_, reject) => {
      watchdog = setTimeout(
        () =>
          reject(new Error(`Confirmation barrier incomplete: ${settled}/99 contenders settled.`)),
        20_000,
      );
    });
    const calls = Array.from({ length: 100 }, () =>
      core.callTool('openslack_confirm_plan', request).finally(() => {
        settled += 1;
        if (settled === 99) contendersDone();
      }),
    );
    let results: Awaited<ReturnType<typeof core.callTool>>[];
    try {
      await Promise.race([
        started,
        competitionDeadline,
        Promise.allSettled(calls).then((outcomes) => {
          const rejected = outcomes.filter((outcome) => outcome.status === 'rejected').length;
          throw new Error(
            `No executor acquired the claim: ${outcomes.length} settled, ${rejected} rejected.`,
          );
        }),
      ]);
      expect(execute).toHaveBeenCalledOnce();
      await Promise.race([contenders, competitionDeadline]);
      release();
      results = await Promise.all(calls);
    } finally {
      clearTimeout(watchdog);
      release();
      await Promise.allSettled(calls);
    }
    expect(execute).toHaveBeenCalledOnce();
    const finalRecord = await mutations.get(request.planId);
    expect(finalRecord?.state, JSON.stringify(finalRecord?.execution?.failure)).toBe('succeeded');
    for (const result of results) {
      if (result.structuredContent.status === 'completed') continue;
      expect(
        result.structuredContent.status,
        JSON.stringify(result.structuredContent.governance),
      ).toBe('blocked');
      // Contention can be returned as an executing record or a service refusal.
      expect(['GOVERNED_PLAN_EXECUTION_ACTIVE', 'GOVERNED_MUTATION_EXECUTION_ACTIVE']).toContain(
        (result.structuredContent.governance as { blocker?: string }).blocker,
      );
    }
    expect(
      results.filter((result) => result.structuredContent.status === 'completed'),
    ).toHaveLength(1);
    expect(
      results.every(
        (result) => JSON.parse(result.content[0]!.text).schema === 'openslack.mcp_result.v2',
      ),
    ).toBe(true);
  }, 40_000);

  it('returns reconciliation_required on a claimed execution deadline and ignores late success', () =>
    trackDeadlineCase(async (owned) => {
      const actualMutationTool = mutationTools.callGovernedMutationTool;
      const mutationSpy = vi
        .spyOn(mutationTools, 'callGovernedMutationTool')
        .mockImplementation((...args) => {
          const work = actualMutationTool(...args);
          owned.producers.push(work);
          void work.catch(() => undefined);
          return work;
        });
      onTestFinished(() => {
        mutationSpy.mockRestore();
      });
      const workspaceRoot = root(owned.roots);
      const settled = Promise.withResolvers<void>();
      let release!: () => void;
      const delayed = new Promise<void>((resolve) => {
        release = resolve;
      });
      owned.releases.push(release);
      const execute = vi.fn(() => {
        const work = (async () => {
          await delayed;
          return {
            status: 'succeeded' as const,
            summary: 'Late success must not overwrite reconciliation.',
            evidenceRefs: [],
          };
        })();
        owned.lateWork.push(work);
        void work.catch(() => undefined);
        return work;
      });
      const { core, mutations } = harness(
        workspaceRoot,
        [
          {
            actionId: 'scenario.instantiate',
            version: '1.0.0',
            bindingId: 'delayed-scenario-store:v1',
            description: 'Delayed Scenario mutation.',
            execute,
          },
          {
            actionId: 'workflow.start',
            version: '1.0.0',
            bindingId: 'delayed-workflow:v1',
            description: 'Delayed Workflow mutation.',
            execute,
          },
        ],
        {
          onConfirmationSettled: (_planId, outcome) => {
            if (outcome.operation === 'confirm') {
              const failures = new Set([
                'GOVERNED_PLAN_STORE_BUSY',
                'GOVERNED_PLAN_STORE_CAS_MISMATCH',
                'GOVERNED_PLAN_STORE_TRANSITION_INVALID',
                'GOVERNED_PLAN_EXECUTION_ABORTED',
                'GOVERNED_PLAN_EXECUTION_UNCERTAIN',
                'GOVERNED_PLAN_BINDING_CHANGED',
                'GOVERNED_PLAN_CONFIGURATION_INVALID',
                'EIO',
                'EACCES',
                'EPERM',
                'ENOENT',
                'ETIMEDOUT',
              ]);
              owned.settlement = {
                failed: outcome.failed,
                aborted: outcome.aborted,
                failureCode:
                  outcome.failed && outcome.failureCode && failures.has(outcome.failureCode)
                    ? outcome.failureCode
                    : 'UNKNOWN',
                recordState: !outcome.failed ? outcome.record.state : 'UNKNOWN',
              };
              owned.settlementObserved = true;
              settled.resolve();
            }
          },
          onAuditObservation: (name, state) => {
            if (owned.auditPhases.length < 32)
              owned.auditPhases.push({
                name: name + ':' + state,
                outcome: 'audit_sink_observed',
                code: 'NONE',
                milliseconds: performance.now(),
                wallMilliseconds: Date.now(),
              });
          },
        },
      );
      const deadlineCore = new OpenSlackMcpCore(
        createOpenSlackMcpContext({
          workspaceRoot,
          operator: operator(),
          governedMutations: mutations,
        }),
        { timeoutMs: 1_000 },
      );
      owned.expectedProducers += 1;
      const preview = await deadlineCore.callTool('openslack_preview_scenario', {
        scenarioId: 'software-delivery',
        input: {},
      });
      const planId = String(preview.structuredContent.planId);
      // This request may outlive the core deadline; its actual settlement stays owned.
      owned.settlements.push(settled.promise);
      owned.expectedProducers += 1;
      const confirmationBegan = performance.now(),
        confirmationWallBegan = Date.now();
      const result = await deadlineCore.callTool('openslack_confirm_plan', {
        planId,
        confirmationToken: String(preview.structuredContent.confirmationToken),
      });
      const facts = result.structuredContent;
      const code = (value: unknown) =>
        typeof value === 'string' && /^[A-Za-z_]{1,96}$/.test(value) ? value : 'UNKNOWN';
      const governance =
        facts.governance && typeof facts.governance === 'object'
          ? (facts.governance as Record<string, unknown>)
          : {};
      owned.confirmationResult = {
        status: code(facts.status),
        blocker: code(governance.blocker),
        state: code(
          facts.data && typeof facts.data === 'object'
            ? (facts.data as Record<string, unknown>).state
            : undefined,
        ),
        executionObserved: execute.mock.calls.length > 0,
        milliseconds: performance.now() - confirmationBegan,
        wallMilliseconds: Date.now() - confirmationWallBegan,
      };
      expect(result.structuredContent).toMatchObject({
        status: 'blocked',
        planId,
        governance: { blocker: 'GOVERNED_MUTATION_RECONCILIATION_REQUIRED' },
        data: { state: 'reconciliation_required' },
      });
      release();
      await Promise.all(owned.lateWork);
      await settled.promise;
      expect(owned.producers).toHaveLength(2);
      expect((await mutations.get(planId))?.state).toBe('reconciliation_required');
      expect(execute).toHaveBeenCalledOnce();
      expect(core.listTools()).toHaveLength(16);
    }));

  it('exposes the seventeenth tool only with per-decision human attestation and preserves business correlation', async () => {
    const workspaceRoot = root();
    const { attest, core, execute, store } = await approvalHarness(workspaceRoot);
    expect(core.listTools().map((tool) => tool.name)).toEqual([
      ...OPENSLACK_READ_TOOL_NAMES,
      ...OPENSLACK_MUTATION_TOOL_NAMES,
    ]);
    expect(core.listTools()).toHaveLength(
      OPENSLACK_TOOL_CATALOG_COMPOSITION.profiles.humanAttested,
    );

    const decision = await core.callTool('openslack_decide_workflow_approval', {
      runId: 'run-contract-001',
      approvalId: 'approval-security-review',
      decision: 'approved',
      reason: 'Security review evidence is complete.',
    });
    expect(decision.isError).toBe(false);
    expect(decision.structuredContent).toMatchObject({
      status: 'completed',
      correlationId: 'business-correlation-001',
      authority: { mode: 'governed_mutation' },
      governance: { approvalRequired: false, owner: 'human.interviewer' },
      approval: {
        approvalId: 'approval-security-review',
        kind: 'openslack_workflow_effect',
      },
      data: {
        runId: 'run-contract-001',
        status: 'approved',
        revision: 2,
        auditProjection: 'recorded',
        decision: {
          principalId: 'human.interviewer',
          workspaceId: 'workspace.contract-demo',
          capability: 'workflow.effect.decide',
        },
      },
    });
    expect(decision.structuredContent.correlationId).not.toBe('mcp:approval-transport-call');
    expect(decision.content[0]!.text).toContain('no GitHub review was created');
    expect(JSON.parse(decision.content[0]!.text)).toEqual(decision.structuredContent);
    const stored = await store.read('run-contract-001', 'approval-security-review');
    const serialized = JSON.stringify(decision);
    expect(serialized).not.toContain('attestationNonce');
    expect(serialized).not.toContain(stored!.decision!.attestationNonce);
    expect(serialized).not.toContain('Security review evidence is complete.');
    expect(stored?.correlationId).toBe('business-correlation-001');
    expect(attest).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(attest.mock.calls[0]?.[0]).toMatchObject({
      runId: 'run-contract-001',
      approvalId: 'approval-security-review',
      decision: 'approved',
      reasonHash: createHash('sha256')
        .update('Security review evidence is complete.', 'utf8')
        .digest('hex'),
      requiredCapability: 'workflow.effect.decide',
      correlationId: 'business-correlation-001',
    });
    expect(readEvents(workspaceRoot)).toEqual([
      expect.objectContaining({
        type: 'workflow.approval.decided',
        actor: { id: 'human.interviewer', kind: 'human' },
        object: { id: 'approval-security-review', kind: 'workflow' },
        correlationId: 'business-correlation-001',
      }),
    ]);
  });

  it('carries preview, confirmation, and human workflow decisions over the official MCP SDK transport', async () => {
    const workspaceRoot = root();
    const { context, execute } = await approvalHarness(workspaceRoot);
    const server = createOpenSlackMcpServer(context);
    const client = new Client({ name: 'qg5-governed-sdk-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.sdkServer.connect(serverTransport);
    await client.connect(clientTransport);
    let phase = 'tools/list';
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual([
        ...OPENSLACK_READ_TOOL_NAMES,
        ...OPENSLACK_MUTATION_TOOL_NAMES,
      ]);
      phase = 'scenario preview';
      const preview = await client.callTool({
        name: 'openslack_preview_scenario',
        arguments: { scenarioId: 'software-delivery', input: {} },
      });
      const previewResult = preview.structuredContent as Record<string, unknown>;
      const sdkPlanId = String(previewResult.planId);
      const sdkConfirmationToken = String(previewResult.confirmationToken);
      expect(previewResult).toMatchObject({
        status: 'needs_confirmation',
      });
      expect(sdkPlanId).toMatch(/^GPLAN-/);
      expect(sdkConfirmationToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      phase = 'plan confirmation';
      const confirmed = await client.callTool({
        name: 'openslack_confirm_plan',
        arguments: {
          planId: sdkPlanId,
          confirmationToken: sdkConfirmationToken,
        },
      });
      expect(confirmed.structuredContent).toMatchObject({
        status: 'completed',
        correlationId: previewResult.correlationId,
      });
      expect(execute).toHaveBeenCalledOnce();

      phase = 'workflow-effect decision';
      const decision = await client.callTool({
        name: 'openslack_decide_workflow_approval',
        arguments: {
          runId: 'run-contract-001',
          approvalId: 'approval-security-review',
          decision: 'approved',
          reason: 'The human reviewed the evidence.',
        },
      });
      expect(decision.structuredContent).toMatchObject({
        status: 'completed',
        correlationId: 'business-correlation-001',
        data: { status: 'approved', auditProjection: 'recorded' },
      });
      const text = decision.content as Array<{ type: string; text?: string }>;
      expect(JSON.parse(String(text[0]?.text))).toEqual(decision.structuredContent);
      expect(JSON.stringify(decision.structuredContent)).not.toContain('attestationNonce');
    } catch (error) {
      throw new Error(`Official MCP SDK phase failed: ${phase}: ${String(error)}`, {
        cause: error,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps a terminal human decision authoritative when its audit projection needs reconciliation', async () => {
    const workspaceRoot = root();
    const base = harness(workspaceRoot);
    const approvalRoot = join(workspaceRoot, 'workflow-effect-approvals');
    mkdirSync(approvalRoot);
    const authority = createWorkflowEffectDecisionAuthority({
      workspaceId: 'workspace.contract-demo',
      humanPrincipalIds: ['human.interviewer'],
      capabilities: ['workflow.effect.decide'],
      maxBindingTtlMs: 60_000,
    });
    const attest = vi.fn(
      (
        request: Parameters<
          ReturnType<typeof createOpenSlackWorkflowApprovalAttestationPort>['attest']
        >[0],
      ) =>
        authority.issueHumanDecisionBinding({
          principalId: 'human.interviewer',
          capability: request.requiredCapability,
          runId: request.runId,
          approvalId: request.approvalId,
          correlationId: request.correlationId,
          approvalExpiresAt: request.approvalExpiresAt,
          decision: request.decision,
          reasonHash: request.reasonHash,
          expiresAt: new Date(
            Math.min(Date.now() + 30_000, Date.parse(request.approvalExpiresAt)),
          ).toISOString(),
        }),
    );
    const attestation = createOpenSlackWorkflowApprovalAttestationPort(attest);
    const store = new LocalWorkflowEffectApprovalStore(approvalRoot, authority);
    const createdAt = new Date().toISOString();
    await store.createPending({
      runId: 'run-audit-001',
      approvalId: 'approval-audit-001',
      correlationId: 'business-correlation-audit',
      workflowId: 'contract.delivery',
      workflowVersion: '1.0.0',
      workflowHash: 'd'.repeat(64),
      inputHash: 'e'.repeat(64),
      effectId: `workflow-effect:sha256:${'c'.repeat(64)}`,
      effectHash: 'c'.repeat(64),
      requiredCapability: 'workflow.effect.decide',
      createdAt,
      expiresAt: new Date(Date.parse(createdAt) + 120_000).toISOString(),
    });
    const workflowApprovalAuthority = createOpenSlackWorkflowApprovalPort({
      store,
      attestation,
      audit: async () => {
        throw new Error('projection unavailable');
      },
    });
    const core = new OpenSlackMcpCore(
      createOpenSlackMcpContext({
        workspaceRoot,
        operator: operator(),
        governedMutations: base.mutations,
        workflowApprovalAuthority,
      }),
    );

    const result = await core.callTool('openslack_decide_workflow_approval', {
      runId: 'run-audit-001',
      approvalId: 'approval-audit-001',
      decision: 'rejected',
      reason: 'The evidence is incomplete.',
    });
    expect(result.structuredContent).toMatchObject({
      status: 'completed',
      correlationId: 'business-correlation-audit',
      governance: {
        approvalRequired: false,
        blocker: 'WORKFLOW_APPROVAL_AUDIT_PROJECTION_RECONCILIATION_REQUIRED',
      },
      data: {
        status: 'rejected',
        auditProjection: 'reconciliation_required',
      },
    });
    expect(await store.read('run-audit-001', 'approval-audit-001')).toMatchObject({
      status: 'rejected',
      revision: 1,
    });
    const retry = await core.callTool('openslack_decide_workflow_approval', {
      runId: 'run-audit-001',
      approvalId: 'approval-audit-001',
      decision: 'approved',
      reason: 'Do not retry a terminal decision.',
    });
    expect(retry.structuredContent).toMatchObject({
      status: 'failed',
      correlationId: 'business-correlation-audit',
      governance: { approvalRequired: false },
    });
    expect(await store.read('run-audit-001', 'approval-audit-001')).toMatchObject({
      status: 'rejected',
      revision: 1,
    });
    expect(attest).toHaveBeenCalledOnce();
  });

  it('does not expose or forge workflow approval authority through an agent-only context', async () => {
    const workspaceRoot = root();
    const { mutations } = harness(workspaceRoot);
    expect(() =>
      createOpenSlackMcpContext({
        workspaceRoot,
        operator: operator(),
        workflowApprovalAuthority: Object.freeze({}) as never,
      }),
    ).toThrow(/human-attested composition/);
    await expect(
      new OpenSlackMcpCore(
        createOpenSlackMcpContext({
          workspaceRoot,
          operator: operator(),
          governedMutations: mutations,
        }),
      ).callTool('openslack_decide_workflow_approval', {
        runId: 'run-contract-001',
        approvalId: 'approval-security-review',
        decision: 'approved',
        reason: 'Agent cannot decide.',
      }),
    ).rejects.toThrow(/Unknown tool/);
  });

  it('rejects client-supplied authority, correlation, capability, and command fields', async () => {
    const workspaceRoot = root();
    const { core, store } = await approvalHarness(workspaceRoot);
    for (const field of ['actorId', 'workspaceId', 'correlationId', 'capabilities', 'command']) {
      await expect(
        core.callTool('openslack_decide_workflow_approval', {
          runId: 'run-contract-001',
          approvalId: 'approval-security-review',
          decision: 'approved',
          reason: 'Attempted authority injection.',
          [field]: field === 'capabilities' ? ['workflow.effect.decide'] : 'forged',
        }),
      ).rejects.toThrow(/unexpected argument properties/);
    }
    expect(await store.read('run-contract-001', 'approval-security-review')).toMatchObject({
      status: 'pending',
      revision: 0,
    });
  });
});

describe('governed mutation failure classification', () => {
  it('uses a human-scale approval deadline independent of the generic tool timeout', async () => {
    const workspaceRoot = root();
    const slowHuman = await approvalHarness(workspaceRoot, 180);
    const core = new OpenSlackMcpCore(slowHuman.context, {
      timeoutMs: 100,
      workflowApprovalTimeoutMs: 5_000,
    });
    const decided = await core.callTool('openslack_decide_workflow_approval', {
      runId: 'run-contract-001',
      approvalId: 'approval-security-review',
      decision: 'approved',
      reason: 'Human reviewed the exact workflow effect.',
    });
    expect(decided.structuredContent.status).toBe('completed');

    const expiredRoot = root();
    const tooSlow = await approvalHarness(expiredRoot, 5_200);
    const expiredCore = new OpenSlackMcpCore(tooSlow.context, {
      timeoutMs: 100,
      workflowApprovalTimeoutMs: 5_000,
    });
    const timedOut = await expiredCore.callTool('openslack_decide_workflow_approval', {
      runId: 'run-contract-001',
      approvalId: 'approval-security-review',
      decision: 'approved',
      reason: 'Human reviewed too late.',
    });
    expect(timedOut.structuredContent.governance).toMatchObject({
      blocker: 'WORKFLOW_APPROVAL_RECONCILIATION_REQUIRED',
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await tooSlow.store.read('run-contract-001', 'approval-security-review')).toMatchObject({
      status: 'pending',
      revision: 0,
    });
  }, 15_000);

  it.each([
    'GOVERNED_PLAN_STORE_BUSY',
    'GOVERNED_PLAN_STORE_CAS_MISMATCH',
    'GOVERNED_PLAN_STORE_TRANSITION_INVALID',
  ] as const)('%s is mapped to execution contention', (code) => {
    expect(safeToolError(new GovernedPlanStoreError(code, 'private detail'))).toMatchObject({
      safeCode: 'GOVERNED_PLAN_EXECUTION_ACTIVE',
      safeStatus: 'blocked',
    });
  });
  it('keeps changed files out of the accepted contention class', () => {
    expect(
      safeToolError(
        new GovernedPlanStoreError('GOVERNED_PLAN_STORE_FILE_CHANGED', 'private detail'),
      ),
    ).toMatchObject({ safeCode: 'READ_PROJECTION_FAILED', safeStatus: 'failed' });
  });
  it('preserves terminal rejection and execution uncertainty as distinct codes', () => {
    for (const code of [
      'GOVERNED_PLAN_STATE_INVALID',
      'GOVERNED_PLAN_EXECUTION_UNCERTAIN',
    ] as const) {
      expect(safeToolError(new GovernedPlanServiceError(code, 'private detail'))).toMatchObject({
        safeCode: code,
        safeStatus: 'blocked',
      });
    }
  });
});

it.each(['executing', 'reconciliation_required', 'succeeded'] as const)(
  'projects durable %s after an uncertain publication',
  async (state) => {
    const { core, mutations } = harness(root());
    const preview = await core.callTool('openslack_preview_scenario', {
      scenarioId: 'software-delivery',
      input: {},
    });
    const planId = String(preview.structuredContent.planId);
    const pending = (await mutations.get(planId))!;
    const result = await callGovernedMutationTool(
      {
        ...mutations,
        confirm: async () => {
          throw new GovernedPlanServiceError(
            'GOVERNED_PLAN_EXECUTION_UNCERTAIN',
            'fixture failure',
          );
        },
        get: async () => ({ ...pending, state, revision: 2 }),
      },
      'openslack_confirm_plan',
      { planId },
      {
        signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 10_000).toISOString(),
      },
    );
    expect(result.result.status).toBe(state === 'succeeded' ? 'completed' : 'blocked');
    expect(result.result.data).toMatchObject({ state });
    expect(JSON.stringify(result)).not.toContain('fixture failure');
  },
);

it('preserves uncertainty when its diagnostic durable inspection is also busy', async () => {
  const { mutations } = harness(root());
  const original = new GovernedPlanServiceError(
    'GOVERNED_PLAN_EXECUTION_UNCERTAIN',
    'fixture uncertainty',
  );
  await expect(
    callGovernedMutationTool(
      {
        ...mutations,
        confirm: async () => {
          throw original;
        },
        get: async () => {
          throw new GovernedPlanStoreError('GOVERNED_PLAN_STORE_BUSY', 'fixture inspection busy');
        },
      },
      'openslack_confirm_plan',
      { planId: 'fixture-plan' },
      {
        signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 10_000).toISOString(),
      },
    ),
  ).rejects.toBe(original);
});
