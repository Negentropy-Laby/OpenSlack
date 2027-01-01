import { Command } from 'commander';
import {
  asWorkflowRunReadError,
  renderWorkflowRunReadDiagnostics,
  type WorkflowHostModulePort,
} from '@openslack/workflows';
import type { OperatorApplicationContext } from '../boot/context.js';
import type {
  LifecycleStage,
  PhaseIssueItem,
  ProfileFailureDetails,
  ProfileSyncDetails,
  ProfileSyncMode,
  ShellViewData,
  WorkflowLifecycleBaseData,
  WorkflowLifecycleViewModel,
} from '@openslack/tui';
import { getBuildInfo } from '../release/build-info.js';

interface WorkflowLifecycleRunCandidate {
  readonly runId: string;
  readonly workflowName: string;
  readonly status: string;
  readonly startedAt: string;
  readonly updatedAt: string;
}

const WORKFLOW_LIFECYCLE_STATUS_PRIORITY = [
  'running',
  'resuming',
  'paused_waiting_approval',
  'paused',
  'confirmed',
  'previewed',
  'created',
  'completed',
  'failed',
  'cancelled',
] as const;

export function selectWorkflowLifecycleCurrentRun<T extends WorkflowLifecycleRunCandidate>(
  runs: readonly T[],
  workflowName: string,
): T | undefined {
  const rank = new Map<string, number>(
    WORKFLOW_LIFECYCLE_STATUS_PRIORITY.map((status, index) => [status, index]),
  );
  return runs
    .filter((run) => run.workflowName === workflowName)
    .sort((left, right) => {
      const priority =
        (rank.get(left.status) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(right.status) ?? Number.MAX_SAFE_INTEGER);
      return priority !== 0 ? priority : right.updatedAt.localeCompare(left.updatedAt);
    })[0];
}

export function tuiCommands(
  operatorContext?: OperatorApplicationContext,
  hostModules?: WorkflowHostModulePort,
  hostModuleConsumer?: () => Promise<unknown>,
): Command {
  return new Command('tui')
    .description('Launch the interactive TUI workbench')
    .addCommand(
      new Command('doctor')
        .description('Diagnose terminal capabilities for TUI support')
        .action(async () => {
          const { diagnoseTui, renderDiagnosticsPlain } = await import('@openslack/tui');
          const report = diagnoseTui();
          console.log(renderDiagnosticsPlain(report));
        }),
    )
    .action(async () => {
      try {
        const { isTuiSupported, renderPlainHome, mapDashboardToViewModel } =
          await import('@openslack/tui');
        if (!isTuiSupported()) {
          // Fall back to plain-text renderer for unsupported terminals
          const { mapHomeToViewModel } = await import('@openslack/tui');
          const homeVm = mapHomeToViewModel();
          console.log(renderPlainHome(homeVm));
          process.exit(0);
        }

        const {
          renderShellTui,
          mapStatusToViewModel,
          mapPrQueueToViewModel,
          mapWorkflowGalleryToViewModel,
          mapApprovalCenterToViewModel,
          mapWorkflowLifecycleToViewModel,
          mapAbyRuntimeDoctorToViewModel,
          mapWorkflowRunsToViewModel,
        } = await import('@openslack/tui');
        const data: ShellViewData = { rootDir: process.cwd() };

        const { resolveWorkspaceContext } = await import('@openslack/workspace');
        const context = resolveWorkspaceContext();
        const root = context.workspaceRoot;
        if (process.cwd() !== root) {
          process.chdir(root);
        }
        const { createWorkflowRunReadQuery } = await import('@openslack/workflows');
        const workflowRunQuery = createWorkflowRunReadQuery(root);

        // Pre-fetch dashboard data
        try {
          const { buildDashboardProjection } = await import('@openslack/collaboration');
          const projection = buildDashboardProjection();
          data.dashboard = mapDashboardToViewModel(projection);
        } catch {
          // Dashboard data unavailable
        }

        // Pre-fetch PR queue data
        try {
          const { buildPRQueue } = await import('@openslack/pr');
          const items = await buildPRQueue();
          data.prQueue = mapPrQueueToViewModel(items);
        } catch {
          // PR queue data unavailable
        }

        // Pre-fetch status data
        try {
          const { execSync } = await import('node:child_process');
          const { readProductModules, validateModules } = await import('@openslack/workspace');
          const { mapProductRegistryToStatusTuiFields } = await import('./status.js');

          const registry = readProductModules(context);
          const validation = validateModules(registry, {
            rootPath: context.sourceCheckout ? root : undefined,
          });
          if (!validation.valid) {
            throw new Error(`product module metadata is invalid: ${validation.errors.join('; ')}`);
          }
          const productStatus = mapProductRegistryToStatusTuiFields(registry);

          let commit = 'unknown';
          let commitSubject = 'unknown';
          try {
            commit = execSync('git rev-parse --short HEAD', {
              cwd: root,
              encoding: 'utf-8',
              stdio: 'pipe',
            }).trim();
            commitSubject = execSync('git log -1 --format=%s', {
              cwd: root,
              encoding: 'utf-8',
              stdio: 'pipe',
            }).trim();
          } catch {}

          data.status = mapStatusToViewModel({
            version: `v${getBuildInfo().version}`,
            mode: context.sourceCheckout ? 'SOURCE_CHECKOUT' : 'WORKSPACE',
            commit,
            commitSubject,
            ...productStatus,
            gitHub: {
              available: false,
              tasksReady: 0,
              tasksClaimed: 0,
              tasksBlocked: 0,
              prsOpen: 0,
              prsBlocked: 0,
              prsReady: 0,
            },
            recommendations: [],
            attentionItems: [],
            nextAction: 'Run openslack status for full report',
          });
        } catch {
          // Status data unavailable
        }

        // Pre-fetch agent runtime diagnostics
        try {
          const { diagnoseAbyRuntime } = await import('@openslack/agent-runtime');
          data.agentRuntime = mapAbyRuntimeDoctorToViewModel(
            diagnoseAbyRuntime({ rootDir: root, env: process.env }),
            { rootDir: root },
          );
        } catch {
          // Agent runtime diagnostics unavailable
        }

        // Pre-fetch workflow gallery data
        try {
          const {
            discoverJsWorkflows,
            discoverYamlTemplates,
            resolveBuiltinTemplatesDir,
            TrustStore,
            listWorkflowPatterns,
          } = await import('@openslack/workflows');
          const trustStore = new TrustStore({ rootDir: root });
          const jsWorkflows = await discoverJsWorkflows(root);
          const yamlDir = resolveBuiltinTemplatesDir();
          const yamlWorkflows = yamlDir ? await discoverYamlTemplates(yamlDir) : [];

          const workflows = [
            ...yamlWorkflows.map((w) => ({
              name: w.name,
              description: w.displayName,
              format: 'yaml' as const,
              trustLevel: trustStore.get(w.name),
              risk: 'unknown',
              phases: w.phases,
            })),
            ...jsWorkflows.map((w) => ({
              name: w.name,
              description: w.description ?? w.displayName,
              format: w.format ?? 'openslack-native',
              trustLevel: trustStore.get(w.name),
              risk: 'unknown',
              phases: w.phases,
            })),
          ];

          data.workflowGallery = mapWorkflowGalleryToViewModel({
            workflows,
            patterns: listWorkflowPatterns().map((pattern) => ({
              id: pattern.id,
              name: pattern.name,
              description: pattern.description,
            })),
          });

          // Pre-fetch workflow lifecycle base data (cheap local data only)
          try {
            const workflowRuns = await workflowRunQuery.list();
            const lifecycleBase: Record<
              string,
              {
                workflowHash: string;
                trustLevel: string;
                risk: string;
                sourcePath: string;
                currentRun?: { runId: string; status: string; startedAt: string };
              }
            > = {};

            for (const wf of workflows) {
              const loaded = await workflowRunQuery.workflow(wf.name);
              if (!loaded) continue;
              const { found, module: mod } = loaded;
              const match = selectWorkflowLifecycleCurrentRun(workflowRuns, wf.name);
              const currentRun = match
                ? { runId: match.runId, status: match.status, startedAt: match.startedAt }
                : undefined;

              lifecycleBase[wf.name] = {
                workflowHash: mod.hash.slice(0, 16),
                trustLevel: wf.trustLevel,
                risk: mod.meta.risk ?? 'unknown',
                sourcePath: mod.source ?? found.path,
                currentRun,
              };
            }

            data.workflowLifecycleBase = lifecycleBase;
          } catch {
            // Lifecycle base data unavailable
          }
        } catch {
          // Workflow gallery data unavailable
        }

        // Pre-fetch workflow run progress data
        try {
          const { uniqueWorkflowRunReadDiagnostics } = await import('@openslack/workflows');
          const runs = await workflowRunQuery.list();
          const progress = [];
          const readDiagnostics = [...runs.diagnostics];
          for (const run of runs.slice(0, 20)) {
            try {
              const item = await workflowRunQuery.progress(run.runId);
              if (item) {
                progress.push(item);
                readDiagnostics.push(...(item.readDiagnostics ?? []));
              }
            } catch (error) {
              readDiagnostics.push(
                ...asWorkflowRunReadError(error, { scope: 'run', runId: run.runId }).diagnostics,
              );
            }
          }
          data.workflowRunProgress = progress;
          data.workflowRuns = mapWorkflowRunsToViewModel(progress);
          data.workflowRuns.readWarnings = renderWorkflowRunReadDiagnostics(
            uniqueWorkflowRunReadDiagnostics(readDiagnostics),
          );
        } catch (error) {
          data.workflowRunProgress = [];
          data.workflowRuns = mapWorkflowRunsToViewModel([]);
          data.workflowRuns.readWarnings = renderWorkflowRunReadDiagnostics(
            asWorkflowRunReadError(error, { scope: 'workspace' }).diagnostics,
          );
        }

        data.workflowLifecycleLoader = async (
          workflowName: string,
          baseData?: WorkflowLifecycleBaseData,
        ): Promise<WorkflowLifecycleViewModel | null> => {
          const { fetchWorkflowLifecycleIssues } = await import('@openslack/github');
          const gh = await fetchWorkflowLifecycleIssues(workflowName);

          const stages: LifecycleStage[] = [];

          if (gh.proposalIssue) {
            stages.push({
              name: 'proposal',
              label: 'Proposal',
              status: gh.proposalIssue.state === 'open' ? 'pending' : 'complete',
              icon: '\u{1F4DD}',
              issueNumber: gh.proposalIssue.number,
              issueUrl: gh.proposalIssue.url,
              detail: `Proposal issue #${gh.proposalIssue.number}`,
            });
          }

          if (gh.reviewIssue) {
            stages.push({
              name: 'review',
              label: 'Review',
              status: gh.reviewIssue.state === 'open' ? 'in-progress' : 'complete',
              icon: '\u{1F50D}',
              issueNumber: gh.reviewIssue.number,
              issueUrl: gh.reviewIssue.url,
              detail: `Review issue #${gh.reviewIssue.number}`,
            });
          }

          if (gh.splitIssue) {
            stages.push({
              name: 'split',
              label: 'Split',
              status: gh.splitIssue.state === 'open' ? 'pending' : 'complete',
              icon: '⚡',
              issueNumber: gh.splitIssue.number,
              issueUrl: gh.splitIssue.url,
              detail: `Split into ${gh.phaseIssues.length} phase${gh.phaseIssues.length === 1 ? '' : 's'}`,
            });
          }

          for (const pi of gh.phaseIssues) {
            stages.push({
              name: `phase-${pi.phase}`,
              label: `Phase: ${pi.phase}`,
              status:
                pi.state === 'open'
                  ? pi.blockedBy && pi.blockedBy.length > 0
                    ? 'blocked'
                    : 'in-progress'
                  : 'complete',
              icon: pi.blockedBy && pi.blockedBy.length > 0 ? '\u{1F512}' : '✓',
              issueNumber: pi.number,
              issueUrl: pi.url,
              detail:
                pi.blockedBy && pi.blockedBy.length > 0
                  ? `Blocked by #${pi.blockedBy.join(', #')}`
                  : `Phase issue #${pi.number}`,
            });
          }

          if (gh.runIssues.length > 0) {
            const latest = gh.runIssues[0];
            stages.push({
              name: 'run',
              label: 'Run Audit',
              status:
                latest.status === 'completed'
                  ? 'complete'
                  : latest.status === 'failed'
                    ? 'failed'
                    : 'in-progress',
              icon: '\u{1F3C3}',
              issueNumber: latest.number,
              issueUrl: latest.url,
              detail: `Run ${latest.runId} — ${latest.status}`,
            });
          }

          if (gh.improvementIssues.length > 0) {
            stages.push({
              name: 'improvement',
              label: 'Improvements',
              status: gh.improvementIssues.every((i) => i.state === 'closed')
                ? 'complete'
                : 'in-progress',
              icon: '\u{1F4A1}',
              detail: `${gh.improvementIssues.length} improvement issue${gh.improvementIssues.length === 1 ? '' : 's'}`,
            });
          }

          if (gh.linkedPRs.length > 0) {
            const pr = gh.linkedPRs[0];
            stages.push({
              name: 'pr',
              label: 'Pull Request',
              status:
                pr.state === 'closed'
                  ? 'complete'
                  : pr.state === 'merged'
                    ? 'complete'
                    : 'in-progress',
              icon: '\u{1F4E6}',
              detail: `PR #${pr.number}`,
            });
          }

          const phaseIssues: PhaseIssueItem[] = gh.phaseIssues.map((pi) => ({
            phase: pi.phase,
            issueNumber: pi.number,
            status: pi.state,
            blockedBy: pi.blockedBy?.map(String),
            trackingMode: pi.trackingMode,
          }));

          let nextAction: string | undefined;
          if (!gh.proposalIssue) {
            nextAction = 'Publish proposal issue (p in Issues menu)';
          } else if (gh.proposalIssue.state === 'open') {
            nextAction = 'Awaiting proposal approval';
          } else if (!gh.reviewIssue) {
            nextAction = 'Request security review (r in Issues menu)';
          } else if (gh.reviewIssue.state === 'open') {
            nextAction = 'Security review in progress';
          } else if (!gh.splitIssue && gh.phaseIssues.length === 0) {
            nextAction = 'Split into phase issues (s in Issues menu)';
          } else if (gh.phaseIssues.some((p) => p.state === 'open')) {
            nextAction = `Complete ${gh.phaseIssues.filter((p) => p.state === 'open').length} open phase issue(s)`;
          } else if (gh.runIssues.length === 0) {
            nextAction = 'Run workflow audit (r to run)';
          } else if (gh.linkedPRs.length === 0) {
            nextAction = 'Create PR and finalize';
          } else if (gh.linkedPRs[0].state === 'open') {
            nextAction = 'Awaiting PR merge';
          } else {
            nextAction = 'Lifecycle complete';
          }

          return mapWorkflowLifecycleToViewModel({
            workflowName,
            workflowHash: baseData?.workflowHash ?? '',
            trustLevel: baseData?.trustLevel ?? 'untrusted',
            risk: baseData?.risk ?? 'unknown',
            sourcePath: baseData?.sourcePath ?? '',
            stages,
            phaseIssues,
            currentRun: baseData?.currentRun
              ? {
                  runId: baseData.currentRun.runId,
                  status: baseData.currentRun.status,
                  startedAt: baseData.currentRun.startedAt,
                  phaseIndex: 0,
                }
              : undefined,
            prNumber: gh.linkedPRs[0]?.number,
            prStatus: gh.linkedPRs[0]?.state,
            nextAction,
            subIssueMode: gh.subIssueMode,
            dependencyMode: gh.dependencyMode,
            fallbackReasons: gh.fallbackReasons,
            parentIssueNumber: gh.splitIssue?.number ?? gh.proposalIssue?.number,
          });
        };

        // Pre-fetch digest data
        try {
          const { readEvents, filterEvents, buildDigest } =
            await import('@openslack/collaboration');
          const { mapDigestToViewModel } = await import('@openslack/tui');
          const events = readEvents();
          const filtered = filterEvents(events, {
            since: new Date(Date.now() - 24 * 60 * 60 * 1000),
          });
          const digest = buildDigest(filtered, 24);
          data.digest = mapDigestToViewModel(digest);
        } catch {
          // Digest data unavailable
        }

        // Pre-fetch handoff list data
        try {
          const { listHandoffs } = await import('@openslack/collaboration');
          const { mapHandoffListToViewModel } = await import('@openslack/tui');
          const handoffs = listHandoffs();
          data.handoffs = mapHandoffListToViewModel(handoffs);
        } catch {
          // Handoff data unavailable
        }

        // Pre-fetch conversation thread data
        try {
          const { listThreads, getThread } = await import('@openslack/collaboration');
          const threads = listThreads();
          const messages: Record<string, NonNullable<ReturnType<typeof getThread>>['messages']> =
            {};
          for (const t of threads) {
            const detail = getThread(t.id);
            if (detail) {
              messages[t.id] = detail.messages;
            }
          }
          data.conversations = { threads, messages };
        } catch {
          // Conversation data unavailable
        }

        // Pre-fetch decision list data
        try {
          const { listDecisions } = await import('@openslack/collaboration');
          const { mapDecisionListToViewModel } = await import('@openslack/tui');
          const decisions = listDecisions();
          data.decisions = mapDecisionListToViewModel(decisions);
        } catch {
          // Decision data unavailable
        }

        // Pre-fetch approval data
        try {
          const { listPendingPlans } = await import('@openslack/operator');
          const { listHandoffs } = await import('@openslack/collaboration');

          const pendingPlans = listPendingPlans(root);
          const openHandoffs = listHandoffs().filter((h) => h.status === 'open');

          const pendingApprovals = [
            ...pendingPlans
              .filter((p) => p.state === 'pending')
              .map((p) => ({
                id: p.planId,
                category: 'plan' as const,
                title: `Plan: ${p.query}`,
                detail: `Plan ${p.planId} with ${p.plan.steps.length} steps, risk: ${p.plan.riskLevel}`,
                risk:
                  p.plan.riskLevel === 'high'
                    ? 'high'
                    : p.plan.riskLevel === 'medium'
                      ? 'medium'
                      : 'low',
                requestedBy: p.actorId ?? 'system',
                requestedAt: p.createdAt,
                planId: p.planId,
              })),
            ...openHandoffs.map((h) => ({
              id: h.id,
              category: 'workflow-effect' as const,
              title: `Handoff: ${h.context}`,
              detail: `From ${h.from} to ${h.to}${h.nextSteps.length ? ', next: ' + h.nextSteps.join(', ') : ''}`,
              risk: 'low' as const,
              requestedBy: h.from,
              requestedAt: h.createdAt,
            })),
          ];

          data.approvals = mapApprovalCenterToViewModel({ pendingApprovals });
        } catch {
          // Approval data unavailable
        }

        // Pre-fetch profile data
        try {
          const { mapProfileToViewModel } = await import('@openslack/tui');
          const { readEvents, filterEvents } = await import('@openslack/collaboration');
          const events = readEvents();
          const profileEvents = filterEvents(events, { type: 'profile_sync.completed' as never });
          const lastEvent =
            profileEvents.length > 0 ? profileEvents[profileEvents.length - 1] : null;

          // Try to load config and run a quick check
          let markerStatus: 'present' | 'missing' | 'unknown' = 'unknown';
          let validationSummary = { total: 0, published: 0, failed: 0 };
          let pendingPR: { number: number; url: string; branch: string } | undefined;
          let syncDetails: ProfileSyncDetails | undefined;
          let failureDetails: ProfileFailureDetails | undefined;
          let psMode: ProfileSyncMode = 'manual'; // conservative default if config load fails below
          let syncStatus: 'synced' | 'pending' | 'failed' | 'never' = 'never';

          try {
            const { loadProfileSyncConfig, checkProfileSync, listOpenPRs } =
              await import('@openslack/github');
            const psConfig = loadProfileSyncConfig(root);
            const checkResult = await checkProfileSync(psConfig);
            markerStatus = checkResult.target.markerExists ? 'present' : 'missing';
            validationSummary = checkResult.posts;
            psMode = psConfig.mode;

            // Derive sync status from check result
            if (!checkResult.ok && checkResult.errors.length > 0) {
              syncStatus = 'failed';
              failureDetails = {
                reason: checkResult.errors[0],
                nextAction: 'Run `openslack collaboration workflow profile-sync check` for details',
              };
            } else if (checkResult.ok) {
              syncStatus = lastEvent ? 'synced' : 'pending';
            } else {
              syncStatus = 'never';
            }

            // Build sync details from check result
            syncDetails = {
              sourceCommit: checkResult.source.sourceCommit,
              sourceDate: checkResult.source.sourceDate,
              targetHash: checkResult.target.markerExists ? 'present' : undefined,
              mode: psConfig.mode,
            };

            const openPRs = await listOpenPRs(20);
            const profileSyncPR = openPRs.find(
              (p) => p.title.includes('profile: sync latest') || p.title.includes('Profile Sync'),
            );
            if (profileSyncPR) {
              pendingPR = {
                number: profileSyncPR.number,
                url: profileSyncPR.url,
                branch: profileSyncPR.branch,
              };
              syncDetails.pendingPR = {
                number: profileSyncPR.number,
                status: 'open',
              };
            }

            // Last sync from event history
            if (lastEvent) {
              syncDetails.lastSync = {
                timestamp: new Date(lastEvent.timestamp).toISOString().slice(0, 10),
                result: (lastEvent.metadata?.result as string) === 'failed' ? 'failed' : 'success',
              };
            }
          } catch {
            // Check unavailable — use defaults
            syncStatus = lastEvent ? 'synced' : 'never';
          }

          data.profile = mapProfileToViewModel({
            targetRepo:
              (lastEvent?.metadata?.targetRepo as string | undefined) ?? 'Negentropy-Laby/.github',
            targetPath:
              (lastEvent?.metadata?.targetPath as string | undefined) ?? 'profile/README.md',
            marker: (lastEvent?.metadata?.marker as string | undefined) ?? 'latest-insights',
            syncStatus,
            lastSyncDate: lastEvent
              ? new Date(lastEvent.timestamp).toISOString().slice(0, 10)
              : undefined,
            lastPrUrl: lastEvent?.metadata?.prUrl as string | undefined,
            markerStatus,
            pendingPR,
            posts:
              (
                lastEvent?.metadata?.postsIncluded as
                  | Array<{ title: string; slug: string; date: string }>
                  | undefined
              )?.map((p) => ({
                title: p.title,
                date: p.date,
                summary: '',
                sourcePath: p.slug + '.md',
                url: '',
              })) ?? [],
            validationSummary,
            syncDetails,
            failureDetails,
            mode: psMode,
          });
        } catch {
          // Profile data unavailable
        }

        // Resolve actor identity for TUI actions
        let actorId = 'tui-user';
        try {
          const { execSync } = await import('node:child_process');
          // Try git user name first, then OS user
          actorId =
            execSync('git config user.name', { encoding: 'utf-8', stdio: 'pipe' }).trim() ||
            process.env.USER ||
            process.env.USERNAME ||
            'tui-user';
        } catch {
          actorId = process.env.USER || process.env.USERNAME || 'tui-user';
        }

        // Inject action handlers (side-effect execution stays in CLI layer)
        try {
          const { createActionHandlers } = await import('./tui-executors.js');
          data.actionHandlers = createActionHandlers(
            root,
            actorId,
            operatorContext,
            hostModules,
            hostModuleConsumer,
          );
        } catch {
          // Action handlers unavailable — TUI will show CLI fallbacks
        }

        await renderShellTui(data);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`TUI unavailable: ${message}`);
        console.error('Use --format standard for text output.');
        process.exit(1);
      }
    });
}
