import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fileLoader from '../internal/workflow-file-loader.js';
import {
  createSealedWorkflowRunnerV2SourceLoader,
  boundedDiagnostic,
  loadWorkflowRunnerV2WorkerConfig,
  WorkflowRunnerWorkerConfigError,
  prepareWorkflowRunnerV2BudgetReserveSource,
  createWorkflowRunnerV2ProviderAttemptPort,
  executeWorkflowRunnerV2AuthorityJob,
  type WorkflowRunnerV2BudgetAuthorityBoundary,
} from '../workflow-runner-worker.js';
import { WorkflowSourceEvidenceError } from '../internal/workflow-source-snapshot.js';
import {
  parseWorkflowBudgetAuthorityBytes,
  type WorkflowBudgetAccount,
  type WorkflowBudgetReserveRequest,
} from '../workflow-budget-authority-contract.js';
import { type WorkflowRunnerV2ExecutionDescriptor } from '../workflow-runner-v2-descriptor.js';
import { workflowRunnerV2DescriptorFixture } from './workflow-runner-v2-test-fixture.js';
import { WORKFLOW_RUNNER_CAPABILITIES } from '../workflow-runner-contract.js';
import type { WorkflowRunnerV2ExecutionContext } from '../workflow-runner-v2-session.js';
import type { WorkflowRunnerAuthoritySourceAdapter } from '../workflow-runner-authority-binding-runtime.js';
import type { WorkflowRunnerAuthorityBindingStage } from '../workflow-runner-authority-binding-contract.js';
import { createWorkflowRunnerV2EffectAuthorizationPort } from '../workflow-runner-v2-effect-authorization.js';
import { createWorkflowEffectDecisionAuthority } from '../workflow-effect-approval.js';
import { LocalWorkflowEffectApprovalStore } from '../workflow-effect-approval-store.js';
import {
  WorkflowEffectApprovalPendingError,
  WorkflowEffectReconciliationRequiredError,
} from '../internal/workflow-effect-authorization-contract.js';
import { createWorkflowCheckpointLeaseAuthority } from '../internal/workflow-checkpoint-lease-authority.js';
import { RunStore } from '../run-store.js';
import { createWorkflowRunStoreRecoveryAccess } from '../internal/workflow-run-store-recovery-access.js';
import {
  classifyWorkflowRunnerRunState,
  WorkflowRunnerRunStateError,
} from '../workflow-runner-run-state.js';
import type { WorkflowMeta, WorkflowModule } from '../types.js';
import {
  type WorkflowControlAuthorityPort,
  type WorkflowControlAuthorityRunRead,
  type WorkflowControlAuthorityRunRecord,
} from '../workflow-control-authority-client.js';
import type { WorkflowControlAuthorityMessage } from '../workflow-control-authority-contract.js';
import { buildProviderUsageReceipt } from '@openslack/agent-runtime';
import { resolveWorkflowRunProjectionRoot } from '../workflow-run-projection.js';
import { resolveWorkflowIdentityHash } from '../internal/workflow-identity.js';

const roots: string[] = [];
const sourceBytes = Buffer.from('this is deliberately not valid JavaScript', 'utf8');
const manifest: WorkflowMeta = {
  name: 'sealed-test',
  version: '1.0.0',
  description: 'Sealed runner worker test.',
  phases: [{ title: 'Run', detail: 'Run once.' }],
  risk: 'low',
};

function shortWindowsPath(path: string): string {
  const output = execFileSync(
    'cmd.exe',
    ['/d', '/c', 'for %I in ("%OPENSLACK_TEST_LONG_PATH%") do @echo %~sI'],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
      env: { ...process.env, OPENSLACK_TEST_LONG_PATH: path },
    },
  ).trim();
  const windowsPaths = output.match(/[A-Za-z]:\\[^"\r\n]*/gu);
  return resolve(windowsPaths?.sort((left, right) => right.length - left.length)[0] ?? output);
}

function v2Descriptor(
  resumeGeneration: number,
  workflowSourceBytes: Uint8Array = sourceBytes,
): WorkflowRunnerV2ExecutionDescriptor {
  return workflowRunnerV2DescriptorFixture({
    descriptorRef: `descriptor.worker.v2.${resumeGeneration}`,
    workspaceId: 'workspace.test',
    workflowRunId: `run.worker.v2.${resumeGeneration}`,
    correlationId: `correlation.worker.v2.${resumeGeneration}`,
    workflowId: 'sealed-test',
    workflowVersion: '1.0.0',
    workflowSource: 'openslack-project',
    workflowSourceBytes,
    manifest,
    input: {},
    confirmationPolicy: {
      mode: 'unattended-explicit',
      actorId: 'test-actor',
      runId: `run.worker.v2.${resumeGeneration}`,
      allowUnattended: true,
      onUnexpectedEffect: 'fail',
    },
    requiredCapabilities: WORKFLOW_RUNNER_CAPABILITIES,
    authorityRoute: {
      backend: 'go',
      authority: 'workflow-control',
      routingEpoch: 1,
      authorityBuildHash: 'a'.repeat(64),
    },
    runRevision: 1,
    resumeGeneration,
    budgetPolicy: {
      accountId: 'budget.worker.v2',
      policyHash: 'b'.repeat(64),
      rateNanoUsdPerToken: '10',
      tokenLimit: '1000',
      costLimitNanoUsd: '10000',
      callLimit: '2',
    },
    createdAt: '2026-08-04T01:00:00.000Z',
    expiresAt: '2026-08-04T02:00:00.000Z',
  });
}

function workflowControlRunHead(
  sealed: WorkflowRunnerV2ExecutionDescriptor,
  overrides: Partial<WorkflowControlAuthorityRunRecord> = {},
): WorkflowControlAuthorityRunRead {
  const record: WorkflowControlAuthorityRunRecord = {
    schema: 'openslack.workflow_control_authority_run_record.v2',
    workspaceId: sealed.workspaceId,
    runId: sealed.workflowRunId,
    workflowId: sealed.workflowId,
    workflowVersion: sealed.workflowVersion,
    workflowSourceHash: sealed.workflowSourceHash,
    manifestHash: sealed.manifestHash,
    inputHash: sealed.inputHash,
    route: sealed.authorityRoute,
    state: 'running',
    revision: 5,
    currentPhaseId: null,
    currentPhaseIndex: null,
    resumeGeneration: 0,
    ...overrides,
  };
  return {
    ...record,
    schema: 'openslack.workflow_control_authority_read.v2',
    recordHash: 'c'.repeat(64),
    record,
    updatedAt: '2026-08-22T00:00:00.000Z',
  };
}

function readOnlyRunAuthority(head: WorkflowControlAuthorityRunRead): WorkflowControlAuthorityPort {
  const unavailable = async (): Promise<never> => {
    throw new Error('unexpected Workflow Control authority operation');
  };
  return {
    inspectBinding: unavailable,
    accept: unavailable,
    transition: unavailable,
    async read() {
      return head;
    },
    async readIfExists() {
      return head;
    },
  };
}

function mutableRunAuthority(
  descriptor: WorkflowRunnerV2ExecutionDescriptor,
): WorkflowControlAuthorityPort {
  let record: WorkflowControlAuthorityRunRecord = {
    ...workflowControlRunHead(descriptor, {
      state: 'created',
      revision: 1,
      currentPhaseId: null,
      currentPhaseIndex: null,
      resumeGeneration: 0,
    }).record,
  };
  const read = async (): Promise<WorkflowControlAuthorityRunRead> => ({
    ...record,
    schema: 'openslack.workflow_control_authority_read.v2',
    recordHash: 'c'.repeat(64),
    record,
    updatedAt: '2026-08-22T00:00:00.000Z',
  });
  return {
    inspectBinding: async () => {
      throw new Error('unexpected Workflow Control binding inspection');
    },
    accept: async () => {
      throw new Error('unexpected Workflow Control run acceptance');
    },
    async transition(next, expected) {
      expect(expected).toMatchObject({ revision: record.revision, state: record.state });
      record = next;
      return {} as never;
    },
    read,
    async readIfExists() {
      return read();
    },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('GS8-B workflow runner worker', () => {
  it('binds budget E1 to provider/model/run/attempt and independent E account revisions', () => {
    const base = v2Descriptor(0);
    const sealed = {
      ...base,
      runRevision: 9,
      authorityRoute: {
        backend: 'go' as const,
        authority: 'workflow-control' as const,
        routingEpoch: 1,
        authorityBuildHash: 'a'.repeat(64),
      },
    };
    const provider = {
      providerId: 'provider.one',
      modelId: 'model.one',
      providerRunId: 'provider-run.one',
      providerAttempt: '1',
      requestedTokens: '100',
    };
    const prepare = (override: Partial<typeof provider> = {}) =>
      prepareWorkflowRunnerV2BudgetReserveSource({
        descriptor: sealed,
        provider: { ...provider, ...override },
        reservationId: 'reservation.identity.1',
        callId: 'call.identity.1',
        expectedAccountRevision: 2,
        expectedRunRevision: 5,
        callerId: 'workflow-runner-v2',
        requestedAt: '2026-08-22T00:00:00.000Z',
      });
    const exact = prepare();
    const request = parseWorkflowBudgetAuthorityBytes(
      Buffer.from(exact.body, 'utf8'),
    ) as WorkflowBudgetReserveRequest;
    expect(request).toMatchObject({
      providerAttempt: '1',
      accountId: sealed.budgetPolicy.accountId,
      policyHash: sealed.budgetPolicy.policyHash,
      rateNanoUsdPerToken: sealed.budgetPolicy.rateNanoUsdPerToken,
      expectedAccountRevision: 2,
      expectedRunRevision: 5,
    });
    expect(request.expectedRunRevision).not.toBe(sealed.runRevision);
    for (const splice of [
      { providerId: 'provider.two' },
      { modelId: 'model.two' },
      { providerRunId: 'provider-run.two' },
      { providerAttempt: '2' },
    ]) {
      expect(prepare(splice).requestHash).not.toBe(exact.requestHash);
    }
  });

  it('uses the current Go run revision and the existing account revision for a resumed reserve', async () => {
    const base = v2Descriptor(0);
    const sealed = {
      ...base,
      authorityRoute: {
        backend: 'go' as const,
        authority: 'workflow-control' as const,
        routingEpoch: 1,
        authorityBuildHash: 'a'.repeat(64),
      },
    };
    let observedGeneration: number | undefined;
    let observedRequest: WorkflowBudgetReserveRequest | undefined;
    const stop = new Error('generation captured');
    const context = {
      resumeOffer: { resumeGeneration: 0, payload: { newResumeGeneration: 1 } },
      resumeGeneration: 1,
      async reserveBudget(
        _payload: Readonly<Record<string, unknown>>,
        source?: WorkflowRunnerAuthoritySourceAdapter,
      ) {
        const probe = await source!.probe({
          operation: 'budget_reserve',
        } as WorkflowRunnerAuthorityBindingStage);
        if (
          probe.state !== 'committed' ||
          probe.evidence.schema !== 'openslack.workflow_runner_budget_authority_evidence.v1'
        ) {
          throw new Error('prepared reserve evidence unavailable');
        }
        observedGeneration = probe.evidence.sourceAuthority.expectedResumeGeneration;
        observedRequest = parseWorkflowBudgetAuthorityBytes(
          Buffer.from(probe.evidence.preparedRequest.body, 'utf8'),
        ) as WorkflowBudgetReserveRequest;
        throw stop;
      },
    } as unknown as WorkflowRunnerV2ExecutionContext;
    const account = {
      accountId: sealed.budgetPolicy.accountId,
      policyHash: sealed.budgetPolicy.policyHash,
      accountRevision: 2,
      runRevision: 5,
    } as unknown as WorkflowBudgetAccount;
    const budgetAuthority: WorkflowRunnerV2BudgetAuthorityBoundary = {
      callerId: 'workflow-runner-v2',
      client: {
        async readAccount() {
          return account;
        },
        async mutate() {
          throw new Error('E2 mutation must not run before the generation assertion');
        },
        async pointRead() {
          return null;
        },
      },
      now: () => '2026-08-22T00:00:00.000Z',
    };
    const runAuthority = readOnlyRunAuthority(
      workflowControlRunHead(sealed, { revision: 8, resumeGeneration: 1 }),
    );
    const read = vi.spyOn(runAuthority, 'read');
    const port = createWorkflowRunnerV2ProviderAttemptPort(
      sealed,
      context,
      budgetAuthority,
      runAuthority,
    );
    await expect(
      port.reserve({
        providerId: 'provider.one',
        modelId: 'model.one',
        providerRunId: 'provider-run.one',
        providerAttempt: '1',
        requestedTokens: '100',
      }),
    ).rejects.toBe(stop);
    expect(read).toHaveBeenCalledOnce();
    expect(observedGeneration).toBe(1);
    expect(observedRequest).toMatchObject({
      accountId: account.accountId,
      expectedAccountRevision: 2,
      expectedRunRevision: 8,
    });
  });

  it.each([0, 1])(
    'binds a missing budget account to the verified run revision (generation %i)',
    async (resumeGeneration) => {
      const base = v2Descriptor(0);
      const sealed = {
        ...base,
        authorityRoute: {
          backend: 'go' as const,
          authority: 'workflow-control' as const,
          routingEpoch: 1,
          authorityBuildHash: 'a'.repeat(64),
        },
      };
      const stop = new Error('fresh reserve reached');
      let expectedRunRevision: number | undefined;
      let expectedGeneration: number | undefined;
      const context = {
        resumeGeneration,
        async reserveBudget(
          _payload: Readonly<Record<string, unknown>>,
          source?: WorkflowRunnerAuthoritySourceAdapter,
        ) {
          const probe = await source!.probe({
            operation: 'budget_reserve',
          } as WorkflowRunnerAuthorityBindingStage);
          if (
            probe.state !== 'committed' ||
            probe.evidence.schema !== 'openslack.workflow_runner_budget_authority_evidence.v1'
          ) {
            throw new Error('prepared budget evidence unavailable');
          }
          const request = parseWorkflowBudgetAuthorityBytes(
            Buffer.from(probe.evidence.preparedRequest.body, 'utf8'),
          ) as WorkflowBudgetReserveRequest;
          expectedRunRevision = request.expectedRunRevision;
          expectedGeneration = probe.evidence.sourceAuthority.expectedResumeGeneration;
          throw stop;
        },
      } as unknown as WorkflowRunnerV2ExecutionContext;
      const budgetAuthority: WorkflowRunnerV2BudgetAuthorityBoundary = {
        callerId: 'workflow-runner-v2',
        client: {
          async readAccount() {
            return null;
          },
          async mutate() {
            throw new Error('source mutation must remain closed');
          },
          async pointRead() {
            return null;
          },
        },
        now: () => '2026-08-22T00:00:00.000Z',
      };
      const runAuthority = readOnlyRunAuthority(
        workflowControlRunHead(sealed, { revision: 5, resumeGeneration }),
      );

      const port = createWorkflowRunnerV2ProviderAttemptPort(
        sealed,
        context,
        budgetAuthority,
        runAuthority,
      );
      const reserve = port.reserve({
        providerId: 'aby',
        modelId: 'default',
        providerRunId: 'provider-run.fresh',
        providerAttempt: '1',
        requestedTokens: '100',
      });
      await expect(reserve).rejects.toBe(stop);
      expect(expectedRunRevision).toBe(5);
      expect(expectedGeneration).toBe(resumeGeneration);
    },
  );

  it.each([
    ['identity', { workflowId: 'workflow.drifted' }],
    ['state', { state: 'paused' }],
    ['generation', { resumeGeneration: 1 }],
  ] as const)(
    'rejects a missing-account seed when the live run %s drifts',
    async (_case, overrides) => {
      const base = v2Descriptor(0);
      const sealed = {
        ...base,
        authorityRoute: {
          backend: 'go' as const,
          authority: 'workflow-control' as const,
          routingEpoch: 1,
          authorityBuildHash: 'a'.repeat(64),
        },
      };
      const context = { resumeGeneration: 0 } as WorkflowRunnerV2ExecutionContext;
      const budgetAuthority: WorkflowRunnerV2BudgetAuthorityBoundary = {
        callerId: 'workflow-runner-v2',
        client: {
          async readAccount() {
            return null;
          },
          async mutate() {
            throw new Error('budget mutation must remain closed');
          },
          async pointRead() {
            return null;
          },
        },
      };
      const runAuthority = readOnlyRunAuthority(
        workflowControlRunHead(sealed, overrides as Partial<WorkflowControlAuthorityRunRecord>),
      );
      const port = createWorkflowRunnerV2ProviderAttemptPort(
        sealed,
        context,
        budgetAuthority,
        runAuthority,
      );

      await expect(
        port.reserve({
          providerId: 'aby',
          modelId: 'default',
          providerRunId: `provider-run.drift.${_case}`,
          providerAttempt: '1',
          requestedTokens: '100',
        }),
      ).rejects.toMatchObject({ code: 'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED' });
    },
  );

  it('serializes concurrent durable reserves across account read and reservation publication', async () => {
    const base = v2Descriptor(0);
    const sealed = {
      ...base,
      authorityRoute: {
        backend: 'go' as const,
        authority: 'workflow-control' as const,
        routingEpoch: 1,
        authorityBuildHash: 'a'.repeat(64),
      },
    };
    let accountRevision = 1;
    const observedAccountRevisions: number[] = [];
    const context = {
      resumeGeneration: 0,
      async reserveBudget(
        payload: Readonly<Record<string, unknown>>,
        source?: WorkflowRunnerAuthoritySourceAdapter,
      ) {
        const probe = await source!.probe({
          operation: 'budget_reserve',
        } as WorkflowRunnerAuthorityBindingStage);
        if (
          probe.state !== 'committed' ||
          probe.evidence.schema !== 'openslack.workflow_runner_budget_authority_evidence.v1'
        ) {
          throw new Error('prepared budget evidence unavailable');
        }
        const request = parseWorkflowBudgetAuthorityBytes(
          Buffer.from(probe.evidence.preparedRequest.body, 'utf8'),
        ) as WorkflowBudgetReserveRequest;
        observedAccountRevisions.push(request.expectedAccountRevision);
        accountRevision += 1;
        return {
          decision: {
            kind: 'budget_authorization',
            payload: {
              reservationId: payload.reservationId,
              status: 'reserved',
              authorizedTokens: payload.requestedTokens,
              authorizedCostNanoUsd: payload.requestedCostNanoUsd,
              authorizedCalls: payload.requestedCalls,
            },
          } as unknown as WorkflowControlAuthorityMessage,
          budgetSourceResult: {
            decision: { request: {} },
          },
        } as unknown as Awaited<ReturnType<WorkflowRunnerV2ExecutionContext['reserveBudget']>>;
      },
    } as unknown as WorkflowRunnerV2ExecutionContext;
    const budgetAuthority: WorkflowRunnerV2BudgetAuthorityBoundary = {
      callerId: 'workflow-runner-v2',
      client: {
        async readAccount() {
          return {
            accountId: sealed.budgetPolicy.accountId,
            policyHash: sealed.budgetPolicy.policyHash,
            accountRevision,
            runRevision: 5,
          } as WorkflowBudgetAccount;
        },
        async mutate() {
          throw new Error('reserve context does not commit in this lane test');
        },
        async pointRead() {
          return null;
        },
      },
    };
    const port = createWorkflowRunnerV2ProviderAttemptPort(sealed, context, budgetAuthority);

    const reservations = await Promise.all([
      port.reserve({
        providerId: 'aby',
        modelId: 'default',
        providerRunId: 'provider-run.concurrent.1',
        providerAttempt: '1',
        requestedTokens: '100',
      }),
      port.reserve({
        providerId: 'aby',
        modelId: 'default',
        providerRunId: 'provider-run.concurrent.2',
        providerAttempt: '1',
        requestedTokens: '100',
      }),
    ]);

    expect(reservations).toHaveLength(2);
    expect(observedAccountRevisions).toEqual([1, 2]);
    expect(accountRevision).toBe(3);
  });

  it('retains a reconciliation reservation until a later reported settlement succeeds', async () => {
    const sealed = v2Descriptor(0);
    const context = {
      resumeGeneration: 0,
      async reserveBudget(payload: Readonly<Record<string, unknown>>) {
        return {
          decision: {
            kind: 'budget_authorization',
            payload: {
              reservationId: payload.reservationId,
              status: 'reserved',
              authorizedTokens: payload.requestedTokens,
              authorizedCostNanoUsd: payload.requestedCostNanoUsd,
              authorizedCalls: payload.requestedCalls,
            },
          } as unknown as WorkflowControlAuthorityMessage,
        };
      },
      async reportBudgetUsage() {},
    } as unknown as WorkflowRunnerV2ExecutionContext;
    const port = createWorkflowRunnerV2ProviderAttemptPort(sealed, context);
    const reservation = await port.reserve({
      providerId: 'aby',
      modelId: 'default',
      providerRunId: 'provider-run.reconciliation',
      providerAttempt: '1',
      requestedTokens: '100',
    });
    const unreported = buildProviderUsageReceipt({
      providerId: 'aby',
      modelId: 'default',
      runId: 'provider-run.reconciliation',
      attempt: 1,
      status: 'unreported',
      usage: null,
      outcome: 'provider_attempt_failed',
      requestBytes: 'request',
      outcomeBytes: 'failure',
    });
    await expect(port.settle(reservation, unreported)).rejects.toMatchObject({
      code: 'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
    });

    const reported = buildProviderUsageReceipt({
      providerId: 'aby',
      modelId: 'default',
      runId: 'provider-run.reconciliation',
      attempt: 1,
      status: 'reported',
      usage: { totalTokens: 10 },
      outcome: 'provider_response_accepted',
      requestBytes: 'request',
      outcomeBytes: 'success',
    });
    await expect(port.settle(reservation, reported)).resolves.toBeUndefined();
  });

  it(
    'executes the bundled v2 effect path and preserves durable replay across outcome response loss',
    async () => {
      for (const responseLost of [false, true]) {
        const secureTemporaryRoot = process.platform === 'win32' ? tmpdir() : '/tmp';
        const workspaceRoot = await mkdtemp(
          join(secureTemporaryRoot, 'openslack-runner-v2-effect-'),
        );
        roots.push(workspaceRoot);
        const suffix = responseLost ? 'lost' : 'accepted';
        const workflowRunId = `run.worker.v2.effect.${suffix}`;
        const current = Date.now();
        const base = v2Descriptor(0);
        const sealed: WorkflowRunnerV2ExecutionDescriptor = {
          ...base,
          descriptorRef: `descriptor.worker.v2.effect.${suffix}`,
          workflowRunId,
          correlationId: `correlation.worker.v2.effect.${suffix}`,
          confirmationPolicy: {
            ...base.confirmationPolicy,
            runId: workflowRunId,
          },
          createdAt: new Date(current - 60_000).toISOString(),
          expiresAt: new Date(current + 60 * 60_000).toISOString(),
        };
        const checkpointAuthority = createWorkflowCheckpointLeaseAuthority({
          workspaceId: sealed.workspaceId,
          jobId: `job.effect.${suffix}`,
          workflowRunId,
          attemptId: `attempt.effect.${suffix}`,
          leaseId: `lease.effect.${suffix}`,
          fencingToken: 1,
          correlationId: sealed.correlationId,
          runnerBuildHash: sealed.authorityRoute.authorityBuildHash,
          workflowSourceHash: sealed.workflowSourceHash,
          manifestHash: sealed.manifestHash,
          inputHash: sealed.inputHash,
        });
        let authorizationCalls = 0;
        let completionCalls = 0;
        const commit = async (
          operation: WorkflowRunnerAuthorityBindingStage['operation'],
          source?: WorkflowRunnerAuthoritySourceAdapter,
        ) => {
          if (!source) throw new Error(`Missing ${operation} source adapter.`);
          const stage = { operation } as WorkflowRunnerAuthorityBindingStage;
          const probe = await source.probe(stage);
          return probe.state === 'committed' ? probe.evidence : source.commit(stage, {} as never);
        };
        const context = {
          signal: new AbortController().signal,
          resumeOffer: null,
          resumeGeneration: 0,
          checkpointAuthority,
          async checkpointCommit(
            _payload: Readonly<Record<string, unknown>>,
            source?: WorkflowRunnerAuthoritySourceAdapter,
          ) {
            await commit('checkpoint_commit', source);
          },
          async reserveBudget() {
            throw new Error('Budget reserve is outside this effect-only execution.');
          },
          async reportBudgetUsage() {
            throw new Error('Budget settlement is outside this effect-only execution.');
          },
          async authorizeEffect(
            _payload: Readonly<Record<string, unknown>>,
            source?: WorkflowRunnerAuthoritySourceAdapter,
          ) {
            authorizationCalls += 1;
            const evidence = await commit('effect_authorize', source);
            expect(evidence.schema).toBe('openslack.workflow_runner_effect_authority_evidence.v1');
            return { payload: { approvalStatus: 'approved' } } as never;
          },
          async reportEffectOutcome(
            payload: Readonly<Record<string, unknown>>,
            source?: WorkflowRunnerAuthoritySourceAdapter,
          ) {
            completionCalls += 1;
            const evidence = await commit('effect_complete', source);
            expect(evidence.schema).toBe('openslack.workflow_runner_effect_completion_evidence.v1');
            if (evidence.schema !== 'openslack.workflow_runner_effect_completion_evidence.v1') {
              throw new Error('Effect completion returned a different authority evidence kind.');
            }
            expect(evidence.status).toBe(payload.status);
            if (responseLost && payload.status === 'executed') {
              throw new Error('simulated effect outcome response loss');
            }
          },
        } as unknown as WorkflowRunnerV2ExecutionContext;

        const seed = await createWorkflowRunnerV2EffectAuthorizationPort({
          workspaceRoot,
          descriptor: sealed,
          context,
        });
        const prepared = await seed.prepare({
          runId: workflowRunId,
          evaluationIndex: 1,
          operation: 'openslack.governance.audit',
          detail: 'bounded audit',
        });
        let approvalId: string | undefined;
        try {
          await seed.authorize(prepared);
        } catch (error) {
          if (error instanceof WorkflowEffectApprovalPendingError) approvalId = error.approvalId;
          else throw error;
        }
        expect(approvalId).toBeDefined();
        const decisionAuthority = createWorkflowEffectDecisionAuthority({
          workspaceId: sealed.workspaceId,
          humanPrincipalIds: ['wsman'],
          capabilities: ['workflow.effect.decide'],
          maxBindingTtlMs: 60_000,
        });
        let decisionNow = new Date().toISOString();
        const approvals = new LocalWorkflowEffectApprovalStore(
          join(workspaceRoot, '.openslack.local', 'workflows', 'effect-approvals'),
          decisionAuthority,
          () => decisionNow,
        );
        const pending = await approvals.read(workflowRunId, approvalId!);
        expect(pending?.status).toBe('pending');
        const binding = decisionAuthority.issueHumanDecisionBinding({
          principalId: 'wsman',
          capability: 'workflow.effect.decide',
          runId: workflowRunId,
          approvalId: approvalId!,
          correlationId: sealed.correlationId,
          approvalExpiresAt: pending!.expiresAt,
          decision: 'approved',
          reasonHash: '5'.repeat(64),
          expiresAt: new Date(
            Math.min(Date.now() + 30_000, Date.parse(pending!.expiresAt) - 1),
          ).toISOString(),
        });
        decisionNow = binding.issuedAt;
        await approvals.decide({
          runId: workflowRunId,
          approvalId: approvalId!,
          expectedRevision: 0,
          decision: 'approved',
          reasonHash: '5'.repeat(64),
          binding,
        });

        const workflow: WorkflowModule = {
          format: 'openslack-native',
          hash: sealed.workflowSourceHash,
          meta: manifest,
          async run(runtime) {
            await runtime.openslack.governance.audit('bounded audit');
            return { status: 'completed' };
          },
        };
        const execution = executeWorkflowRunnerV2AuthorityJob(
          workflow,
          sealed,
          context,
          workspaceRoot,
          { callerId: 'workflow-runner-v2', client: {} as never },
          mutableRunAuthority(sealed),
        );
        if (responseLost) {
          await expect(execution).rejects.toBeInstanceOf(WorkflowEffectReconciliationRequiredError);
        } else {
          await expect(execution).resolves.toMatchObject({
            status: 'completed',
            runId: workflowRunId,
          });
        }
        expect(authorizationCalls).toBe(1);
        expect(completionCalls).toBe(1);
        const runStore = new RunStore({
          access: createWorkflowRunStoreRecoveryAccess(),
          baseDir: resolveWorkflowRunProjectionRoot(workspaceRoot, 'go'),
        });
        expect(await runStore.readAuditRecords(workflowRunId)).toHaveLength(1);

        const restarted = await createWorkflowRunnerV2EffectAuthorizationPort({
          workspaceRoot,
          descriptor: sealed,
          context,
        });
        const replayPrepared = await restarted.prepare({
          runId: workflowRunId,
          evaluationIndex: 1,
          operation: 'openslack.governance.audit',
          detail: 'bounded audit',
        });
        await expect(restarted.authorize(replayPrepared)).resolves.toMatchObject({
          disposition: 'replay',
        });
        const crossSpliced = await restarted.prepare({
          runId: workflowRunId,
          evaluationIndex: 1,
          operation: 'openslack.governance.audit',
          detail: 'different audit at the same durable occurrence',
        });
        await expect(restarted.authorize(crossSpliced)).rejects.toBeInstanceOf(
          WorkflowEffectReconciliationRequiredError,
        );
        expect(authorizationCalls).toBe(1);
        expect(await runStore.readAuditRecords(workflowRunId)).toHaveLength(1);
      }
    },
    process.platform === 'win32' ? 120_000 : 20_000,
  );

  it('requires the complete Go-authority worker profile and ignores retired enablement', () => {
    const workspaceRoot = resolve('workflow-runner-v2-config-workspace');
    const companionToken = 'c'.repeat(48);
    const runAuthorityToken = 'r'.repeat(48);
    const complete = {
      WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_ENABLED: '1',
      OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ENABLED: '1',
      OPENSLACK_WORKFLOW_RUNNER_WORKSPACE_ID: 'workspace.v2',
      OPENSLACK_WORKFLOW_RUNNER_WORKSPACE_ROOT: workspaceRoot,
      OPENSLACK_WORKFLOW_RUNNER_DESCRIPTOR_ROOT: join(workspaceRoot, 'descriptors-v2'),
      OPENSLACK_WORKFLOW_RUNNER_BUILD_HASH: 'a'.repeat(64),
      OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_ORIGIN: 'http://127.0.0.1:8088',
      OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_BEARER_TOKEN: companionToken,
      OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_BEARER_SHA256: createHash('sha256')
        .update(companionToken, 'utf8')
        .digest('hex'),
      OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_JOURNAL_ROOT: join(
        workspaceRoot,
        '.openslack.local',
        'workflow-runner-v2-authority-bindings',
      ),
      OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN: 'http://127.0.0.1:8089',
      OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_BEARER_TOKEN: 'b'.repeat(48),
      OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_CALLER_ID: 'workflow-runner-v2',
      OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN: 'http://127.0.0.1:8082',
      OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_BEARER_TOKEN: runAuthorityToken,
      OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_BEARER_SHA256: createHash('sha256')
        .update(runAuthorityToken, 'utf8')
        .digest('hex'),
      OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_CALLER_ID: 'workflow-runner-v2',
      OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_BUILD_SHA: 'd'.repeat(64),
    } satisfies NodeJS.ProcessEnv;

    expect(() => loadWorkflowRunnerV2WorkerConfig({})).toThrowError(/runtime-delivery/u);
    expect(() =>
      loadWorkflowRunnerV2WorkerConfig({ OPENSLACK_WORKFLOW_RUNNER_ENABLED: '1' }),
    ).toThrowError(/runtime-delivery/u);
    expect(() =>
      loadWorkflowRunnerV2WorkerConfig({
        ...complete,
        OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ENABLED: '0',
      }),
    ).toThrowError(/run authority/u);
    expect(loadWorkflowRunnerV2WorkerConfig(complete)).toMatchObject({
      enabled: true,
      workspaceId: 'workspace.v2',
      workspaceRoot,
      runAuthority: {
        origin: 'http://127.0.0.1:8082',
        callerId: 'workflow-runner-v2',
        expectedBuildHash: 'd'.repeat(64),
      },
    });
    const clusterEnvironment = {
      ...complete,
      OPENSLACK_WORKFLOW_RUNNER_V2_ORIGIN_POLICY: 'cluster-service-v1',
      OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_ORIGIN_PIN:
        'http://workflow-runner.openslack-qualification.svc.cluster.local:8081',
      OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN_PIN:
        'http://workflow-control-budget.openslack-qualification.svc.cluster.local:8085',
      OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN_PIN:
        'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
      OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_ORIGIN:
        'http://workflow-runner.openslack-qualification.svc.cluster.local:8081',
      OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN:
        'http://workflow-control-budget.openslack-qualification.svc.cluster.local:8085',
      OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN:
        'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
    } satisfies NodeJS.ProcessEnv;
    expect(loadWorkflowRunnerV2WorkerConfig(clusterEnvironment)).toMatchObject({
      originGuard: { policy: 'cluster-service-v1' },
      runtimeDelivery: {
        companionOrigin: 'http://workflow-runner.openslack-qualification.svc.cluster.local:8081',
        budgetOrigin:
          'http://workflow-control-budget.openslack-qualification.svc.cluster.local:8085',
      },
      runAuthority: {
        origin: 'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
      },
    });
    const swappedBudget = {
      ...clusterEnvironment,
      OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN:
        'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
    };
    expect(() => loadWorkflowRunnerV2WorkerConfig(swappedBudget)).toThrow(
      /not authorized for its role|origin is invalid/u,
    );
    expect(
      loadWorkflowRunnerV2WorkerConfig({
        ...clusterEnvironment,
        OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN_PIN:
          'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
        OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN:
          'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
      }).runtimeDelivery?.budgetOrigin,
    ).toBe('http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082');
    const sharedOrigin = 'http://workflow-runner.openslack-qualification.svc.cluster.local:8081';
    expect(() =>
      loadWorkflowRunnerV2WorkerConfig({
        ...clusterEnvironment,
        OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN: sharedOrigin,
      }),
    ).toThrow(/not authorized for its role|origin is invalid/u);
    expect(
      loadWorkflowRunnerV2WorkerConfig({
        ...clusterEnvironment,
        OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN_PIN: sharedOrigin,
        OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN: sharedOrigin,
      }).runAuthority?.origin,
    ).toBe(sharedOrigin);
    const { OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN_PIN: _omitted, ...withoutPin } =
      clusterEnvironment;
    expect(() => loadWorkflowRunnerV2WorkerConfig(withoutPin)).toThrow(/independent role pins/u);
    expect(() =>
      loadWorkflowRunnerV2WorkerConfig({
        ...complete,
        OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN_PIN:
          'http://workflow-control-budget.openslack-qualification.svc.cluster.local:8085',
      }),
    ).toThrow(/provided together/u);
    for (const invalid of [
      { OPENSLACK_WORKFLOW_RUNNER_V2_ORIGIN_POLICY: 'cluster' },
      { OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN: 'http://127.0.0.1:8082' },
      {
        OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN:
          'http://kubernetes.default.svc.cluster.local:443',
      },
      {
        OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN:
          'http://workflow-control-budget.openslack-qualification.svc.cluster.local:8085/path',
      },
    ]) {
      expect(() => loadWorkflowRunnerV2WorkerConfig({ ...clusterEnvironment, ...invalid })).toThrow(
        WorkflowRunnerWorkerConfigError,
      );
    }
  });

  it('rejects a TypeScript-owned descriptor before constructing a projection', async () => {
    const goDescriptor = v2Descriptor(0);
    const tsDescriptor: WorkflowRunnerV2ExecutionDescriptor = {
      ...goDescriptor,
      authorityRoute: {
        backend: 'ts-local',
        authority: 'typescript',
        routingEpoch: 17,
        authorityBuildHash: 'd'.repeat(64),
      },
    };
    const workflow = { meta: manifest } as WorkflowModule;
    const context = {} as WorkflowRunnerV2ExecutionContext;

    await expect(
      executeWorkflowRunnerV2AuthorityJob(
        workflow,
        tsDescriptor,
        context,
        resolve('.'),
        {} as WorkflowRunnerV2BudgetAuthorityBoundary,
        mutableRunAuthority(goDescriptor),
      ),
    ).rejects.toThrowError(/only Go-owned Workflow Control/u);
  });

  it('reads and hashes the sealed source during prepare without dynamically importing it', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'openslack-runner-worker-'));
    roots.push(workspaceRoot);
    const sourceDirectory = join(workspaceRoot, '.openslack', 'workflows');
    const sourcePath = join(sourceDirectory, 'sealed-test.js');
    await mkdir(sourceDirectory, { recursive: true });
    await writeFile(sourcePath, sourceBytes);

    const loader = createSealedWorkflowRunnerV2SourceLoader(workspaceRoot);
    const prepared = await loader.prepare(v2Descriptor(0));

    expect(prepared).toMatchObject({
      path: await realpath(sourcePath),
      bytes: sourceBytes,
    });
  });

  it('rejects builtin v2 sources before resolving or reading a catalog path', async () => {
    const builtinV2 = {
      ...v2Descriptor(0),
      workflowSource: 'builtin' as const,
    };
    const unavailableRoot = join(tmpdir(), 'openslack-runner-builtin-root-must-not-exist');

    await expect(
      createSealedWorkflowRunnerV2SourceLoader(unavailableRoot).prepare(builtinV2),
    ).rejects.toThrow('Sealed workflow runners do not support builtin workflow sources.');
  });

  it('initializes only missing runs, resumes paused states, and rejects automatic replay', () => {
    expect(classifyWorkflowRunnerRunState('run.worker.1', false, null)).toBe('initialize');
    for (const status of ['paused', 'paused_waiting_approval', 'resuming'] as const) {
      expect(classifyWorkflowRunnerRunState('run.worker.1', true, status)).toBe('resume');
    }
    for (const status of ['running', 'completed', 'failed', 'cancelled'] as const) {
      expect(() => classifyWorkflowRunnerRunState('run.worker.1', true, status)).toThrowError(
        WorkflowRunnerRunStateError,
      );
    }
    expect(() => classifyWorkflowRunnerRunState('run.worker.1', true, null)).toThrow(
      /operator recovery/u,
    );
  });

  it('accepts a Windows 8.3 alias for the same non-reparse workflow catalog', async () => {
    if (process.platform !== 'win32') return;
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'openslack-runner-long-worker-root-'));
    roots.push(workspaceRoot);
    const sourceDirectory = join(workspaceRoot, '.openslack', 'workflows');
    await mkdir(sourceDirectory, { recursive: true });
    await writeFile(join(sourceDirectory, 'sealed-test.js'), sourceBytes);
    const shortRoot = shortWindowsPath(workspaceRoot);
    if (shortRoot.toUpperCase() === workspaceRoot.toUpperCase()) return;

    const prepared = await createSealedWorkflowRunnerV2SourceLoader(shortRoot).prepare(
      v2Descriptor(0),
    );
    expect(prepared).toMatchObject({
      path: join(await realpath(workspaceRoot), '.openslack', 'workflows', 'sealed-test.js'),
      bytes: sourceBytes,
    });
  }, 30_000);

  it.each([
    ['static import', 'import value from "./unbound.js";'],
    ['side-effect import', 'import "./unbound.js";'],
    ['type import', 'import type { Value } from "./unbound.js";'],
    ['dynamic import', 'const value = import("./unbound.js");'],
    ['comment-separated dynamic import', 'const value = import/* gap */("./unbound.js");'],
    ['require call', 'const value = require("./unbound.cjs");'],
    ['escaped require call', 'const value = requ\\u0069re("./unbound.cjs");'],
    ['export-from', 'export { value } from "./unbound.js";'],
    ['comment-separated export-from', 'export/* gap */{ value }/* gap */from "./unbound.js";'],
    ['star export-from', 'export * as values from "./unbound.js";'],
    ['template-expression import', 'const value = `${import("./unbound.js")}`;'],
    ['eval import string', 'eval("import(\\\"./unbound.js\\\")");'],
    ['Function import string', 'Function("return import(\\\"./unbound.js\\\")")();'],
    ['eval require string', 'eval("require(\\\"./unbound.cjs\\\")");'],
    ['Node builtin module loader', 'const fs = process.getBuiltinModule("node:fs");'],
    [
      'global Node builtin module loader',
      'const childProcess = globalThis.process.getBuiltinModule("node:child_process");',
    ],
    ['escaped Node builtin module loader', 'const fs = pro\\u0063ess.getBuiltinModule("node:fs");'],
  ])('rejects %s during prepare before lease acceptance', async (_name, source) => {
    const sourceBytes = Buffer.from(source, 'utf8');
    const { loader } = await sealedSourceLoader(sourceBytes);

    await expect(loader.prepare(v2Descriptor(0, sourceBytes))).rejects.toThrow(
      /may not (?:contain static or dynamic imports|dynamically evaluate|reference (?:Node process or global module-loader surfaces|require)|re-export)/u,
    );
  });

  it('does not mistake comments, string/template bodies, regexes, or import.meta for imports', async () => {
    const inert = Buffer.from(
      [
        '// import value from "./comment.js"; require("./comment.cjs")',
        '/* export { value } from "./comment.js"; */',
        'const quoted = "import(\\\"./string.js\\\") require(\\\"./string.cjs\\\")";',
        'const templated = `export { value } from "./template.js"; import("./template.js")`;',
        'const pattern = /import\\(require\\(export from/gu;',
        'const location = import.meta.url;',
        `export const meta = ${JSON.stringify(manifest)};`,
        'export async function run() { return { status: "completed" }; }',
      ].join('\n'),
      'utf8',
    );
    const { loader, sourcePath } = await sealedSourceLoader(inert);

    await expect(loader.prepare(v2Descriptor(0, inert))).resolves.toMatchObject({
      path: sourcePath,
      bytes: inert,
    });
  });

  it('rejects an ordinary workflow catalog below an ancestor reparse or symlink', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'openslack-runner-worker-ancestor-'));
    roots.push(parent);
    const target = join(parent, 'target');
    const targetWorkspace = join(target, 'workspace');
    const sourceDirectory = join(targetWorkspace, '.openslack', 'workflows');
    const alias = join(parent, 'alias');
    await mkdir(sourceDirectory, { recursive: true });
    await writeFile(join(sourceDirectory, 'sealed-test.js'), sourceBytes);
    await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir');

    const loader = createSealedWorkflowRunnerV2SourceLoader(join(alias, 'workspace'));
    await expect(loader.prepare(v2Descriptor(0))).rejects.toThrow(
      /(?:reparse component|canonical and non-symlinked)/u,
    );
  });

  it('rejects a source replacement between prepare and post-receipt load', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'openslack-runner-worker-'));
    roots.push(workspaceRoot);
    const sourceDirectory = join(workspaceRoot, '.openslack', 'workflows');
    const sourcePath = join(sourceDirectory, 'sealed-test.js');
    await mkdir(sourceDirectory, { recursive: true });
    const first = workflowSource(1);
    await writeFile(sourcePath, first);

    const loader = createSealedWorkflowRunnerV2SourceLoader(workspaceRoot);
    const prepared = await loader.prepare(v2Descriptor(0, first));
    await writeFile(sourcePath, workflowSource(2));

    await expect(loader.load(prepared, v2Descriptor(0, first))).rejects.toMatchObject({
      code: 'WORKFLOW_SOURCE_EVIDENCE_INVALID',
      reasonCode: 'SOURCE_DRIFT',
      identities: { domain: 'runner-v2-source', stored: v2Descriptor(0, first).workflowSourceHash },
    });
  });

  it('reports imported manifest mismatch as typed evidence without source content', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'openslack-worker-manifest-'));
    roots.push(workspaceRoot);
    const directory = join(workspaceRoot, '.openslack', 'workflows');
    await mkdir(directory, { recursive: true });
    const source = workflowSource(1);
    await writeFile(join(directory, 'sealed-test.mjs'), source);
    const descriptor = { ...v2Descriptor(0, source), manifestHash: 'f'.repeat(64) };
    const loader = createSealedWorkflowRunnerV2SourceLoader(workspaceRoot);
    const prepared = await loader.prepare(descriptor);
    await expect(loader.load(prepared, descriptor)).rejects.toMatchObject({
      reasonCode: 'MANIFEST_DRIFT',
      identities: { domain: 'runner-v2-manifest', stored: 'f'.repeat(64) },
    });
  });

  it.each([false, true])(
    'diagnoses file replacement after import (identical bytes: %s)',
    async (identical) => {
      const workspaceRoot = await mkdtemp(join(tmpdir(), 'openslack-worker-after-import-'));
      roots.push(workspaceRoot);
      const directory = join(workspaceRoot, '.openslack', 'workflows');
      await mkdir(directory, { recursive: true });
      const path = join(directory, 'sealed-test.mjs');
      const source = workflowSource(1);
      await writeFile(path, source);
      const original = fileLoader.loadWorkflowFile;
      vi.spyOn(fileLoader, 'loadWorkflowFile').mockImplementationOnce(async (...args) => {
        const loaded = await original(...args);
        const replacement = join(directory, 'replacement.mjs');
        await writeFile(replacement, identical ? source : workflowSource(2));
        await rename(replacement, path);
        return loaded;
      });
      const descriptor = v2Descriptor(0, source);
      const loader = createSealedWorkflowRunnerV2SourceLoader(workspaceRoot);
      const prepared = await loader.prepare(descriptor);
      await expect(loader.load(prepared, descriptor)).rejects.toMatchObject({
        reasonCode: identical ? 'SOURCE_IDENTITY_DRIFT' : 'SOURCE_DRIFT',
      });
    },
  );

  it('bounds source-error stderr to fixed classifications and valid digests', () => {
    const error = new WorkflowSourceEvidenceError(
      'SOURCE_DRIFT',
      'private source or provider reply',
      {
        domain: 'runner-v2-source',
        stored: 'a'.repeat(64),
        current: 'private reply',
      },
    );
    const diagnostic = boundedDiagnostic(error);
    expect(JSON.parse(diagnostic)).toMatchObject({
      reasonCode: 'SOURCE_DRIFT',
      stored: 'a'.repeat(64),
    });
    expect(diagnostic).not.toContain('private');
    expect(JSON.parse(diagnostic)).not.toHaveProperty('current');
  });

  it.each(['reasonCode', 'identities'])('never invokes a source-error %s accessor', (field) => {
    const error = new WorkflowSourceEvidenceError('SOURCE_DRIFT', 'PRIVATE_MESSAGE');
    const getter = vi.fn(() => {
      throw new Error('PRIVATE_GETTER');
    });
    Object.defineProperty(error, field, { get: getter });
    let diagnostic = '';
    expect(() => {
      diagnostic = boundedDiagnostic(error);
    }).not.toThrow();
    expect(getter).not.toHaveBeenCalled();
    expect(diagnostic).not.toContain('PRIVATE');
    expect(JSON.parse(diagnostic).code).toBe('WORKFLOW_SOURCE_EVIDENCE_INVALID');
  });

  it('does not invoke nested identity getters while formatting stderr', () => {
    const getter = vi.fn(() => {
      throw new Error('PRIVATE_IDENTITY');
    });
    const identities = Object.defineProperties(
      {},
      {
        domain: { get: getter },
        stored: { get: getter },
        current: { get: getter },
      },
    );
    const error = new WorkflowSourceEvidenceError('SOURCE_DRIFT', 'PRIVATE_MESSAGE');
    Object.defineProperty(error, 'identities', { value: identities });
    expect(() => boundedDiagnostic(error)).not.toThrow();
    expect(getter).not.toHaveBeenCalled();
    expect(boundedDiagnostic(error)).not.toContain('PRIVATE');
  });

  it.each(['proxy', 'prototype-proxy'])(
    'does not trigger a %s during stderr classification',
    (kind) => {
      const trap = vi.fn(() => {
        throw new Error('PRIVATE_PROXY');
      });
      const error = new WorkflowSourceEvidenceError('SOURCE_DRIFT', 'PRIVATE_MESSAGE');
      const value =
        kind === 'proxy'
          ? new Proxy(error, { get: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap })
          : Object.setPrototypeOf(
              error,
              new Proxy({}, { get: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap }),
            );
      expect(() => boundedDiagnostic(value)).not.toThrow();
      expect(boundedDiagnostic(value)).not.toContain('PRIVATE');
      expect(trap).not.toHaveBeenCalled();
    },
  );

  it('does not invoke generic error name/code getters or publish arbitrary data as a diagnostic code', () => {
    const getter = vi.fn(() => {
      throw new Error('PRIVATE_GENERIC_GETTER');
    });
    const error = new Error('PRIVATE_MESSAGE', { cause: 'PRIVATE_CAUSE' });
    Object.defineProperties(error, { name: { get: getter }, code: { get: getter } });
    expect(boundedDiagnostic(error)).toBe('[WORKFLOW_RUNNER_WORKER_FAILED] Error\n');
    expect(getter).not.toHaveBeenCalled();
    const untrusted = Object.assign(new Error('PRIVATE_MESSAGE'), {
      name: 'PRIVATE_NAME',
      code: 'PRIVATE_SOURCE_SENTINEL',
    });
    expect(boundedDiagnostic(untrusted)).toBe('[WORKFLOW_RUNNER_WORKER_FAILED] Error\n');
  });

  it('initializes a Go-owned run from the real sealed loader identity', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'openslack-runner-identity-'));
    roots.push(workspaceRoot);
    const sourceDirectory = join(workspaceRoot, '.openslack', 'workflows');
    await mkdir(sourceDirectory, { recursive: true });
    const source = workflowSource(1);
    await writeFile(join(sourceDirectory, 'sealed-test.mjs'), source);
    const descriptor = v2Descriptor(0, source);
    const loader = createSealedWorkflowRunnerV2SourceLoader(workspaceRoot);
    const workflow = await loader.load(await loader.prepare(descriptor), descriptor);

    expect(workflow.hash).toBe(createHash('sha256').update(source).digest('hex'));
    expect(resolveWorkflowIdentityHash(workflow)).toBe(descriptor.workflowSourceHash);
    const unexpected = async (): Promise<never> => {
      throw new Error('This local identity test must not call providers or effects.');
    };
    const context: WorkflowRunnerV2ExecutionContext = {
      signal: new AbortController().signal,
      resumeOffer: null,
      resumeGeneration: 0,
      checkpointAuthority: createWorkflowCheckpointLeaseAuthority({
        workspaceId: descriptor.workspaceId,
        jobId: 'job.identity',
        workflowRunId: descriptor.workflowRunId,
        attemptId: 'attempt.identity',
        leaseId: 'lease.identity',
        fencingToken: 1,
        correlationId: descriptor.correlationId,
        runnerBuildHash: 'c'.repeat(64),
        workflowSourceHash: descriptor.workflowSourceHash,
        manifestHash: descriptor.manifestHash,
        inputHash: descriptor.inputHash,
      }),
      checkpointCommit: unexpected,
      reserveBudget: unexpected,
      reportBudgetUsage: unexpected,
      authorizeEffect: unexpected,
      reportEffectOutcome: unexpected,
    };
    const authority = mutableRunAuthority(descriptor);
    await expect(
      executeWorkflowRunnerV2AuthorityJob(
        workflow,
        descriptor,
        context,
        workspaceRoot,
        { callerId: 'workflow-runner-v2', client: {} as never },
        authority,
      ),
    ).resolves.toMatchObject({ status: 'completed', runId: descriptor.workflowRunId });
    const reader = new RunStore({
      access: 'read-only',
      baseDir: resolveWorkflowRunProjectionRoot(workspaceRoot, 'go'),
    });
    expect(await reader.loadMeta(descriptor.workflowRunId)).toMatchObject({
      manifestHash: descriptor.workflowSourceHash,
    });
    expect(await authority.read(descriptor.workflowRunId, descriptor.authorityRoute)).toMatchObject(
      {
        state: 'completed',
        workflowSourceHash: descriptor.workflowSourceHash,
      },
    );
  }, 30_000);

  it('cache-busts ESM by full source hash across sequential source revisions', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'openslack-runner-worker-'));
    roots.push(workspaceRoot);
    const sourceDirectory = join(workspaceRoot, '.openslack', 'workflows');
    const sourcePath = join(sourceDirectory, 'sealed-test.js');
    await mkdir(sourceDirectory, { recursive: true });
    const loader = createSealedWorkflowRunnerV2SourceLoader(workspaceRoot);

    const first = workflowSource(1);
    await writeFile(sourcePath, first);
    const firstDescriptor = v2Descriptor(0, first);
    const firstWorkflow = await loader.load(await loader.prepare(firstDescriptor), firstDescriptor);
    expect(await firstWorkflow.run!({} as never, {})).toMatchObject({ revision: 1 });

    const second = workflowSource(2);
    await writeFile(sourcePath, second);
    const secondDescriptor = v2Descriptor(0, second);
    const secondWorkflow = await loader.load(
      await loader.prepare(secondDescriptor),
      secondDescriptor,
    );
    expect(await secondWorkflow.run!({} as never, {})).toMatchObject({ revision: 2 });
  }, 15_000);
});

async function sealedSourceLoader(source: Uint8Array) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'openslack-runner-worker-'));
  roots.push(workspaceRoot);
  const sourceDirectory = join(workspaceRoot, '.openslack', 'workflows');
  const sourcePath = join(sourceDirectory, 'sealed-test.js');
  await mkdir(sourceDirectory, { recursive: true });
  await writeFile(sourcePath, source);
  return {
    loader: createSealedWorkflowRunnerV2SourceLoader(workspaceRoot),
    sourcePath: await realpath(sourcePath),
  };
}

function workflowSource(revision: number): Buffer {
  return Buffer.from(
    `export const meta = ${JSON.stringify(manifest)};\n` +
      `export async function run() { return { status: "completed", revision: ${revision} }; }\n`,
    'utf8',
  );
}
