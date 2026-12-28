import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { loadWorkflowFile } from '../../packages/workflows/src/internal/workflow-file-loader.js';
import { WORKFLOW_RUNNER_CAPABILITIES } from '../../packages/workflows/src/workflow-runner-contract.js';
import {
  WORKFLOW_RUNNER_V2_DESCRIPTOR_CODEC,
  createWorkflowRunnerV2ExecutionDescriptor,
} from '../../packages/workflows/src/workflow-runner-v2-descriptor.js';
import { WorkflowRunnerDescriptorStore } from '../../packages/workflows/src/workflow-runner-descriptor-store.js';

async function main(): Promise<void> {
  const USAGE =
    'usage: kubernetes-runner-fixture.ts --workspace-root <abs> --descriptor-root <abs> --run-id <id> --build <64-lowercase-hex> [--workspace-id <id>] [--scenario checkpoint|barrier] [--resume-generation <n>] [--revision <n>]';
  const rawArgs = process.argv.slice(2);
  const flags = new Map<string, string>();
  const allowedFlags = new Set([
    'workspace-root',
    'descriptor-root',
    'run-id',
    'build',
    'workspace-id',
    'scenario',
    'resume-generation',
    'revision',
  ]);
  for (let index = 0; index < rawArgs.length; index += 1) {
    const argument = rawArgs[index]!;
    if (!argument.startsWith('--')) throw new Error(USAGE);
    const body = argument.slice(2);
    const separator = body.indexOf('=');
    const flag = separator === -1 ? body : body.slice(0, separator);
    if (!allowedFlags.has(flag) || flags.has(flag)) throw new Error(USAGE);
    let value: string | undefined;
    if (separator === -1) {
      index += 1;
      value = rawArgs[index];
    } else {
      value = body.slice(separator + 1);
    }
    if (value === undefined || value === '') throw new Error(USAGE);
    flags.set(flag, value);
  }
  const workspaceRootArg = flags.get('workspace-root');
  const descriptorRootArg = flags.get('descriptor-root');
  const runArg = flags.get('run-id');
  const buildArg = flags.get('build');
  const workspaceArg = flags.get('workspace-id') ?? 'workspace.demo';
  const scenarioArg = flags.get('scenario') ?? 'checkpoint';
  const resumeArg = flags.get('resume-generation') ?? '0';
  const revisionArg = flags.get('revision') ?? '';
  const resumeGeneration = /^(?:0|[1-9][0-9]*)$/u.test(resumeArg) ? Number(resumeArg) : NaN;
  const revisionOverride =
    revisionArg === '' ? NaN : /^[1-9][0-9]*$/u.test(revisionArg) ? Number(revisionArg) : NaN;
  if (
    !workspaceRootArg ||
    !descriptorRootArg ||
    !runArg ||
    !buildArg ||
    !isAbsolute(workspaceRootArg) ||
    resolve(workspaceRootArg) !== workspaceRootArg ||
    !isAbsolute(descriptorRootArg) ||
    resolve(descriptorRootArg) !== descriptorRootArg ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/u.test(runArg) ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/u.test(workspaceArg) ||
    !/^[0-9a-f]{64}$/u.test(buildArg) ||
    !['checkpoint', 'barrier'].includes(scenarioArg) ||
    !Number.isSafeInteger(resumeGeneration) ||
    resumeGeneration < 0 ||
    (revisionArg !== '' && (!Number.isSafeInteger(revisionOverride) || revisionOverride < 1))
  ) {
    throw new Error(USAGE);
  }
  const workspaceRoot = workspaceRootArg;
  const descriptorRoot = descriptorRootArg;
  const runId = runArg;
  const build = buildArg;
  const workspaceId = workspaceArg;
  const workflowDir = join(workspaceRoot, '.openslack', 'workflows');
  await mkdir(workflowDir, { recursive: true, mode: 0o700 });
  await mkdir(descriptorRoot, { recursive: true, mode: 0o700 });
  const barrier = scenarioArg === 'barrier';
  const workflowName = barrier ? 'k8s-runner-barrier-fixture' : 'k8s-runner-fixture';
  const source = barrier
    ? `export const meta={name:'${workflowName}',version:'1.0.0',description:'Kubernetes runner crash-barrier qualification fixture',phases:[{title:'Checkpoint',detail:'Commit one deterministic checkpoint before the barrier.'},{title:'Barrier',detail:'Remain paused until the qualification host terminates the pod.'},{title:'Done',detail:'Commit the final checkpoint after resume.'}],permissions:{},sideEffects:[],risk:'low'};
export async function run(ctx){ctx.phase('Checkpoint');const checkpoint=await ctx.checkpoint.commit({artifact:new TextEncoder().encode('k8s-runner-barrier-checkpoint')});ctx.phase('Barrier');if(!checkpoint.duplicate){await new Promise(()=>{});}const barrier=await ctx.checkpoint.commit({artifact:new TextEncoder().encode('k8s-runner-barrier-resumed')});ctx.phase('Done');const done=await ctx.checkpoint.commit({artifact:new TextEncoder().encode('k8s-runner-barrier-done')});return {status:'completed',checkpoint,barrier,done};}
`
    : `export const meta={name:'${workflowName}',version:'1.0.0',description:'Kubernetes runner qualification fixture',phases:[{title:'Run',detail:'Commit one deterministic checkpoint.'}],permissions:{},sideEffects:[],risk:'low'};
export async function run(ctx){ctx.phase('Run');const checkpoint=await ctx.checkpoint.commit({artifact:new TextEncoder().encode('k8s-runner-done')});return {status:'completed',checkpoint};}
`;
  const workflowFile = `${workflowName}.mjs`;
  const sourcePath = join(workflowDir, workflowFile);
  await writeFile(sourcePath, source, { encoding: 'utf8', mode: 0o600 });
  const loaded = await loadWorkflowFile(sourcePath);
  const invocationId = randomUUID();
  const descriptorRef = `descriptor.k8s.qualification.${runId}.${scenarioArg}.g${resumeGeneration}.r${revisionArg === '' ? 'default' : revisionOverride}.${invocationId}`;
  const now = new Date();
  const descriptor = createWorkflowRunnerV2ExecutionDescriptor({
    descriptorRef,
    workspaceId,
    workflowRunId: runId,
    correlationId: 'correlation-k8s-qualification',
    workflowId: loaded.meta.name,
    workflowVersion: loaded.meta.version ?? '1.0.0',
    workflowSource: 'openslack-project',
    workflowSourceBytes: Buffer.from(source),
    sourceSnapshot: loaded.sourceSnapshot,
    manifest: loaded.meta,
    input: {},
    confirmationPolicy: {
      mode: 'unattended-explicit',
      actorId: 'k8s-qualification-host',
      runId,
      allowUnattended: true,
      onUnexpectedEffect: 'fail',
    },
    requiredCapabilities: WORKFLOW_RUNNER_CAPABILITIES,
    authorityRoute: {
      backend: 'go',
      authority: 'workflow-control',
      routingEpoch: 1,
      authorityBuildHash: build,
    },
    runRevision: revisionArg === '' ? (resumeGeneration === 0 ? 2 : 3) : revisionOverride,
    resumeGeneration,
    budgetPolicy: {
      accountId: 'account-k8s-qualification',
      policyHash: build,
      rateNanoUsdPerToken: '1',
      tokenLimit: '1000000',
      costLimitNanoUsd: '2000000',
      callLimit: '100',
    },
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
  });
  const store = new WorkflowRunnerDescriptorStore(
    descriptorRoot,
    undefined,
    WORKFLOW_RUNNER_V2_DESCRIPTOR_CODEC,
  );
  const stored = await store.create(descriptor);
  const metadata = {
    workspaceId: descriptor.workspaceId,
    workflowRunId: descriptor.workflowRunId,
    correlationId: descriptor.correlationId,
    descriptorRef: descriptor.descriptorRef,
    descriptorHash: stored.descriptorHash,
    descriptorFile: basename(store.descriptorPath(descriptorRef)),
    workflowId: descriptor.workflowId,
    workflowVersion: descriptor.workflowVersion,
    workflowSourceHash: descriptor.workflowSourceHash,
    manifestHash: descriptor.manifestHash,
    inputHash: descriptor.inputHash,
    runRevision: descriptor.runRevision,
    resumeGeneration: descriptor.resumeGeneration,
    workflowFile,
    workflowSourceSha256: createHash('sha256').update(source).digest('hex'),
    workspaceRoot,
    descriptorRoot,
  };
  await writeFile(join(descriptorRoot, 'metadata.json'), JSON.stringify(metadata, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  process.stdout.write(JSON.stringify(metadata) + '\n');
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
