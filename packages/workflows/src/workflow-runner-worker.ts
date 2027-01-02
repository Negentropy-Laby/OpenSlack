import {
  bindWorkflowSourceIdentity,
  compareWorkflowBinding,
} from './internal/workflow-identity.js';
import { createHash } from 'node:crypto';
import {
  WorkflowSourceEvidenceError,
  workflowSourceEvidenceProjection,
  workflowDiagnosticOwnValue,
  workflowDiagnosticHasPrototype,
} from './internal/workflow-source-snapshot.js';
import { constants as fsConstants, writeSync, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import type {
  ProviderAttemptPort,
  ProviderAttemptReservation,
  ProviderAttemptReserveInput,
  ProviderUsageReceipt,
} from '@openslack/agent-runtime';
import { buildProviderUsageIdentityHashes } from '@openslack/agent-runtime';
import { DurableHostModuleTransitionPort, FileHostModuleStateStore } from '@openslack/host-runtime';
import {
  WORKFLOW_BINDING_HASH_REGEX,
  SAFE_IDENTIFIER_REGEX,
} from './internal/workflow-binding-field-rules.js';
import { loadWorkflowFile } from './internal/workflow-file-loader.js';
import {
  checkpointEvidence,
  resumeEvidence,
} from './internal/workflow-runner-checkpoint-evidence.js';
import { WorkflowRunnerResumeSourceStore } from './internal/workflow-runner-resume-source.js';
import { workflowCheckpointBindingFromAuthority } from './internal/workflow-checkpoint-lease-authority.js';
import {
  createWorkflowSendAdmissionPort,
  checkWorkflowSendCache,
  recordWorkflowSendCache,
  readWorkflowSendCampaign,
  assertWorkflowSendGoFrontier,
  type WorkflowSendGoFrontier,
  WORKFLOW_SEND_ADMISSION_CODES,
} from './internal/workflow-send-admission.js';
import type { RunStore } from './run-store.js';
import type { RunResult, WorkflowMeta, WorkflowModule } from './types.js';
import type { WorkflowHostModulePort } from './workflow-capability.js';
import {
  WORKFLOW_BUDGET_AUTHORITY,
  WORKFLOW_BUDGET_AUTHORITY_CONTRACT_VERSION,
  WORKFLOW_BUDGET_AUTHORITY_GO_CLAIM,
  WORKFLOW_BUDGET_AUTHORITY_GO_ROLE,
  WORKFLOW_BUDGET_AUTHORITY_WRITER,
  WORKFLOW_BUDGET_PROVIDER_USAGE_SCHEMA,
  WORKFLOW_BUDGET_RESERVE_REQUEST_SCHEMA,
  WORKFLOW_BUDGET_SETTLEMENT_REQUEST_SCHEMA,
  hashWorkflowBudgetAuthorityValue,
  parseWorkflowBudgetAuthorityBytes,
  prepareWorkflowBudgetAuthorityRequest,
  workflowBudgetAuthorityChargeNanoUsd,
  type WorkflowBudgetReserveDecision,
  type WorkflowBudgetReserveRequest,
  type WorkflowBudgetSettlementRequest,
  type WorkflowBudgetPreparedRequest,
} from './workflow-budget-authority-contract.js';
import {
  workflowCheckpointBytesHash,
  workflowCheckpointHash,
  type WorkflowCheckpointControlState,
} from './workflow-checkpoint-shadow-contract.js';
import {
  WorkflowControlAuthorityHttpClient,
  type WorkflowControlAuthorityPort,
  type WorkflowControlResumeAuthorityPort,
  type WorkflowControlAuthorityRunRead,
} from './workflow-control-authority-client.js';
import { canonicalWorkflowControlAuthorityJson } from './workflow-control-authority-contract.js';
import type { WorkflowControlAuthorityMessage } from './workflow-control-authority-contract.js';
import { isWorkflowControlBearerToken } from './workflow-control-routing-identity.js';
import { resolveWorkflowRunProjectionRoot } from './workflow-run-projection.js';
import { assertWorkflowRunPathId } from './workflow-run-read-errors.js';
import { createWorkflowRunnerAuthorityBindingClient } from './workflow-runner-authority-binding-client.js';
import {
  recoveryConflict,
  type WorkflowRunRecoveryEvidencePort,
} from './workflow-run-recovery-evidence.js';
import type {} from './workflow-runner-authority-binding-contract.js';
import { WorkflowRunnerAuthorityBindingJournal } from './workflow-runner-authority-binding-journal.js';
import { WorkflowRunnerAuthorityBindingRuntime } from './workflow-runner-authority-binding-runtime.js';
import {
  createWorkflowRunnerBudgetAuthorityClient,
  type WorkflowRunnerBudgetAuthorityClient,
} from './workflow-runner-budget-authority-client.js';
import {
  createWorkflowRunnerOriginGuard,
  resolveWorkflowRunnerOrigin,
  type WorkflowRunnerOriginGuard,
  type WorkflowRunnerOriginRole,
} from './workflow-runner-control-http.js';
import { WorkflowRunnerDescriptorStore } from './workflow-runner-descriptor-store.js';
import { classifyWorkflowRunnerRunState } from './workflow-runner-run-state.js';
import type { WorkflowRunnerRunStateError } from './workflow-runner-run-state.js';
import {
  createWorkflowRunnerCheckpointSourceAdapter,
  createWorkflowRunnerPreparedBudgetSourceAdapter,
  createWorkflowRunnerResumeSourceAdapter,
  WorkflowRunnerV2AuthoritySources,
  type WorkflowRunnerV2AuthoritySourceFactories,
} from './workflow-runner-runtime-authorities.js';
import { assertWorkflowRunnerSourceIsSelfContained } from './workflow-runner-source-policy.js';
import {
  hashWorkflowRunnerV2Manifest,
  hashWorkflowRunnerV2Source,
  WORKFLOW_RUNNER_V2_DESCRIPTOR_CODEC,
  type WorkflowRunnerV2ExecutionDescriptor,
} from './workflow-runner-v2-descriptor.js';
import { createWorkflowRunnerV2EffectAuthorizationPort } from './workflow-runner-v2-effect-authorization.js';
import {
  decodeWorkflowRunnerV2Frame,
  WorkflowRunnerV2JsonlDecoder,
} from './workflow-runner-v2-framing.js';
import { WorkflowRunnerV2GoProjectionRunStore } from './workflow-runner-v2-go-projection-store.js';
import { createWorkflowRunnerV2RuntimeAdmissionClient } from './workflow-runner-v2-runtime-admission.js';
import { WorkflowRunnerV2RuntimeDelivery } from './workflow-runner-v2-runtime-delivery.js';
import {
  WorkflowRunnerV2Session,
  workflowRunnerV2BudgetDecisionMatchesRequest,
  type WorkflowRunnerV2ExecutionContext,
  type WorkflowRunnerV2RuntimeDeliveryPort,
  type WorkflowRunnerV2SourceLoader,
  type WorkflowRunnerV2SessionError,
} from './workflow-runner-v2-session.js';

export const WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_ENABLED_ENV =
  'WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_ENABLED' as const;
export const WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ENABLED_ENV =
  'OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ENABLED' as const;
export const WORKFLOW_RUNNER_V2_ORIGIN_POLICY_ENV =
  'OPENSLACK_WORKFLOW_RUNNER_V2_ORIGIN_POLICY' as const;
export const WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_ORIGIN_PIN_ENV =
  'OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_ORIGIN_PIN' as const;
export const WORKFLOW_RUNNER_V2_BUDGET_ORIGIN_PIN_ENV =
  'OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN_PIN' as const;
export const WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN_PIN_ENV =
  'OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN_PIN' as const;
export const WORKFLOW_RUNNER_HOST_MODULE_TRANSPORT_ENV =
  'OPENSLACK_WORKFLOW_RUNNER_HOST_MODULE_TRANSPORT' as const;

export interface WorkflowRunnerV2WorkerConfig {
  readonly enabled: true;
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  /** Writable root for run projections and local mutable state; defaults to workspaceRoot. */
  readonly stateRoot?: string;
  readonly descriptorRoot: string;
  readonly runnerBuildHash: string;
  /** Required for cluster origins; absent legacy loopback config remains loopback-only. */
  readonly originGuard?: WorkflowRunnerOriginGuard;
  readonly runtimeDelivery: {
    readonly companionOrigin: string;
    readonly companionBearerToken: string;
    readonly journalRoot: string;
    readonly budgetOrigin: string;
    readonly budgetBearerToken: string;
    readonly budgetCallerId: string;
  };
  readonly runAuthority: {
    readonly origin: string;
    readonly bearerToken: string;
    readonly callerId: string;
    readonly expectedBuildHash: string;
  };
  /** Explicit host-owned module port injected by the worker composition; never serialized. */
  readonly hostModules?: WorkflowHostModulePort;
}

export class WorkflowRunnerWorkerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowRunnerWorkerConfigError';
  }
}

export { WorkflowRunnerRunStateError } from './workflow-runner-run-state.js';

interface PreparedWorkflowSource {
  readonly path: string;
  readonly bytes: Buffer;
  readonly identity: string;
}

const SAFE_ID = SAFE_IDENTIFIER_REGEX;
const HASH = WORKFLOW_BINDING_HASH_REGEX;
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const SOURCE_EXTENSIONS = Object.freeze(['.js', '.mjs', '.ts'] as const);
const NO_FOLLOW = process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0);

function sameSourceIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function sameFilesystemObject(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sourceIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function assertNoWindowsReparseComponents(path: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const root = parse(path).root;
  const components = relative(root, path).split(sep).filter(Boolean);
  let current = root;
  for (const component of components) {
    current = join(current, component);
    const linked = await lstat(current, { bigint: true });
    const canonical = await realpath(current);
    const resolved = await lstat(canonical, { bigint: true });
    if (linked.isSymbolicLink() || !sameFilesystemObject(linked, resolved)) {
      throw new Error('Sealed workflow path contains a reparse component.');
    }
  }
}

async function readSealedWorkflowSource(path: string): Promise<{
  readonly bytes: Buffer;
  readonly stat: BigIntStats;
}> {
  await assertNoWindowsReparseComponents(path);
  const linked = await lstat(path, { bigint: true });
  const canonical = await realpath(path);
  const canonicalStat = await lstat(canonical, { bigint: true });
  if (
    !linked.isFile() ||
    linked.isSymbolicLink() ||
    linked.size > BigInt(MAX_SOURCE_BYTES) ||
    !canonicalStat.isFile() ||
    canonicalStat.isSymbolicLink() ||
    (process.platform === 'win32'
      ? !sameFilesystemObject(linked, canonicalStat)
      : canonical !== path)
  ) {
    throw new Error('Sealed workflow source is unsafe or exceeds its byte limit.');
  }
  const handle = await open(path, fsConstants.O_RDONLY | NO_FOLLOW);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameSourceIdentity(linked, opened)) {
      throw new Error('Sealed workflow source changed before it was opened.');
    }
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    if (offset !== bytes.length) {
      throw new Error('Sealed workflow source ended unexpectedly.');
    }
    const after = await handle.stat({ bigint: true });
    if (!sameSourceIdentity(opened, after)) {
      throw new Error('Sealed workflow source changed while it was read.');
    }
    return Object.freeze({ bytes, stat: after });
  } finally {
    await handle.close();
  }
}

function absolutePath(value: string | undefined, name: string): string {
  if (!value || !isAbsolute(value) || resolve(value) !== value || value.includes('\0')) {
    throw new WorkflowRunnerWorkerConfigError(`${name} must be a normalized absolute path.`);
  }
  return value;
}

function workerOrigin(
  value: string | undefined,
  name: string,
  guard: WorkflowRunnerOriginGuard | undefined,
  role: WorkflowRunnerOriginRole,
): string {
  return resolveWorkflowRunnerOrigin(
    value ?? '',
    guard,
    role,
    (message) => {
      throw new WorkflowRunnerWorkerConfigError(message);
    },
    {
      invalid: `${name} is not a valid authorized origin.`,
      nonLoopback:
        guard === undefined
          ? `${name} must be an exact loopback HTTP origin.`
          : `${name} is not authorized for its role.`,
    },
  );
}

export function loadWorkflowRunnerV2WorkerConfig(
  environment: NodeJS.ProcessEnv = process.env,
): WorkflowRunnerV2WorkerConfig {
  if (environment[WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_ENABLED_ENV] !== '1') {
    throw new WorkflowRunnerWorkerConfigError(
      'Workflow runner v2 requires the complete runtime-delivery profile.',
    );
  }
  if (environment[WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ENABLED_ENV] !== '1') {
    throw new WorkflowRunnerWorkerConfigError(
      'Workflow runner v2 requires the Workflow Control run authority.',
    );
  }
  const workspaceId = environment.OPENSLACK_WORKFLOW_RUNNER_WORKSPACE_ID;
  const runnerBuildHash = environment.OPENSLACK_WORKFLOW_RUNNER_BUILD_HASH;
  if (!workspaceId || !SAFE_ID.test(workspaceId)) {
    throw new WorkflowRunnerWorkerConfigError('V2 worker workspace ID is invalid.');
  }
  if (!runnerBuildHash || !HASH.test(runnerBuildHash)) {
    throw new WorkflowRunnerWorkerConfigError('V2 worker build hash is invalid.');
  }
  const workspaceRoot = absolutePath(
    environment.OPENSLACK_WORKFLOW_RUNNER_WORKSPACE_ROOT,
    'V2 worker workspace root',
  );
  const configuredStateRoot = environment.OPENSLACK_STATE_ROOT?.trim();
  const stateRoot =
    configuredStateRoot === undefined || configuredStateRoot.length === 0
      ? workspaceRoot
      : absolutePath(configuredStateRoot, 'V2 worker state root');
  const hostModuleTransport = environment[WORKFLOW_RUNNER_HOST_MODULE_TRANSPORT_ENV];
  if (
    hostModuleTransport !== undefined &&
    hostModuleTransport !== '' &&
    hostModuleTransport !== 'durable'
  ) {
    throw new WorkflowRunnerWorkerConfigError('V2 worker host-module transport is invalid.');
  }
  const hostModules =
    hostModuleTransport === 'durable'
      ? new DurableHostModuleTransitionPort({
          store: new FileHostModuleStateStore({ rootDir: workspaceRoot }),
        })
      : undefined;
  const companionBearerToken =
    environment.OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_BEARER_TOKEN ?? '';
  const expectedBearerHash =
    environment.OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_BEARER_SHA256 ?? '';
  const budgetBearerToken = environment.OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_BEARER_TOKEN ?? '';
  const budgetCallerId = environment.OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_CALLER_ID ?? '';
  if (
    !isWorkflowControlBearerToken(companionBearerToken) ||
    !HASH.test(expectedBearerHash) ||
    createHash('sha256').update(companionBearerToken, 'utf8').digest('hex') !==
      expectedBearerHash ||
    !isWorkflowControlBearerToken(budgetBearerToken) ||
    !SAFE_ID.test(budgetCallerId)
  ) {
    throw new WorkflowRunnerWorkerConfigError(
      'V2 runtime-delivery bearer or budget caller identity is invalid.',
    );
  }
  const journalRoot = absolutePath(
    environment.OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_JOURNAL_ROOT,
    'V2 runtime-delivery journal root',
  );
  const localStateRoot = join(stateRoot, '.openslack.local');
  if (!within(localStateRoot, journalRoot) || journalRoot === localStateRoot) {
    throw new WorkflowRunnerWorkerConfigError(
      'V2 runtime-delivery journal must be beneath the workspace-local state root.',
    );
  }
  const bearerToken = environment.OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_BEARER_TOKEN ?? '';
  const bearerHash = environment.OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_BEARER_SHA256 ?? '';
  const callerId = environment.OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_CALLER_ID ?? '';
  const expectedBuildHash = environment.OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_BUILD_SHA ?? '';
  if (
    !isWorkflowControlBearerToken(bearerToken) ||
    !HASH.test(bearerHash) ||
    createHash('sha256').update(bearerToken, 'utf8').digest('hex') !== bearerHash ||
    !SAFE_ID.test(callerId) ||
    !HASH.test(expectedBuildHash)
  ) {
    throw new WorkflowRunnerWorkerConfigError('V2 run authority identity is invalid.');
  }
  const companionOrigin = environment.OPENSLACK_WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_ORIGIN ?? '';
  const budgetOrigin = environment.OPENSLACK_WORKFLOW_RUNNER_V2_BUDGET_ORIGIN ?? '';
  const authorityOrigin = environment.OPENSLACK_WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN ?? '';
  const requestedPolicy = environment[WORKFLOW_RUNNER_V2_ORIGIN_POLICY_ENV];
  const companionPin = environment[WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_ORIGIN_PIN_ENV];
  const budgetPin = environment[WORKFLOW_RUNNER_V2_BUDGET_ORIGIN_PIN_ENV];
  const authorityPin = environment[WORKFLOW_RUNNER_V2_RUN_AUTHORITY_ORIGIN_PIN_ENV];
  const hasAnyPin =
    companionPin !== undefined || budgetPin !== undefined || authorityPin !== undefined;
  if (requestedPolicy === undefined ? hasAnyPin : !companionPin || !budgetPin || !authorityPin) {
    throw new WorkflowRunnerWorkerConfigError(
      'V2 worker origin policy and all independent role pins must be provided together.',
    );
  }
  let originGuard: WorkflowRunnerOriginGuard | undefined;
  if (requestedPolicy !== undefined) {
    if (requestedPolicy !== 'loopback' && requestedPolicy !== 'cluster-service-v1') {
      throw new WorkflowRunnerWorkerConfigError('V2 worker origin policy is unsupported.');
    }
    try {
      originGuard = createWorkflowRunnerOriginGuard(requestedPolicy, {
        'runtime-delivery': companionPin!,
        'budget-authority': budgetPin!,
        'run-authority': authorityPin!,
      });
    } catch (error) {
      throw new WorkflowRunnerWorkerConfigError('V2 worker origin policy or role pin is invalid.');
    }
  }
  return Object.freeze({
    enabled: true,
    workspaceId,
    workspaceRoot,
    stateRoot,
    descriptorRoot: absolutePath(
      environment.OPENSLACK_WORKFLOW_RUNNER_DESCRIPTOR_ROOT,
      'V2 worker descriptor root',
    ),
    runnerBuildHash,
    ...(hostModules ? { hostModules } : {}),
    ...(originGuard === undefined ? {} : { originGuard }),
    runtimeDelivery: Object.freeze({
      companionOrigin: workerOrigin(
        companionOrigin,
        'V2 runtime-delivery companion origin',
        originGuard,
        'runtime-delivery',
      ),
      companionBearerToken,
      journalRoot,
      budgetOrigin: workerOrigin(
        budgetOrigin,
        'V2 budget authority origin',
        originGuard,
        'budget-authority',
      ),
      budgetBearerToken,
      budgetCallerId,
    }),
    runAuthority: Object.freeze({
      origin: workerOrigin(
        authorityOrigin,
        'V2 run authority origin',
        originGuard,
        'run-authority',
      ),
      bearerToken,
      callerId,
      expectedBuildHash,
    }),
  });
}

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function sourceRoot(
  workflowSource: Exclude<WorkflowRunnerV2ExecutionDescriptor['workflowSource'], 'builtin'>,
  workspaceRoot: string,
): Promise<string> {
  switch (workflowSource) {
    case 'openslack-project':
      return join(workspaceRoot, '.openslack', 'workflows');
    case 'claude-project':
      return join(workspaceRoot, '.claude', 'workflows');
    case 'claude-user':
      return join(homedir(), '.claude', 'workflows');
  }
}

interface SealedWorkflowDescriptor {
  readonly workflowSource: WorkflowRunnerV2ExecutionDescriptor['workflowSource'];
  readonly workflowId: string;
  readonly workflowVersion: string;
  readonly workflowSourceHash: string;
  readonly manifestHash: string;
}

interface SealedSourcePolicy<TDescriptor extends SealedWorkflowDescriptor> {
  readonly hashSource: (bytes: Uint8Array) => string;
  readonly hashManifest: (manifest: WorkflowMeta) => string;
  readonly beforePrepare?: (descriptor: TDescriptor) => void;
  readonly messages: {
    readonly unsafeRoot: string;
    readonly nonCanonicalRoot: string;
    readonly ambiguousEntry: string;
    readonly unsafeSource: string;
    readonly escapedSource: string;
    readonly changedRoot: string;
    readonly sourceHash: string;
    readonly changedSource: string;
    readonly loadedIdentity: string;
  };
}

function createSealedWorkflowSourceLoaderCore<TDescriptor extends SealedWorkflowDescriptor>(
  workspaceRoot: string,
  policy: SealedSourcePolicy<TDescriptor>,
): {
  readonly prepare: (descriptor: TDescriptor) => Promise<PreparedWorkflowSource>;
  readonly load: (
    prepared: PreparedWorkflowSource,
    descriptor: TDescriptor,
  ) => Promise<WorkflowModule>;
} {
  return Object.freeze({
    async prepare(descriptor: TDescriptor): Promise<PreparedWorkflowSource> {
      policy.beforePrepare?.(descriptor);
      if (descriptor.workflowSource === 'builtin') {
        throw new Error('Sealed workflow runners do not support builtin workflow sources.');
      }
      const root = await sourceRoot(descriptor.workflowSource, workspaceRoot);
      await assertNoWindowsReparseComponents(root);
      const rootBefore = await lstat(root, { bigint: true });
      if (!rootBefore.isDirectory() || rootBefore.isSymbolicLink()) {
        throw new Error(policy.messages.unsafeRoot);
      }
      const rootReal = await realpath(root);
      const rootCanonical = await lstat(rootReal, { bigint: true });
      if (
        !rootCanonical.isDirectory() ||
        rootCanonical.isSymbolicLink() ||
        (process.platform === 'win32'
          ? !sameFilesystemObject(rootBefore, rootCanonical)
          : rootReal !== resolve(root))
      ) {
        throw new Error(policy.messages.nonCanonicalRoot);
      }
      const entries = new Set(await readdir(root));
      const candidates = SOURCE_EXTENSIONS.filter((extension) =>
        entries.has(`${descriptor.workflowId}${extension}`),
      ).map((extension) => join(rootReal, `${descriptor.workflowId}${extension}`));
      if (candidates.length !== 1) {
        throw new Error(policy.messages.ambiguousEntry);
      }
      const path = candidates[0]!;
      const pathBefore = await lstat(path, { bigint: true });
      if (!pathBefore.isFile() || pathBefore.isSymbolicLink()) {
        throw new Error(policy.messages.unsafeSource);
      }
      const canonical = await realpath(path);
      const canonicalStat = await lstat(canonical, { bigint: true });
      if (
        !canonicalStat.isFile() ||
        canonicalStat.isSymbolicLink() ||
        (process.platform === 'win32'
          ? !sameFilesystemObject(pathBefore, canonicalStat)
          : canonical !== path) ||
        !within(rootReal, canonical)
      ) {
        throw new Error(policy.messages.escapedSource);
      }
      const source = await readSealedWorkflowSource(canonical);
      const rootAfter = await lstat(root, { bigint: true });
      if (!sameSourceIdentity(rootBefore, rootAfter)) {
        throw new Error(policy.messages.changedRoot);
      }
      if (policy.hashSource(source.bytes) !== descriptor.workflowSourceHash) {
        throw new WorkflowSourceEvidenceError('SOURCE_DRIFT', policy.messages.sourceHash, {
          domain: 'runner-v2-source',
          stored: descriptor.workflowSourceHash,
          current: policy.hashSource(source.bytes),
        });
      }
      assertWorkflowRunnerSourceIsSelfContained(source.bytes);
      return Object.freeze({
        path: canonical,
        bytes: source.bytes,
        identity: sourceIdentity(source.stat),
      });
    },
    async load(prepared: PreparedWorkflowSource, descriptor: TDescriptor): Promise<WorkflowModule> {
      // This is the first dynamic import on the worker execution path and the
      // session invokes it only after lease_accept has an advancing receipt.
      const beforeImport = await readSealedWorkflowSource(prepared.path);
      if (
        sourceIdentity(beforeImport.stat) !== prepared.identity ||
        !beforeImport.bytes.equals(prepared.bytes) ||
        policy.hashSource(beforeImport.bytes) !== descriptor.workflowSourceHash
      ) {
        throw new WorkflowSourceEvidenceError('SOURCE_DRIFT', policy.messages.changedSource, {
          domain: 'runner-v2-source',
          stored: descriptor.workflowSourceHash,
          current: policy.hashSource(beforeImport.bytes),
        });
      }
      const workflow = await loadWorkflowFile(prepared.path, {
        moduleCacheKey: descriptor.workflowSourceHash,
      });
      // Node cannot atomically import through the already verified file handle
      // on every supported platform. Re-verify immediately after import and
      // fail closed if the path or bytes crossed that residual boundary.
      const afterImport = await readSealedWorkflowSource(prepared.path);
      const currentManifestHash = policy.hashManifest(workflow.meta);
      const currentSourceHash = policy.hashSource(afterImport.bytes);
      const sourceIdentityChanged = sourceIdentity(afterImport.stat) !== prepared.identity;
      const sourceChanged =
        !afterImport.bytes.equals(prepared.bytes) ||
        currentSourceHash !== descriptor.workflowSourceHash;
      if (
        sourceIdentityChanged ||
        sourceChanged ||
        compareWorkflowBinding(
          {
            workflowId: descriptor.workflowId,
            workflowVersion: descriptor.workflowVersion,
            manifestHash: descriptor.manifestHash,
            workflowSourceHash: descriptor.workflowSourceHash,
          },
          {
            workflowId: workflow.meta.name,
            workflowVersion: workflow.meta.version ?? '0.0.0',
            manifestHash: currentManifestHash,
            workflowSourceHash: currentSourceHash,
          },
        ) !== undefined
      ) {
        const manifestChanged = currentManifestHash !== descriptor.manifestHash;
        throw new WorkflowSourceEvidenceError(
          manifestChanged
            ? 'MANIFEST_DRIFT'
            : sourceChanged
              ? 'SOURCE_DRIFT'
              : sourceIdentityChanged
                ? 'SOURCE_IDENTITY_DRIFT'
                : 'LOADER_SOURCE_MISMATCH',
          sourceIdentityChanged && !sourceChanged && !manifestChanged
            ? 'Workflow file identity changed after import, although its source digest is unchanged.'
            : policy.messages.loadedIdentity,
          {
            domain: manifestChanged ? 'runner-v2-manifest' : 'runner-v2-source',
            stored: manifestChanged ? descriptor.manifestHash : descriptor.workflowSourceHash,
            current: manifestChanged ? currentManifestHash : currentSourceHash,
          },
        );
      }
      return bindWorkflowSourceIdentity(workflow, afterImport.bytes, workflow.sourceSnapshot);
    },
  });
}

export function createSealedWorkflowRunnerV2SourceLoader(
  workspaceRoot: string,
): WorkflowRunnerV2SourceLoader<PreparedWorkflowSource, WorkflowModule> {
  return createSealedWorkflowSourceLoaderCore<WorkflowRunnerV2ExecutionDescriptor>(workspaceRoot, {
    hashSource: hashWorkflowRunnerV2Source,
    hashManifest: hashWorkflowRunnerV2Manifest,
    messages: {
      unsafeRoot: 'Sealed v2 workflow catalog root is unsafe.',
      nonCanonicalRoot: 'Sealed v2 workflow catalog root must be canonical and non-symlinked.',
      ambiguousEntry: 'Sealed v2 workflow catalog entry is missing or ambiguous.',
      unsafeSource: 'Sealed v2 workflow source has an unsafe type.',
      escapedSource: 'Sealed v2 workflow source escapes its catalog root.',
      changedRoot: 'Sealed v2 workflow catalog root changed during validation.',
      sourceHash: 'Sealed v2 workflow source hash does not match the descriptor.',
      changedSource: 'Sealed v2 workflow source changed after lease acceptance.',
      loadedIdentity: 'Loaded v2 workflow identity does not match the sealed descriptor.',
    },
  });
}

function installProtocolOnlyStreams(): void {
  const suppressedWrite = ((_chunk: unknown, ...rest: unknown[]) => {
    const callback = rest.find((value) => typeof value === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = suppressedWrite;
  process.stderr.write = suppressedWrite as typeof process.stderr.write;
  console.log = (..._values: unknown[]) => undefined;
  console.info = (..._values: unknown[]) => undefined;
  console.debug = (..._values: unknown[]) => undefined;
  console.warn = (..._values: unknown[]) => undefined;
  console.error = (..._values: unknown[]) => undefined;
}

type WorkerDiagnosticCode =
  | WorkflowRunnerV2SessionError['code']
  | WorkflowRunnerV2BudgetBoundaryError['code']
  | WorkflowRunnerRunStateError['code']
  | 'WORKFLOW_RUNNER_WORKER_FAILED';
const WORKER_DIAGNOSTIC_CODES: Readonly<Record<WorkerDiagnosticCode, true>> = Object.freeze({
  WORKFLOW_RUNNER_V2_SESSION_STATE: true,
  WORKFLOW_RUNNER_V2_SESSION_DIRECTION: true,
  WORKFLOW_RUNNER_V2_REQUIRED_PROTOCOL_UNAVAILABLE: true,
  WORKFLOW_RUNNER_V2_DOWNGRADE_FORBIDDEN: true,
  WORKFLOW_RUNNER_V2_CAPABILITY_MISMATCH: true,
  WORKFLOW_RUNNER_V2_ADMISSION_BINDING_MISMATCH: true,
  WORKFLOW_RUNNER_V2_SESSION_IDENTITY: true,
  WORKFLOW_RUNNER_V2_SESSION_SEQUENCE: true,
  WORKFLOW_RUNNER_V2_RECEIPT_REQUIRED: true,
  WORKFLOW_RUNNER_V2_CONTROL_DECISION_REQUIRED: true,
  WORKFLOW_RUNNER_V2_CONTROL_DECISION_MISMATCH: true,
  WORKFLOW_RUNNER_V2_CONTROL_DECISION_EXPIRED: true,
  WORKFLOW_RUNNER_V2_RECONCILIATION_REQUIRED: true,
  WORKFLOW_RUNNER_V2_TERMINAL_BEFORE_RECEIPT: true,
  WORKFLOW_RUNNER_V2_BUDGET_REJECTED: true,
  WORKFLOW_RUNNER_V2_BUDGET_AUTHORIZATION_MISMATCH: true,
  WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED: true,
  WORKFLOW_RUNNER_RECOVERY_REQUIRED: true,
  WORKFLOW_RUNNER_WORKER_FAILED: true,
});
const WORKER_DIAGNOSTIC_NAMES = Object.freeze([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
  'WorkflowRunnerWorkerConfigError',
  'WorkflowRunnerV2SessionError',
  'WorkflowRunnerV2BudgetBoundaryError',
  'WorkflowRunnerRunStateError',
  'WorkflowSendAdmissionError',
]);

/** @internal Safe stderr representation; does not extend the frozen runner wire protocol. */
export function boundedDiagnostic(error: unknown): string {
  const source = workflowSourceEvidenceProjection(error);
  if (source)
    return (
      JSON.stringify({
        code: source.code,
        reasonCode: source.reasonCode,
        domain: source.identities?.domain,
        stored: source.identities?.stored,
        current: source.identities?.current,
        guidance: 'Reload the reviewed workflow and reconcile the run before retrying.',
      }) + '\n'
    );
  if (!workflowDiagnosticHasPrototype(error, Error.prototype))
    return '[WORKFLOW_RUNNER_WORKER_FAILED] Error\n';
  const rawName = workflowDiagnosticOwnValue(error, 'name');
  const rawCode = workflowDiagnosticOwnValue(error, 'code');
  const name = WORKER_DIAGNOSTIC_NAMES.find((value) => value === rawName) ?? 'Error';
  const code =
    typeof rawCode === 'string' &&
    (Object.hasOwn(WORKER_DIAGNOSTIC_CODES, rawCode) ||
      WORKFLOW_SEND_ADMISSION_CODES.some((code) => code === rawCode))
      ? rawCode
      : 'WORKFLOW_RUNNER_WORKER_FAILED';
  return `[${code}] ${name}\n`;
}

class WorkflowRunnerV2BudgetBoundaryError extends Error {
  constructor(
    readonly code:
      | 'WORKFLOW_RUNNER_V2_BUDGET_REJECTED'
      | 'WORKFLOW_RUNNER_V2_BUDGET_AUTHORIZATION_MISMATCH'
      | 'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
    message: string,
  ) {
    super(message);
    this.name = 'WorkflowRunnerV2BudgetBoundaryError';
  }
}

/** Builds the exact E1 reserve bytes before the reduced frozen runner event is emitted. */
export function prepareWorkflowRunnerV2BudgetReserveSource(input: {
  readonly descriptor: WorkflowRunnerV2ExecutionDescriptor;
  readonly provider: ProviderAttemptReserveInput;
  readonly reservationId: string;
  readonly callId: string;
  readonly expectedAccountRevision: number;
  readonly expectedRunRevision: number;
  readonly callerId: string;
  readonly requestedAt: string;
}) {
  const providerIdentity = buildProviderUsageIdentityHashes(
    input.provider.providerId,
    input.provider.modelId,
    input.provider.providerRunId,
  );
  const request: WorkflowBudgetReserveRequest = {
    schema: WORKFLOW_BUDGET_RESERVE_REQUEST_SCHEMA,
    contractVersion: WORKFLOW_BUDGET_AUTHORITY_CONTRACT_VERSION,
    authority: WORKFLOW_BUDGET_AUTHORITY,
    writer: WORKFLOW_BUDGET_AUTHORITY_WRITER,
    goRole: WORKFLOW_BUDGET_AUTHORITY_GO_ROLE,
    goAuthorityClaim: WORKFLOW_BUDGET_AUTHORITY_GO_CLAIM,
    goAuthorityEligible: false,
    workspaceId: input.descriptor.workspaceId,
    runId: input.descriptor.workflowRunId,
    accountId: input.descriptor.budgetPolicy.accountId,
    reservationId: input.reservationId,
    callId: input.callId,
    providerAttempt: input.provider.providerAttempt,
    expectedProviderHash: providerIdentity.providerHash,
    expectedModelHash: providerIdentity.modelHash,
    expectedProviderRunHash: providerIdentity.runHash,
    correlationId: input.descriptor.correlationId,
    policyHash: input.descriptor.budgetPolicy.policyHash,
    route: input.descriptor.authorityRoute,
    expectedAccountRevision: input.expectedAccountRevision,
    expectedRunRevision: input.expectedRunRevision,
    rateNanoUsdPerToken: input.descriptor.budgetPolicy.rateNanoUsdPerToken,
    requested: {
      tokens: input.provider.requestedTokens,
      nanoUsd: workflowBudgetAuthorityChargeNanoUsd(
        input.provider.requestedTokens,
        input.descriptor.budgetPolicy.rateNanoUsdPerToken,
      ),
      calls: '1',
    },
    requestedAt: input.requestedAt,
  };
  return prepareWorkflowBudgetAuthorityRequest('reserve', request, input.callerId);
}

export interface WorkflowRunnerV2BudgetAuthorityBoundary {
  readonly callerId: string;
  readonly client: WorkflowRunnerBudgetAuthorityClient;
  readonly now?: () => string;
}

function assertWorkflowRunnerBudgetRunHead(
  descriptor: WorkflowRunnerV2ExecutionDescriptor,
  context: WorkflowRunnerV2ExecutionContext,
  head: WorkflowControlAuthorityRunRead,
): void {
  const expectedRecord = {
    schema: 'openslack.workflow_control_authority_run_record.v2' as const,
    workspaceId: descriptor.workspaceId,
    runId: descriptor.workflowRunId,
    workflowId: descriptor.workflowId,
    workflowVersion: descriptor.workflowVersion,
    workflowSourceHash: descriptor.workflowSourceHash,
    manifestHash: descriptor.manifestHash,
    inputHash: descriptor.inputHash,
    route: descriptor.authorityRoute,
    state: head.state,
    revision: head.revision,
    currentPhaseId: head.currentPhaseId,
    currentPhaseIndex: head.currentPhaseIndex,
    resumeGeneration: head.resumeGeneration,
  };
  if (
    head.schema !== 'openslack.workflow_control_authority_read.v2' ||
    head.workspaceId !== descriptor.workspaceId ||
    head.runId !== descriptor.workflowRunId ||
    head.workflowId !== descriptor.workflowId ||
    head.workflowVersion !== descriptor.workflowVersion ||
    head.workflowSourceHash !== descriptor.workflowSourceHash ||
    head.manifestHash !== descriptor.manifestHash ||
    head.inputHash !== descriptor.inputHash ||
    canonicalWorkflowControlAuthorityJson(head.route) !==
      canonicalWorkflowControlAuthorityJson(descriptor.authorityRoute) ||
    head.state !== 'running' ||
    !Number.isSafeInteger(head.revision) ||
    head.revision < 1 ||
    head.resumeGeneration !== context.resumeGeneration ||
    canonicalWorkflowControlAuthorityJson(head.record) !==
      canonicalWorkflowControlAuthorityJson(expectedRecord)
  ) {
    throw new WorkflowRunnerV2BudgetBoundaryError(
      'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
      'Workflow Control run head does not match the active budget execution.',
    );
  }
}

function foldWorkflowRunnerProviderUsage(
  usage: ProviderUsageReceipt,
  requestedTokens: string,
  rateNanoUsdPerToken: string,
) {
  const totalTokens = usage.status === 'reported' ? usage.totalTokens : null;
  const receiptHash = usage.receiptHash.startsWith('sha256:')
    ? usage.receiptHash.slice('sha256:'.length)
    : usage.receiptHash;
  if (!HASH.test(receiptHash)) {
    throw new WorkflowRunnerV2BudgetBoundaryError(
      'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
      'Provider usage receipt hash is invalid.',
    );
  }
  const settled = totalTokens !== null && BigInt(totalTokens) <= BigInt(requestedTokens);
  return Object.freeze({
    settled,
    payload: Object.freeze({
      providerReceiptHash: receiptHash,
      actualTokens: totalTokens ?? '0',
      actualCostNanoUsd:
        totalTokens === null
          ? '0'
          : workflowBudgetAuthorityChargeNanoUsd(totalTokens, rateNanoUsdPerToken),
      actualCalls: usage.calls,
      settlementStatus: settled ? ('settled' as const) : ('reconciliation_required' as const),
    }),
  });
}

export function createWorkflowRunnerV2ProviderAttemptPort(
  descriptor: WorkflowRunnerV2ExecutionDescriptor,
  context: WorkflowRunnerV2ExecutionContext,
  budgetAuthority?: WorkflowRunnerV2BudgetAuthorityBoundary,
  runAuthority?: WorkflowControlAuthorityPort,
  onSettlementPrepared?: (
    reservation: ProviderAttemptReservation,
    prepared: WorkflowBudgetPreparedRequest,
  ) => void,
): ProviderAttemptPort {
  const reservations = new Map<
    string,
    {
      readonly reservation: ProviderAttemptReservation;
      readonly providerAttempt: string;
      readonly requestedTokens: string;
      readonly reserveDecision?: WorkflowBudgetReserveDecision;
    }
  >();
  const now = budgetAuthority?.now ?? (() => new Date().toISOString());
  let budgetLane: Promise<void> = Promise.resolve();
  const inBudgetLane = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = budgetLane.then(operation);
    budgetLane = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const resumeGeneration = context.resumeGeneration;
  if (
    !Number.isSafeInteger(resumeGeneration) ||
    resumeGeneration < descriptor.resumeGeneration ||
    resumeGeneration > descriptor.resumeGeneration + 1
  ) {
    throw new WorkflowRunnerV2BudgetBoundaryError(
      'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
      'Budget source cannot bind an invalid accepted resume generation.',
    );
  }

  const readBudgetHead = async () => {
    if (!budgetAuthority) return undefined;
    const account = await budgetAuthority.client.readAccount(
      descriptor.workflowRunId,
      descriptor.authorityRoute,
    );
    if (!account) return undefined;
    if (
      account.accountId !== descriptor.budgetPolicy.accountId ||
      account.policyHash !== descriptor.budgetPolicy.policyHash
    ) {
      throw new WorkflowRunnerV2BudgetBoundaryError(
        'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
        'Budget authority account head differs from the sealed descriptor.',
      );
    }
    return account;
  };

  const readExpectedRunRevision = async (
    account: Awaited<ReturnType<typeof readBudgetHead>>,
  ): Promise<number> => {
    if (account && context.resumeGeneration === 0) return account.runRevision;
    if (!budgetAuthority) return descriptor.runRevision;
    if (!runAuthority) {
      throw new WorkflowRunnerV2BudgetBoundaryError(
        'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
        'The budget request requires the current Workflow Control run authority head.',
      );
    }
    const head = await runAuthority.read(descriptor.workflowRunId, descriptor.authorityRoute);
    assertWorkflowRunnerBudgetRunHead(descriptor, context, head);
    return head.revision;
  };

  const authorityBase = Object.freeze({
    contractVersion: WORKFLOW_BUDGET_AUTHORITY_CONTRACT_VERSION,
    authority: WORKFLOW_BUDGET_AUTHORITY,
    writer: WORKFLOW_BUDGET_AUTHORITY_WRITER,
    goRole: WORKFLOW_BUDGET_AUTHORITY_GO_ROLE,
    goAuthorityClaim: WORKFLOW_BUDGET_AUTHORITY_GO_CLAIM,
    goAuthorityEligible: false as const,
  });

  const sourceFor = (
    operation: 'budget_reserve' | 'budget_settle',
    preparedRequest: ReturnType<typeof prepareWorkflowBudgetAuthorityRequest>,
    capture?: (decision: WorkflowBudgetReserveDecision) => void,
  ) => {
    if (!budgetAuthority) return undefined;
    return createWorkflowRunnerPreparedBudgetSourceAdapter({
      operation,
      preparedRequest,
      resumeGeneration,
      e2: {
        async pointRead(_stage, _receipt, signal) {
          const result = await budgetAuthority.client.pointRead(preparedRequest, signal);
          if (!result) return { state: 'not_committed' as const };
          if (result.sourceResult) capture?.(result.sourceResult.decision);
          return {
            state: 'committed' as const,
            ...(result.sourceResult === undefined
              ? {}
              : { budgetSourceResult: result.sourceResult }),
          };
        },
        async mutate(_stage, _receipt, signal) {
          const result = await budgetAuthority.client.mutate(preparedRequest, signal);
          if (result.sourceResult) capture?.(result.sourceResult.decision);
          return result.sourceResult;
        },
      },
    });
  };

  return Object.freeze({
    async reserve(input: ProviderAttemptReserveInput) {
      return inBudgetLane(async () => {
        const account = await readBudgetHead();
        const expectedRunRevision = await readExpectedRunRevision(account);
        const identity = createHash('sha256')
          .update(
            [descriptor.workflowRunId, input.providerRunId, input.providerAttempt].join('\0'),
            'utf8',
          )
          .digest('hex')
          .slice(0, 32);
        const reservationId = `reservation-${identity}`;
        const callId = `call-${identity}`;
        const preparedRequest = prepareWorkflowRunnerV2BudgetReserveSource({
          descriptor,
          provider: input,
          reservationId,
          callId,
          expectedAccountRevision: account?.accountRevision ?? 0,
          expectedRunRevision,
          requestedAt: now(),
          callerId: budgetAuthority?.callerId ?? 'workflow-runner-v2-f1',
        });
        const reserveRequest = parseWorkflowBudgetAuthorityBytes(
          Buffer.from(preparedRequest.body, 'utf8'),
        ) as WorkflowBudgetReserveRequest;
        let durableDecision: WorkflowBudgetReserveDecision | undefined;
        const reservationResult = await context.reserveBudget(
          {
            reservationId,
            callId,
            policyHash: reserveRequest.policyHash,
            requestedTokens: reserveRequest.requested.tokens,
            requestedCostNanoUsd: reserveRequest.requested.nanoUsd,
            requestedCalls: reserveRequest.requested.calls,
          },
          sourceFor('budget_reserve', preparedRequest, (value) => {
            durableDecision = value;
          }),
        );
        const decision = reservationResult.decision;
        durableDecision = reservationResult.budgetSourceResult?.decision ?? durableDecision;
        if (budgetAuthority && !durableDecision) {
          throw new WorkflowRunnerV2BudgetBoundaryError(
            'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
            'Budget reserve completed without its exact durable E2 decision.',
          );
        }
        const decisionPayload = decision.payload;
        if (
          !workflowRunnerV2BudgetDecisionMatchesRequest(decision, {
            reservationId,
            requestedTokens: reserveRequest.requested.tokens,
            requestedCostNanoUsd: reserveRequest.requested.nanoUsd,
            requestedCalls: reserveRequest.requested.calls,
          })
        ) {
          throw new WorkflowRunnerV2BudgetBoundaryError(
            'WORKFLOW_RUNNER_V2_BUDGET_AUTHORIZATION_MISMATCH',
            'Budget authorization does not bind the requested provider attempt.',
          );
        }
        if (decisionPayload.status === 'reconciliation_required') {
          throw new WorkflowRunnerV2BudgetBoundaryError(
            'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
            'Budget reserve outcome requires reconciliation.',
          );
        }
        if (decisionPayload.status !== 'reserved') {
          throw new WorkflowRunnerV2BudgetBoundaryError(
            'WORKFLOW_RUNNER_V2_BUDGET_REJECTED',
            'Budget authority rejected the provider attempt.',
          );
        }
        const reservation = Object.freeze({
          reservationId,
          callId,
          authorizedTokens: reserveRequest.requested.tokens,
        });
        reservations.set(reservationId, {
          reservation,
          providerAttempt: input.providerAttempt,
          requestedTokens: input.requestedTokens,
          ...(durableDecision === undefined ? {} : { reserveDecision: durableDecision }),
        });
        return reservation;
      });
    },
    async settle(reservation: ProviderAttemptReservation, usage: ProviderUsageReceipt) {
      return inBudgetLane(async () => {
        const opened = reservations.get(reservation.reservationId);
        if (
          !opened ||
          opened.reservation !== reservation ||
          reservation.callId !== opened.reservation.callId ||
          usage.attempt !== opened.providerAttempt
        ) {
          throw new WorkflowRunnerV2BudgetBoundaryError(
            'WORKFLOW_RUNNER_V2_BUDGET_AUTHORIZATION_MISMATCH',
            'Provider usage does not bind an open budget reservation.',
          );
        }
        if (!budgetAuthority || !opened.reserveDecision) {
          // The F1 provider-only profile retains its reduced event seam and never
          // claims an E2 authority mutation.
          const folded = foldWorkflowRunnerProviderUsage(
            usage,
            opened.requestedTokens,
            descriptor.budgetPolicy.rateNanoUsdPerToken,
          );
          await context.reportBudgetUsage({
            reservationId: reservation.reservationId,
            callId: reservation.callId,
            ...folded.payload,
          });
          if (!folded.settled) {
            throw new WorkflowRunnerV2BudgetBoundaryError(
              'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
              'Provider usage is missing, unreported, or exceeded its reservation.',
            );
          }
          reservations.delete(reservation.reservationId);
          return;
        }

        const account = await readBudgetHead();
        if (!account) {
          throw new WorkflowRunnerV2BudgetBoundaryError(
            'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
            'Budget settlement cannot read its durable account head.',
          );
        }
        const folded = foldWorkflowRunnerProviderUsage(
          usage,
          opened.requestedTokens,
          descriptor.budgetPolicy.rateNanoUsdPerToken,
        );
        const reserveDecisionHash = hashWorkflowBudgetAuthorityValue(
          'reserve-decision',
          opened.reserveDecision,
        );
        const settlementRequest: WorkflowBudgetSettlementRequest = {
          schema: WORKFLOW_BUDGET_SETTLEMENT_REQUEST_SCHEMA,
          ...authorityBase,
          workspaceId: descriptor.workspaceId,
          runId: descriptor.workflowRunId,
          accountId: descriptor.budgetPolicy.accountId,
          reservationId: reservation.reservationId,
          callId: reservation.callId,
          providerAttempt: opened.providerAttempt,
          expectedProviderHash: opened.reserveDecision.request.expectedProviderHash,
          expectedModelHash: opened.reserveDecision.request.expectedModelHash,
          expectedProviderRunHash: opened.reserveDecision.request.expectedProviderRunHash,
          correlationId: descriptor.correlationId,
          policyHash: descriptor.budgetPolicy.policyHash,
          route: descriptor.authorityRoute,
          expectedAccountRevision: account.accountRevision,
          expectedRunRevision: account.runRevision,
          reserveDecisionHash,
          usageEvidenceStatus: 'trusted',
          usageReceiptHash: usage.receiptHash,
          providerUsage: {
            schema: WORKFLOW_BUDGET_PROVIDER_USAGE_SCHEMA,
            providerHash: usage.providerHash,
            modelHash: usage.modelHash,
            runHash: usage.runHash,
            attempt: usage.attempt,
            calls: usage.calls,
            status: usage.status,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens,
            outcome: usage.outcome,
            requestHash: usage.requestHash,
            outcomeHash: usage.outcomeHash,
            receiptHash: usage.receiptHash,
          },
          rateNanoUsdPerToken: descriptor.budgetPolicy.rateNanoUsdPerToken,
          requestedAt: now(),
        };
        const preparedRequest = prepareWorkflowBudgetAuthorityRequest(
          'settle',
          settlementRequest,
          budgetAuthority.callerId,
        );
        onSettlementPrepared?.(reservation, preparedRequest);
        await context.reportBudgetUsage(
          {
            reservationId: reservation.reservationId,
            callId: reservation.callId,
            ...folded.payload,
            // An attempted dispatch stays in the exact Provider receipt. F2
            // reports only accounted usage, which is zero without token evidence.
            actualCalls: usage.status === 'reported' ? usage.calls : '0',
            // F2 binds the reported usage; Go decides whether the account can settle it.
            settlementStatus: usage.status === 'reported' ? 'settled' : 'reconciliation_required',
          },
          sourceFor('budget_settle', preparedRequest),
        );
        if (!folded.settled) {
          throw new WorkflowRunnerV2BudgetBoundaryError(
            'WORKFLOW_RUNNER_V2_BUDGET_RECONCILIATION_REQUIRED',
            'Provider usage is missing, unreported, or exceeded its reservation.',
          );
        }
        reservations.delete(reservation.reservationId);
      });
    },
  });
}

function createWorkflowRunnerV2DefaultAuthoritySourceFactories(
  config: WorkflowRunnerV2WorkerConfig,
  authority: WorkflowControlResumeAuthorityPort,
): WorkflowRunnerV2AuthoritySourceFactories {
  return Object.freeze({
    async checkpoint() {
      throw new Error('Checkpoint source must be supplied by the authority-aware RunStore.');
    },
    async effect() {
      throw new Error('Effect source must be supplied by the authority-aware effect boundary.');
    },
    async budget() {
      throw new Error('Budget source must be supplied by the exact provider attempt boundary.');
    },
    async resume(target: WorkflowControlAuthorityMessage) {
      if (
        target.workflowRunId === null ||
        target.workspaceId === null ||
        target.jobId === null ||
        target.attemptId === null ||
        target.leaseId === null ||
        target.fencingToken === null ||
        target.resumeGeneration === null
      ) {
        throw new Error('Resume target lacks its exact runner binding.');
      }
      const store = new WorkflowRunnerResumeSourceStore(
        config.workspaceRoot,
        target,
        authority,
        createWorkflowRunnerAuthorityBindingClient({
          origin: config.runtimeDelivery.companionOrigin,
          originGuard: config.originGuard,
          workspaceId: config.workspaceId,
          bearerToken: config.runtimeDelivery.companionBearerToken,
        }),
      );
      return createWorkflowRunnerResumeSourceAdapter({
        pointRead: (stage, signal) => store.probe(stage, signal),
        commit: async (stage, receipt, signal) =>
          resumeEvidence(await store.commitResume(stage, receipt, signal), target),
      });
    },
  });
}

class WorkflowRunnerV2CheckpointRunStore extends WorkflowRunnerV2GoProjectionRunStore {
  readonly #context: WorkflowRunnerV2ExecutionContext;
  readonly #descriptor: WorkflowRunnerV2ExecutionDescriptor;
  readonly #runAuthority: WorkflowControlAuthorityPort;
  readonly #recovery?: WorkflowRunRecoveryEvidencePort;
  readonly #campaign?: {
    root: string;
    bindingHash: string;
    goFrontier: () => Promise<WorkflowSendGoFrontier>;
  };

  constructor(
    baseDir: string,
    context: WorkflowRunnerV2ExecutionContext,
    descriptor: WorkflowRunnerV2ExecutionDescriptor,
    runAuthority: WorkflowControlAuthorityPort,
    recovery?: WorkflowRunRecoveryEvidencePort,
    campaign?: {
      root: string;
      bindingHash: string;
      goFrontier: () => Promise<WorkflowSendGoFrontier>;
    },
  ) {
    super({
      baseDir,
      descriptor,
      authority: runAuthority,
    });
    this.#context = context;
    this.#descriptor = descriptor;
    this.#runAuthority = runAuthority;
    this.#recovery = recovery;
    this.#campaign = campaign;
  }

  override async loadAgentResult(runId: string, key: string): Promise<unknown | null> {
    const result = await super.loadAgentResult(runId, key);
    if (this.#campaign) {
      await assertWorkflowSendGoFrontier(
        this.#campaign.root,
        runId,
        this.#campaign.bindingHash,
        this.#campaign.goFrontier,
      );
      await checkWorkflowSendCache(
        this.#campaign.root,
        runId,
        this.#campaign.bindingHash,
        key,
        result,
      );
    }
    return result;
  }
  override async saveAgentResult(runId: string, key: string, result: unknown): Promise<void> {
    if (this.#campaign)
      await recordWorkflowSendCache(
        this.#campaign.root,
        runId,
        this.#campaign.bindingHash,
        key,
        result,
      );
    await super.saveAgentResult(runId, key, result);
  }

  override async commitWorkflowCheckpoint(
    runId: string,
    bindingValue: Parameters<RunStore['commitWorkflowCheckpoint']>[1],
    phaseId: string,
    phaseIndex: number,
    input: Parameters<RunStore['commitWorkflowCheckpoint']>[4],
  ): ReturnType<RunStore['commitWorkflowCheckpoint']> {
    const artifactHash = workflowCheckpointBytesHash(input.artifact);
    const artifactRef = `checkpoint-control/artifacts/${artifactHash}.json`;
    const checkpointId = `checkpoint-${workflowCheckpointHash({
      runId,
      phaseId,
      phaseIndex,
      artifactRef,
      artifactHash,
      resultHash: input.resultHash ?? null,
      cacheKeyHash: input.cacheKeyHash ?? null,
    })}`;
    let committed: Awaited<ReturnType<RunStore['commitWorkflowCheckpoint']>> | undefined;
    const matches = (state: WorkflowCheckpointControlState | null) => {
      const checkpoint = state?.checkpoints[phaseIndex];
      return checkpoint &&
        checkpoint.checkpointId === checkpointId &&
        checkpoint.phaseId === phaseId &&
        checkpoint.artifactRef === artifactRef &&
        checkpoint.artifactHash === artifactHash &&
        checkpoint.resultHash === (input.resultHash ?? null) &&
        checkpoint.cacheKeyHash === (input.cacheKeyHash ?? null)
        ? state
        : null;
    };
    const prior = await this.loadCheckpointControl(runId);
    if (prior?.checkpoints[phaseIndex]) {
      if (!matches(prior) || !this.#recovery)
        return recoveryConflict(
          'Checkpoint replay requires its exact original Go recovery evidence.',
        );
      this.#context.signal.throwIfAborted();
      const head = await this.#runAuthority.read(
        runId,
        this.#descriptor.authorityRoute,
        this.#context.signal,
      );
      if (
        head.workflowId !== this.#descriptor.workflowId ||
        head.workflowVersion !== this.#descriptor.workflowVersion
      )
        return recoveryConflict('Checkpoint replay has another Workflow identity.');
      const view = await this.#recovery.readRecoveryEvidence(
        runId,
        undefined,
        this.#context.signal,
      );
      checkpointEvidence(prior, this.#descriptor.authorityRoute.authorityBuildHash, phaseIndex, {
        view,
        head,
        binding: bindingValue,
      });
      await this.verifyCheckpointArtifact(runId, prior.checkpoints[phaseIndex]!);
      const [after, afterHead] = await Promise.all([
        this.loadCheckpointControl(runId),
        this.#runAuthority.read(runId, this.#descriptor.authorityRoute, this.#context.signal),
      ]);
      this.#context.signal.throwIfAborted();
      if (
        canonicalWorkflowControlAuthorityJson(after) !==
          canonicalWorkflowControlAuthorityJson(prior) ||
        afterHead.recordHash !== head.recordHash
      )
        return recoveryConflict('Checkpoint replay evidence changed during observation.');
      const checkpoint = prior.checkpoints[phaseIndex]!;
      return Object.freeze({
        checkpointId: checkpoint.checkpointId,
        revision: checkpoint.committedRevision,
        resumeGeneration: checkpoint.resumeGeneration,
        duplicate: true,
      });
    }
    const source = createWorkflowRunnerCheckpointSourceAdapter({
      pointRead: async () => {
        const state = matches(await this.loadCheckpointControl(runId));
        return state
          ? {
              state: 'committed' as const,
              evidence: checkpointEvidence(
                state,
                this.#descriptor.authorityRoute.authorityBuildHash,
                phaseIndex,
              ),
            }
          : { state: 'not_committed' as const };
      },
      commit: async () => {
        committed = await super.commitWorkflowCheckpoint(
          runId,
          bindingValue,
          phaseId,
          phaseIndex,
          input,
        );
        const state = matches(await this.loadCheckpointControl(runId));
        if (!state) throw new Error('Checkpoint source commit is not point-readable.');
        return checkpointEvidence(
          state,
          this.#descriptor.authorityRoute.authorityBuildHash,
          phaseIndex,
        );
      },
    });
    await this.#context.checkpointCommit(
      {
        checkpointId,
        phaseId,
        phaseIndex,
        commitPoint: 'after_phase_work',
        artifactRef,
        artifactHash,
        resultHash: input.resultHash ?? null,
        cacheKeyHash: input.cacheKeyHash ?? null,
        workflowSourceHash: this.#descriptor.workflowSourceHash,
        manifestHash: this.#descriptor.manifestHash,
        inputHash: this.#descriptor.inputHash,
      },
      source,
    );
    if (committed) return committed;
    const state = matches(await this.loadCheckpointControl(runId));
    const checkpoint = state?.checkpoints[phaseIndex];
    if (!checkpoint || !state) throw new Error('Checkpoint replay result is unavailable.');
    return Object.freeze({
      checkpointId: checkpoint.checkpointId,
      revision: checkpoint.committedRevision,
      resumeGeneration: checkpoint.resumeGeneration,
      duplicate: true,
    });
  }
}

/** @internal Exact Go-authority execution seam used by the sealed v2 worker. */
export async function executeWorkflowRunnerV2AuthorityJob(
  workflow: WorkflowModule,
  descriptor: WorkflowRunnerV2ExecutionDescriptor,
  context: WorkflowRunnerV2ExecutionContext,
  workspaceRoot: string,
  budgetAuthority: WorkflowRunnerV2BudgetAuthorityBoundary,
  runAuthority: WorkflowControlAuthorityPort,
  recovery?: WorkflowRunRecoveryEvidencePort,
  stateRoot?: string,
  hostModules?: WorkflowHostModulePort,
): Promise<RunResult> {
  if (
    descriptor.authorityRoute.backend !== 'go' ||
    descriptor.authorityRoute.authority !== 'workflow-control'
  ) {
    throw new Error('The v2 worker accepts only Go-owned Workflow Control descriptors.');
  }
  assertWorkflowRunPathId(descriptor.workflowRunId, { scope: 'run', backend: 'go' });
  const qualified = descriptor.workflowId === 'r-ext-go-qualification';
  const goFrontier = async (): Promise<WorkflowSendGoFrontier> => {
    const account = await budgetAuthority.client.readAccount(
      descriptor.workflowRunId,
      descriptor.authorityRoute,
      context.signal,
    );
    if (
      account &&
      (account.accountId !== descriptor.budgetPolicy.accountId ||
        account.policyHash !== descriptor.budgetPolicy.policyHash)
    )
      throw new Error('Campaign Go budget binding differs.');
    return {
      reservedCalls: account?.reserved.calls ?? '0',
      settledCalls: account?.settled.calls ?? '0',
      settledTokens: account?.settled.tokens ?? '0',
    };
  };
  const candidateBinding = descriptor.input.campaignBindingHash;
  const campaign =
    qualified && typeof candidateBinding === 'string'
      ? { root: workspaceRoot, bindingHash: candidateBinding, goFrontier }
      : undefined;
  if (qualified && !campaign) throw new Error('R-EXT requires a registered send-campaign binding.');
  if (campaign) {
    if (typeof campaign.bindingHash !== 'string' || !HASH.test(campaign.bindingHash))
      throw new Error('R-EXT requires a registered send-campaign binding.');
    const state = await readWorkflowSendCampaign(
      workspaceRoot,
      descriptor.workflowRunId,
      campaign.bindingHash,
    );
    if (state.binding.campaignId !== descriptor.input.campaignId)
      throw new Error('R-EXT campaign identity differs.');
  }
  const baseDir = resolveWorkflowRunProjectionRoot(stateRoot ?? workspaceRoot, 'go');
  const store = new WorkflowRunnerV2CheckpointRunStore(
    baseDir,
    context,
    descriptor,
    runAuthority,
    recovery,
    campaign,
  );
  const exists = await store.runExists(descriptor.workflowRunId);
  const status = exists ? await store.loadStatus(descriptor.workflowRunId) : null;
  const disposition = classifyWorkflowRunnerRunState(
    descriptor.workflowRunId,
    exists,
    status?.status ?? null,
  );
  const { executeGoAuthorityResume, executeGoAuthorityRun } =
    await loadWorkflowExecutionAuthority();
  const tokenLimit = Number(descriptor.budgetPolicy.tokenLimit);
  const costLimitNanoUsd = BigInt(descriptor.budgetPolicy.costLimitNanoUsd);
  const costUsd = Number(costLimitNanoUsd) / 1_000_000_000;
  const unattended = descriptor.confirmationPolicy.mode === 'unattended-explicit';
  if (
    workflow.meta.sideEffects?.includes('openslack.host_module.transition') === true &&
    !hostModules
  ) {
    throw new Error(
      'HOST_MODULE_TRANSPORT_REQUIRED: configure OPENSLACK_WORKFLOW_RUNNER_HOST_MODULE_TRANSPORT=durable',
    );
  }
  const common = {
    manifest: workflow.meta,
    args: { ...descriptor.input },
    budget: { tokens: tokenLimit, costUsd },
    runId: descriptor.workflowRunId,
    ...(unattended
      ? { allowUnattended: true as const }
      : { confirmationPolicy: descriptor.confirmationPolicy }),
    signal: context.signal,
    rootDir: workspaceRoot,
    ...(hostModules ? { hostModules } : {}),
    agentLauncher: await (async () => {
      const { createOpenSlackAgentLauncher, createRunStore } =
        await import('@openslack/agent-runtime');
      const settlementRequests = new Map<
        ProviderAttemptReservation,
        WorkflowBudgetPreparedRequest
      >();
      const goPort = createWorkflowRunnerV2ProviderAttemptPort(
        descriptor,
        context,
        budgetAuthority,
        runAuthority,
        campaign
          ? (reservation, prepared) => {
              settlementRequests.set(reservation, prepared);
            }
          : undefined,
      );
      const providerAttemptPort = campaign
        ? await createWorkflowSendAdmissionPort({
            root: workspaceRoot,
            runId: descriptor.workflowRunId,
            bindingHash: campaign.bindingHash as string,
            workspaceId: descriptor.workspaceId,
            sourceHash: descriptor.workflowSourceHash,
            workerHash: workflowCheckpointBindingFromAuthority(context.checkpointAuthority)
              .runnerBuildHash,
            route: descriptor.authorityRoute,
            purpose: context.resumeGeneration === 0 ? 'initial' : 'resume',
            go: goPort,
            goFrontier,
            readGoSettlement: async (reservation) => {
              const prepared = settlementRequests.get(reservation);
              if (!prepared) return null;
              const result = await budgetAuthority.client.pointRead(prepared, context.signal);
              if (!result) return null;
              return {
                receiptHash: hashWorkflowBudgetAuthorityValue('receipt', result.receipt),
                requestHash: createHash('sha256').update(prepared.body).digest('hex'),
              };
            },
            isDefiniteGoRejection: (error) =>
              error instanceof WorkflowRunnerV2BudgetBoundaryError &&
              error.code === 'WORKFLOW_RUNNER_V2_BUDGET_REJECTED',
            noOpenGoReservations: async () => {
              const account = await budgetAuthority.client.readAccount(
                descriptor.workflowRunId,
                descriptor.authorityRoute,
                context.signal,
              );
              return (
                account !== null &&
                account.accountId === descriptor.budgetPolicy.accountId &&
                account.policyHash === descriptor.budgetPolicy.policyHash &&
                account.reserved.calls === account.settled.calls
              );
            },
          })
        : goPort;
      return createOpenSlackAgentLauncher({
        runStore: createRunStore(workspaceRoot),
        rootDir: workspaceRoot,
        providerAttemptPort,
        openAICompatible: {
          rootDir: workspaceRoot,
        },
      });
    })(),
  };
  const effectAuthorizationPort = await createWorkflowRunnerV2EffectAuthorizationPort({
    workspaceRoot,
    descriptor,
    context,
  });
  if (disposition === 'resume') {
    return executeGoAuthorityResume(
      workflow,
      common,
      store,
      context.checkpointAuthority,
      effectAuthorizationPort,
    );
  }
  return executeGoAuthorityRun(
    workflow,
    common,
    store,
    context.checkpointAuthority,
    effectAuthorizationPort,
  );
}

/** @internal Sealed composition; excluded from the package root and public worker subpath. */
export async function createWorkflowRunnerV2RuntimeDelivery(
  config: WorkflowRunnerV2WorkerConfig,
  authority: WorkflowControlResumeAuthorityPort,
): Promise<WorkflowRunnerV2RuntimeDeliveryPort> {
  const runtime = new WorkflowRunnerAuthorityBindingRuntime({
    journal: new WorkflowRunnerAuthorityBindingJournal(config.runtimeDelivery.journalRoot),
    port: createWorkflowRunnerAuthorityBindingClient({
      origin: config.runtimeDelivery.companionOrigin,
      originGuard: config.originGuard,
      workspaceId: config.workspaceId,
      bearerToken: config.runtimeDelivery.companionBearerToken,
    }),
  });
  const delivery = new WorkflowRunnerV2RuntimeDelivery({
    runtime,
    sources: new WorkflowRunnerV2AuthoritySources(
      createWorkflowRunnerV2DefaultAuthoritySourceFactories(config, authority),
    ),
    projection: {
      async classify(descriptor) {
        assertWorkflowRunPathId(descriptor.workflowRunId, { scope: 'run', backend: 'go' });
        const store = new WorkflowRunnerV2GoProjectionRunStore({
          baseDir: resolveWorkflowRunProjectionRoot(config.stateRoot ?? config.workspaceRoot, 'go'),
          descriptor,
          authority,
        });
        const exists = await store.runExists(descriptor.workflowRunId);
        const status = exists ? await store.loadStatus(descriptor.workflowRunId) : null;
        const disposition = classifyWorkflowRunnerRunState(
          descriptor.workflowRunId,
          exists,
          status?.status ?? null,
        );
        if (disposition !== 'initialize') {
          const recovery = createWorkflowRunnerAuthorityBindingClient({
            origin: config.runtimeDelivery.companionOrigin,
            originGuard: config.originGuard,
            workspaceId: config.workspaceId,
            bearerToken: config.runtimeDelivery.companionBearerToken,
          });
          await runtime.acceptSettlements(
            await recovery.readRecoveryEvidence(descriptor.workflowRunId),
          );
        }
        return disposition === 'initialize' ? 'initial' : 'resume';
      },
    },
    admissions: createWorkflowRunnerV2RuntimeAdmissionClient({
      origin: config.runtimeDelivery.companionOrigin,
      originGuard: config.originGuard,
      workspaceId: config.workspaceId,
      bearerToken: config.runtimeDelivery.companionBearerToken,
    }),
  });
  await delivery.initialize();
  return delivery;
}

export async function runWorkflowRunnerV2Worker(
  config: WorkflowRunnerV2WorkerConfig = loadWorkflowRunnerV2WorkerConfig(),
): Promise<void> {
  installProtocolOnlyStreams();
  const descriptorStore = new WorkflowRunnerDescriptorStore<WorkflowRunnerV2ExecutionDescriptor>(
    config.descriptorRoot,
    undefined,
    WORKFLOW_RUNNER_V2_DESCRIPTOR_CODEC,
  );
  await descriptorStore.initialize();
  const runAuthority = new WorkflowControlAuthorityHttpClient({
    origin: config.runAuthority.origin,
    originGuard: config.originGuard,
    workspaceId: config.workspaceId,
    callerId: config.runAuthority.callerId,
    bearerToken: config.runAuthority.bearerToken,
    expectedBuildHash: config.runAuthority.expectedBuildHash,
  });
  const runtimeDelivery = await createWorkflowRunnerV2RuntimeDelivery(config, runAuthority);
  const budgetAuthority: WorkflowRunnerV2BudgetAuthorityBoundary = Object.freeze({
    callerId: config.runtimeDelivery.budgetCallerId,
    client: createWorkflowRunnerBudgetAuthorityClient({
      origin: config.runtimeDelivery.budgetOrigin,
      originGuard: config.originGuard,
      workspaceId: config.workspaceId,
      bearerToken: config.runtimeDelivery.budgetBearerToken,
      callerId: config.runtimeDelivery.budgetCallerId,
    }),
  });
  let closed = false;
  const timers: { heartbeat?: NodeJS.Timeout; retry?: NodeJS.Timeout } = {};
  const close = async (exitCode: number) => {
    if (closed) return;
    closed = true;
    if (timers.heartbeat) clearInterval(timers.heartbeat);
    if (timers.retry) clearInterval(timers.retry);
    process.stdin.pause();
    process.exitCode = exitCode;
  };
  const session = new WorkflowRunnerV2Session<PreparedWorkflowSource, WorkflowModule>({
    workspaceId: config.workspaceId,
    runnerBuildHash: config.runnerBuildHash,
    runtimeVersion: process.versions.node,
    descriptorStore,
    sourceLoader: createSealedWorkflowRunnerV2SourceLoader(config.workspaceRoot),
    send: (exactBytes) => {
      writeSync(1, exactBytes, undefined, 'utf8');
    },
    reportFatal: (error) => {
      writeSync(2, boundedDiagnostic(error), undefined, 'utf8');
    },
    close,
    execute: (workflow, descriptor, context) =>
      executeWorkflowRunnerV2AuthorityJob(
        workflow,
        descriptor,
        context,
        config.workspaceRoot,
        budgetAuthority,
        runAuthority,
        createWorkflowRunnerAuthorityBindingClient({
          origin: config.runtimeDelivery.companionOrigin,
          originGuard: config.originGuard,
          workspaceId: config.workspaceId,
          bearerToken: config.runtimeDelivery.companionBearerToken,
        }),
        config.stateRoot,
        config.hostModules,
      ),
    runtimeDelivery,
  });
  const fatal = async (error: unknown) => {
    if (closed) return;
    writeSync(2, boundedDiagnostic(error), undefined, 'utf8');
    await close(1);
  };
  const decoder = new WorkflowRunnerV2JsonlDecoder();
  process.stdin.on('data', (chunk: Buffer) => {
    try {
      for (const frame of decoder.push(chunk)) {
        const message = decodeWorkflowRunnerV2Frame(frame);
        void session.receive(message).catch(fatal);
      }
    } catch (error) {
      void fatal(error);
    }
  });
  process.stdin.on('end', () => {
    try {
      decoder.finish();
      if (!closed) void fatal(new Error('Workflow runner v2 control stream ended unexpectedly.'));
    } catch (error) {
      void fatal(error);
    }
  });
  process.stdin.on('error', fatal);
  await session.start();
  let lastHeartbeat = 0;
  let heartbeatInFlight: Promise<void> | undefined;
  timers.heartbeat = setInterval(() => {
    const interval = session.heartbeatIntervalMs ?? 0;
    if (interval <= 0 || heartbeatInFlight || Date.now() - lastHeartbeat < interval) return;
    heartbeatInFlight = session
      .heartbeat()
      .then((sent) => {
        if (sent) lastHeartbeat = Date.now();
      })
      .catch(fatal)
      .finally(() => {
        heartbeatInFlight = undefined;
      });
  }, 250);
  timers.retry = setInterval(() => {
    void session.retryOutstanding().catch(fatal);
  }, 2_000);
}

async function loadWorkflowExecutionAuthority() {
  // Keep executable authority loading behind WorkflowRunnerV2Session's advancing
  // lease_accept receipt. The executor is module-private and is only invoked by
  // the accepted session callback; pure status classification is tested apart
  // from execution authority.
  return await import('./execute.js');
}
