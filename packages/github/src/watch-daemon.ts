import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createDefaultCredentialStore, type CredentialStore } from '@openslack/credentials';
import type { GitHubWatchConfig, GitHubWatchRoute } from './watch-config.js';
import type { GitHubWatchConfigV2, GitHubWatchRouteV2 } from './watch-config-v2.js';
import { verifyGitHubWebhookSignature } from './webhook-verify.js';
import {
  normalizeIssueEvent,
  matchesRepoConfig,
  type NormalizedIssueEvent,
  type NormalizedIssueRepositoryEvent,
} from './issue-normalizer.js';
import { WatchDeliveryQueue, WatchDeliveryQueueError } from './watch-delivery-queue.js';
import { createSinks, type NotificationSink } from './notification-sinks.js';
import { WatchDeliveryRouter } from './watch-delivery-router.js';
import {
  WatchDeliveryRouterV2,
  type WatchDeliveryV2AdmissionResult,
} from './watch-delivery-router-v2.js';
import {
  WatchDeliveryQueueV2,
  WatchDeliveryQueueV2Error,
  migrateWatchDeliveryQueueV1ToV2,
  type LegacyWatchRouteBindingV2,
} from './watch-delivery-queue-v2.js';
import { NotificationBlobStore, notificationBlobStorePath } from './notification-blob-store.js';
import {
  NotificationReceiptStore,
  notificationReceiptStorePath,
} from './notification-receipt-store.js';
import { NotificationServiceClient } from './notification-service-client.js';
import { computeGitHubWatchConfigDigestV2 } from './watch-config-digest-v2.js';
import { WatchCursorStore } from './watch-cursor.js';
import { pollRepoIssues } from './watch-poller.js';
import { normalizePollIssue } from './poll-normalizer.js';
import type { NormalizedPushEvent } from './push-normalizer.js';
import type { ProfileSyncConfig } from './profile-sync-config.js';
import type { ProfileSyncWorker } from './profile-sync-worker.js';
import { RepositoryAuthorityResolver } from './repository-authority.js';
import type { RepositoryLiveStateProjection } from './repository-live-state.js';
import {
  readWebhookBody,
  WebhookBodyReadError,
  type WebhookBodyReadOptions,
} from './webhook-body.js';
import { formatNotification, type NotificationPayload } from './notification-payload.js';
import { normalizeRepositoryEvent } from './repository-normalizer.js';
import {
  githubWebhookEventKey,
  isGitHubWebhookEventName,
  canonicalWatchRouteKey,
  canonicalizeRepositoryName,
  repositoriesMatch,
  toPersistableRepositoryEvent,
  type IssueRepositoryEvent,
  type PushRepositoryEvent,
  type RepositoryEvent,
} from './repository-event.js';

export { createNotificationPayload } from './notification-payload.js';
export type { NotificationPayload } from './notification-payload.js';

export interface CollaborationEventRecord {
  id: string;
  type: string;
  actor: { id: string; kind: string; provider: string };
  object: { kind: string; id: string; url?: string };
  source: { kind: string; ref: string };
  summary: string;
  visibility: string;
  redacted: boolean;
  containsSensitiveData: boolean;
  metadata?: Record<string, unknown>;
  timestamp: string;
}

export type RecordEventFn = (event: unknown) => CollaborationEventRecord;

export type AutoClaimFn = (
  event: NormalizedIssueRepositoryEvent,
  agentIds: string[],
) => Promise<void>;

export interface WatchDaemonDependencies {
  sinks?: Map<string, NotificationSink>;
  cursorStore?: WatchCursorStore;
  authorityResolver?: RepositoryAuthorityResolver;
  refreshLiveState?: (
    event: ReturnType<typeof toPersistableRepositoryEvent>,
  ) => Promise<RepositoryLiveStateProjection>;
  deliveryWorkerIntervalMs?: number;
  deliverySinkTimeoutMs?: number;
  deliveryQueueV2?: WatchDeliveryQueueV2;
  deliveryRouterV2?: WatchDeliveryRouterV2;
  notificationBlobStore?: NotificationBlobStore;
  notificationReceiptStore?: NotificationReceiptStore;
  notificationServiceClient?: NotificationServiceClient;
  credentialStore?: Pick<CredentialStore, 'withSecret'>;
  allowNewNotificationServiceRecords?: boolean;
  workspaceRoot?: string;
  stateRoot?: string;
}

function jsonResponse(res: ServerResponse, status: number, data: Record<string, unknown>): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function closingJsonResponse(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  data: Record<string, unknown>,
): void {
  res.shouldKeepAlive = false;
  res.once('finish', () => {
    if (!req.destroyed) req.destroy();
  });
  res.writeHead(status, {
    'Content-Type': 'application/json',
    Connection: 'close',
  });
  res.end(JSON.stringify(data));
}

export function formatConsoleNotification(payload: NotificationPayload): string {
  return formatNotification(payload);
}

export class WatchDaemon {
  private config: GitHubWatchConfig | GitHubWatchConfigV2;
  private secret: string;
  private deliveryQueue: WatchDeliveryQueue;
  private deliveryRouter: WatchDeliveryRouter;
  private deliveryQueueV2: WatchDeliveryQueueV2 | null = null;
  private deliveryRouterV2: WatchDeliveryRouterV2 | null = null;
  private legacyMigrationFinalized = false;
  private notificationReceiptStore: NotificationReceiptStore | null = null;
  private migrationBindings: LegacyWatchRouteBindingV2[] = [];
  private v2Prepared = false;
  private sinks: Map<string, NotificationSink>;
  private cursorStore: WatchCursorStore;
  private authorityResolver: RepositoryAuthorityResolver;
  private autoClaimFn: AutoClaimFn | null;
  private recordEventFn: RecordEventFn | null;
  private webhookBodyReadOptions: WebhookBodyReadOptions;
  private server: Server | null = null;
  private starting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private profileSyncWorker: ProfileSyncWorker | null = null;

  constructor(
    config: GitHubWatchConfig | GitHubWatchConfigV2,
    secret: string,
    deliveryQueue?: WatchDeliveryQueue,
    sinkOptions?: { slackBotToken?: string; webhookUrl?: string },
    autoClaimFn?: AutoClaimFn,
    recordEventFn?: RecordEventFn,
    webhookBodyReadOptions: WebhookBodyReadOptions = {},
    dependencies: WatchDaemonDependencies = {},
  ) {
    this.config = config;
    this.secret = secret;
    this.deliveryQueue = deliveryQueue ?? new WatchDeliveryQueue();
    this.sinks = dependencies.sinks ?? createSinks(sinkOptions ?? {});
    this.cursorStore = dependencies.cursorStore ?? new WatchCursorStore();
    this.authorityResolver = dependencies.authorityResolver ?? new RepositoryAuthorityResolver();
    this.autoClaimFn = autoClaimFn ?? null;
    this.recordEventFn = recordEventFn ?? null;
    this.webhookBodyReadOptions = webhookBodyReadOptions;
    this.deliveryRouter = new WatchDeliveryRouter({
      queue: this.deliveryQueue,
      sinks: this.sinks,
      recordEvent: this.recordEventFn ?? undefined,
      authorityResolver: this.authorityResolver,
      refreshLiveState: dependencies.refreshLiveState,
      intervalMs: dependencies.deliveryWorkerIntervalMs,
      sinkTimeoutMs: dependencies.deliverySinkTimeoutMs,
    });
    if (isWatchConfigV2(config)) {
      const workspaceRoot = dependencies.workspaceRoot ?? process.cwd();
      const stateRoot =
        dependencies.stateRoot ?? process.env.OPENSLACK_STATE_ROOT?.trim() ?? workspaceRoot;
      const queueV2 =
        dependencies.deliveryQueueV2 ??
        new WatchDeliveryQueueV2(join(stateRoot, '.openslack.local', 'daemon'));
      const blobStore =
        dependencies.notificationBlobStore ??
        new NotificationBlobStore({ rootPath: notificationBlobStorePath(stateRoot) });
      const receiptStore =
        dependencies.notificationReceiptStore ??
        new NotificationReceiptStore({ rootPath: notificationReceiptStorePath(stateRoot) });
      const notificationClient =
        dependencies.notificationServiceClient ??
        (config.notification_service
          ? new NotificationServiceClient({
              endpoint: config.notification_service.endpoint,
              credentialRef: config.notification_service.credential_ref,
              expectedDeploymentDigest: config.notification_service.expected_deployment_digest,
              credentialStore:
                dependencies.credentialStore ?? createDefaultCredentialStore(process.env),
              allowInsecureLoopback: config.notification_service.allow_insecure_loopback === true,
            })
          : undefined);
      this.deliveryQueueV2 = queueV2;
      this.notificationReceiptStore = receiptStore;
      this.migrationBindings = migrationBindingsForConfig(config);
      this.deliveryRouterV2 =
        dependencies.deliveryRouterV2 ??
        new WatchDeliveryRouterV2({
          queue: queueV2,
          blobStore,
          receiptStore,
          ...(notificationClient ? { notificationClient } : {}),
          sinks: this.sinks,
          watchConfigDigest: computeGitHubWatchConfigDigestV2(config),
          allowNewServiceRecords:
            dependencies.allowNewNotificationServiceRecords ??
            parseNotificationServiceAdmission(process.env),
          recordEvent: this.recordEventFn ?? undefined,
          authorityResolver: this.authorityResolver,
          refreshLiveState: dependencies.refreshLiveState,
          intervalMs: dependencies.deliveryWorkerIntervalMs,
          sinkTimeoutMs: dependencies.deliverySinkTimeoutMs,
        });
    }
  }

  /** OS-observed listener address only; never exposes ownership of the server. */
  address(): Readonly<AddressInfo> | null {
    if (!this.server?.listening) return null;
    const address = this.server.address();
    return address && typeof address !== 'string' ? Object.freeze({ ...address }) : null;
  }

  async start(port: number): Promise<void> {
    if (this.stopping) throw new Error('WATCH_DAEMON_STOPPING');
    if (this.server || this.starting) throw new Error('WATCH_DAEMON_ALREADY_STARTED');
    const starting = this.startServer(port);
    this.starting = starting;
    try {
      await starting;
      if (this.stopping) throw new Error('WATCH_DAEMON_STOPPING');
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  private async startServer(port: number): Promise<void> {
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((error) => {
        if (res.headersSent) {
          if (!req.destroyed) req.destroy();
          return;
        }
        const code =
          error instanceof WatchDeliveryQueueError || error instanceof WatchDeliveryQueueV2Error
            ? error.code
            : 'WATCH_DELIVERY_FAILED';
        jsonResponse(res, 503, {
          error: 'Repository event could not be durably accepted.',
          code,
        });
      });
    });
    this.server = server;
    try {
      this.prepareV2Runtime();
      // Load optional code before binding, but start no worker until listen
      // succeeds. A rejected start must not drain queues or retain timers.
      let ProfileWorker: typeof ProfileSyncWorker | undefined;
      try {
        ProfileWorker = (await import('./profile-sync-worker.js')).ProfileSyncWorker;
      } catch {
        // Profile-sync remains optional.
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          server.off('error', failed);
          server.off('listening', listening);
        };
        const failed = (error: Error) => {
          cleanup();
          reject(error);
        };
        const listening = () => {
          cleanup();
          resolve();
        };
        server.once('error', failed);
        server.once('listening', listening);
        try {
          server.listen(port);
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
      // A stop requested during startup owns the listener cleanup. Do not start
      // workers (or drain queued work) for a start that will be rejected.
      if (this.stopping) return;
      if (!this.legacyMigrationFinalized) this.deliveryRouter.start();
      this.deliveryRouterV2?.start();
      if (ProfileWorker) {
        try {
          this.profileSyncWorker = new ProfileWorker({
            intervalMs: 5000,
            recordEvent: this.recordEventFn
              ? async (event) => {
                  this.recordEventFn!(event);
                }
              : undefined,
          });
          this.profileSyncWorker.start();
        } catch {
          this.profileSyncWorker?.stop();
          this.profileSyncWorker = null;
        }
      }
      const address = server.address();
      const actualPort = address && typeof address !== 'string' ? address.port : port;
      console.log(`GitHub Watch Daemon listening on port ${actualPort}`);
    } catch (error) {
      try {
        await this.stopResources();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Watch daemon startup failed and cleanup could not be confirmed.',
          { cause: error },
        );
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const stopping = this.stopAfterStartup();
    this.stopping = stopping;
    try {
      await stopping;
    } finally {
      if (this.stopping === stopping) this.stopping = null;
    }
  }

  private async stopAfterStartup(): Promise<void> {
    // The internal startup failure path never awaits its own promise. A public
    // stop owns the lifecycle until both startup and resource cleanup settle.
    if (this.starting) {
      try {
        await this.starting;
      } catch {
        // The start caller receives the original error.
      }
    }
    await this.stopResources();
  }

  private async stopResources(): Promise<void> {
    const server = this.server;
    this.stopPolling();
    const errors: unknown[] = [];
    for (const stop of [
      () => this.deliveryRouter.stop(),
      () => this.deliveryRouterV2?.stop(),
      () => {
        this.profileSyncWorker?.stop();
        this.profileSyncWorker = null;
      },
    ]) {
      try {
        await stop();
      } catch (error) {
        errors.push(error);
      }
    }
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (this.server === server) this.server = null;
    if (errors.length > 0) throw new AggregateError(errors, 'Watch daemon worker cleanup failed.');
  }

  async drainDeliveryOnce(): Promise<{
    legacy: Awaited<ReturnType<WatchDeliveryRouter['drainOnce']>>;
    v2?: Awaited<ReturnType<WatchDeliveryRouterV2['drainOnce']>>;
  }> {
    this.prepareV2Runtime();
    const legacy = this.legacyMigrationFinalized
      ? emptyLegacyDrainResult()
      : await this.deliveryRouter.drainOnce();
    if (!this.deliveryRouterV2) return { legacy };
    this.refreshV1Migration();
    return { legacy, v2: await this.deliveryRouterV2.drainOnce() };
  }

  async once(
    event: NormalizedIssueEvent,
    sourceRef: string = 'github.watch.webhook',
    awaitDelivery = true,
  ): Promise<CollaborationEventRecord | null> {
    this.prepareV2Runtime();
    return (await this.processIssueEvent(event, sourceRef, awaitDelivery)).collabEvent;
  }

  private async processIssueEvent(
    event: NormalizedIssueEvent,
    sourceRef: string,
    awaitDelivery: boolean,
  ): Promise<{
    accepted: boolean;
    deliveryId?: string;
    collabEvent: CollaborationEventRecord | null;
  }> {
    const repoConfig = this.config.repositories.find((r) => repositoriesMatch(event, r));
    if (!repoConfig) return { accepted: false, collabEvent: null };

    const matches = matchesRepoConfig(event, repoConfig);
    const repositoryEvent = asIssueRepositoryEvent(event, sourceRef);
    const routes = matches ? configuredRoutes(this.config, repoConfig.routes) : [];
    const enqueue = await this.admitRepositoryEvent(repositoryEvent, routes, awaitDelivery);
    if (enqueue.outcome === 'duplicate') {
      return {
        accepted: false,
        deliveryId: enqueue.deliveryId,
        collabEvent: null,
      };
    }

    const eventType = matches ? 'task.created' : 'task.blocked';
    const summary = matches
      ? `Issue ${event.owner}/${event.repo}#${event.issueNumber} matches watch filters: ${event.title}`
      : `Issue ${event.owner}/${event.repo}#${event.issueNumber} did not match watch filters`;

    let collabEvent: CollaborationEventRecord | null = null;
    try {
      if (this.recordEventFn) {
        collabEvent = this.recordEventFn({
          type: eventType,
          actor: { id: 'github-watch', kind: 'github', provider: 'github' },
          object: {
            kind: 'issue',
            id: `${event.owner}/${event.repo}#${event.issueNumber}`,
            url: event.url,
          },
          source: { kind: 'github', ref: sourceRef },
          summary,
          visibility: 'local',
          redacted: false,
          containsSensitiveData: false,
          metadata: {
            labels: event.labels,
            action: event.action,
            deliveryId: event.deliveryId || undefined,
          },
        });
      }
    } catch {
      // best-effort event recording
    }

    if (
      repositoryEvent.kind === 'issue' &&
      matches &&
      repoConfig.auto_claim?.enabled &&
      this.autoClaimFn
    ) {
      const agentIds = repoConfig.auto_claim.agent_ids ?? [];
      if (agentIds.length > 0) {
        const autoClaim = async () => {
          try {
            await this.autoClaimFn!(repositoryEvent, agentIds);
          } catch (err) {
            console.error(
              `[Auto-Claim] Error for ${event.owner}/${event.repo}#${event.issueNumber}: ${err instanceof Error ? err.message : 'unknown error'}`,
            );
            if (awaitDelivery) throw err;
          }
        };
        if (awaitDelivery) await autoClaim();
        else queueMicrotask(() => void autoClaim());
      }
    }

    return {
      accepted: true,
      deliveryId: enqueue.deliveryId,
      collabEvent,
    };
  }

  async observeRepositoryEvent(
    event: Exclude<RepositoryEvent, { kind: 'issue' | 'push' }>,
    repoConfig:
      | GitHubWatchConfig['repositories'][number]
      | GitHubWatchConfigV2['repositories'][number],
    awaitDelivery = false,
  ): Promise<boolean> {
    this.prepareV2Runtime();
    const enqueue = await this.admitRepositoryEvent(
      event,
      configuredRoutes(this.config, repoConfig.routes),
      awaitDelivery,
    );
    if (enqueue.outcome === 'duplicate') return false;
    return true;
  }

  async pollAll(): Promise<{ reposPolled: number; eventsDispatched: number; errors: string[] }> {
    this.prepareV2Runtime();
    const result = { reposPolled: 0, eventsDispatched: 0, errors: [] as string[] };

    for (const repoConfig of this.config.repositories) {
      const repoKey = `${repoConfig.owner}/${repoConfig.repo}`;
      result.reposPolled++;
      const repository = canonicalizeRepositoryName(repoConfig.owner, repoConfig.repo);
      if (!repository) {
        result.errors.push(`Invalid configured repository: ${repoKey}`);
        continue;
      }
      const resolution = await this.authorityResolver.resolve(repository);
      if (!resolution.ok) {
        result.errors.push(`${resolution.diagnostic.code}: ${resolution.diagnostic.repository}`);
        continue;
      }

      const cursor = this.cursorStore.getCursor(repoKey);
      const since = cursor?.lastSeenAt ?? new Date(Date.now() - 5 * 60_000).toISOString();

      const pollResult = await pollRepoIssues(
        resolution.client.octokit,
        repoConfig.owner,
        repoConfig.repo,
        since,
      );

      if (pollResult.error) {
        result.errors.push(pollResult.error);
        continue;
      }

      for (const issue of pollResult.issues) {
        const normalized = normalizePollIssue(issue, repoConfig.owner, repoConfig.repo);
        const eventKey = githubWebhookEventKey('issues', normalized.action);
        if (!eventKey || !repoConfig.events.includes(eventKey)) continue;
        const event = await this.once(normalized, 'github.watch.poll', false);
        if (event) result.eventsDispatched++;
      }

      this.cursorStore.updateCursor(repoKey, pollResult.newCursor);
    }

    if (!this.legacyMigrationFinalized) await this.deliveryRouter.drainOnce();
    if (this.deliveryRouterV2) {
      this.refreshV1Migration();
      await this.deliveryRouterV2.drainOnce();
    }

    return result;
  }

  async startPolling(intervalSeconds: number = 300): Promise<void> {
    this.prepareV2Runtime();
    if (!this.legacyMigrationFinalized) this.deliveryRouter.start();
    this.deliveryRouterV2?.start();
    const firstResult = await this.pollAll();
    console.log(
      `[Poll] Initial poll complete: ${firstResult.reposPolled} repos, ${firstResult.eventsDispatched} events`,
    );

    this.pollTimer = setInterval(async () => {
      if (this.pollInFlight) return;
      this.pollInFlight = true;
      try {
        const pollResult = await this.pollAll();
        if (pollResult.eventsDispatched > 0 || pollResult.errors.length > 0) {
          console.log(
            `[Poll] ${pollResult.reposPolled} repos, ${pollResult.eventsDispatched} events${pollResult.errors.length > 0 ? `, ${pollResult.errors.length} errors` : ''}`,
          );
        }
      } catch (err) {
        console.error(`[Poll] Error: ${(err as Error).message}`);
      } finally {
        this.pollInFlight = false;
      }
    }, intervalSeconds * 1000);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/github/webhook') {
      jsonResponse(res, 404, { error: 'Not found' });
      return;
    }

    const headers: Record<string, string | undefined> = {};
    for (const key of Object.keys(req.headers)) {
      headers[key] = req.headers[key] as string | undefined;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readWebhookBody(req, this.webhookBodyReadOptions);
    } catch (error) {
      if (error instanceof WebhookBodyReadError) {
        closingJsonResponse(req, res, error.statusCode, {
          error: error.message,
          code: error.code,
        });
      } else {
        closingJsonResponse(req, res, 400, { error: 'Could not read webhook body' });
      }
      return;
    }

    const signature = headers['x-hub-signature-256'];
    if (!verifyGitHubWebhookSignature(rawBody, signature, this.secret)) {
      jsonResponse(res, 401, { error: 'Invalid signature' });
      return;
    }

    const gitHubEvent = headers['x-github-event'];
    if (!isGitHubWebhookEventName(gitHubEvent)) {
      jsonResponse(res, 202, { ok: true, ignored: `event type: ${gitHubEvent}` });
      return;
    }

    let payload: unknown;
    try {
      const body = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
      payload = JSON.parse(body);
    } catch {
      jsonResponse(res, 400, { error: 'Invalid JSON' });
      return;
    }

    const root =
      payload !== null && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : null;
    const action = typeof root?.action === 'string' ? root.action : undefined;
    const eventKey = githubWebhookEventKey(gitHubEvent, action);
    if (!eventKey) {
      jsonResponse(res, 202, {
        ok: true,
        ignored: `action ${action ?? '(missing)'} for ${gitHubEvent}`,
      });
      return;
    }

    if (gitHubEvent === 'issues') {
      const normalized = normalizeIssueEvent(payload, headers);
      if (!normalized) {
        jsonResponse(res, 400, { error: 'Could not normalize issue event' });
        return;
      }

      const repoConfig = this.config.repositories.find((r) => repositoriesMatch(normalized, r));
      if (!repoConfig) {
        jsonResponse(res, 202, {
          ok: true,
          ignored: `repo not in allowlist: ${normalized.owner}/${normalized.repo}`,
        });
        return;
      }

      if (!repoConfig.events.includes(eventKey)) {
        jsonResponse(res, 202, {
          ok: true,
          ignored: `action ${normalized.action} not watched for ${normalized.owner}/${normalized.repo}`,
        });
        return;
      }

      const result = await this.processIssueEvent(normalized, 'github.watch.webhook', false);
      if (result.accepted) {
        jsonResponse(res, 200, {
          ok: true,
          delivery_id: result.deliveryId,
          ...(result.collabEvent ? { event_id: result.collabEvent.id } : {}),
        });
      } else {
        jsonResponse(res, 200, { ok: true, ignored: 'duplicate or filtered' });
      }
      return;
    }

    if (gitHubEvent === 'push') {
      const { normalizePushEvent } = await import('./push-normalizer.js');
      const normalized = normalizePushEvent(payload, headers);
      if (!normalized) {
        jsonResponse(res, 202, { ok: true, ignored: 'no relevant commits' });
        return;
      }

      const repoConfig = this.config.repositories.find((r) => repositoriesMatch(normalized, r));
      if (!repoConfig) {
        jsonResponse(res, 202, {
          ok: true,
          ignored: `repo not in allowlist: ${normalized.owner}/${normalized.repo}`,
        });
        return;
      }

      if (!repoConfig.events.includes('push')) {
        jsonResponse(res, 202, {
          ok: true,
          ignored: `push not watched for ${normalized.owner}/${normalized.repo}`,
        });
        return;
      }

      const result = await this.processPushEvent(normalized, false);
      if (result.accepted) {
        jsonResponse(res, 200, {
          ok: true,
          delivery_id: result.deliveryId,
          ...(result.collabEvent ? { event_id: result.collabEvent.id } : {}),
        });
      } else {
        jsonResponse(res, 200, { ok: true, ignored: 'duplicate or filtered' });
      }
      return;
    }

    const normalized = normalizeRepositoryEvent(gitHubEvent, payload, headers);
    if (!normalized || normalized.kind === 'issue' || normalized.kind === 'push') {
      jsonResponse(res, 400, { error: `Could not normalize ${gitHubEvent} event` });
      return;
    }

    const repoConfig = this.config.repositories.find((repository) =>
      repositoriesMatch(normalized.repository, repository),
    );
    if (!repoConfig) {
      jsonResponse(res, 202, {
        ok: true,
        ignored: `repo not in allowlist: ${normalized.repository.fullName}`,
      });
      return;
    }
    if (!repoConfig.events.includes(normalized.eventKey)) {
      jsonResponse(res, 202, {
        ok: true,
        ignored: `${normalized.eventKey} not watched for ${normalized.repository.fullName}`,
      });
      return;
    }

    const dispatched = await this.observeRepositoryEvent(normalized, repoConfig);
    jsonResponse(
      res,
      200,
      dispatched
        ? { ok: true, event_key: normalized.eventKey }
        : { ok: true, ignored: 'duplicate or filtered' },
    );
  }

  async handlePushEvent(
    event: NormalizedPushEvent,
    awaitDelivery = true,
  ): Promise<CollaborationEventRecord | null> {
    this.prepareV2Runtime();
    return (await this.processPushEvent(event, awaitDelivery)).collabEvent;
  }

  private async processPushEvent(
    event: NormalizedPushEvent,
    awaitDelivery: boolean,
  ): Promise<{
    accepted: boolean;
    deliveryId?: string;
    collabEvent: CollaborationEventRecord | null;
  }> {
    const repositoryEvent = asPushRepositoryEvent(event);
    const repoConfig = this.config.repositories.find((repository) =>
      repositoriesMatch(repositoryEvent.repository, repository),
    );
    const routes =
      repoConfig?.events.includes('push') === true
        ? configuredRoutes(this.config, repoConfig.routes)
        : [];
    const enqueue = await this.admitRepositoryEvent(repositoryEvent, routes, awaitDelivery);
    if (enqueue.outcome === 'duplicate') {
      return {
        accepted: false,
        deliveryId: enqueue.deliveryId,
        collabEvent: null,
      };
    }

    const hasPostChanges = event.commits.length > 0;

    // Load profile-sync config to determine mode
    let psConfig: ProfileSyncConfig | null = null;
    try {
      const { loadProfileSyncConfig } = await import('./profile-sync-config.js');
      psConfig = loadProfileSyncConfig();
    } catch {
      // config missing or invalid — fall through to default behavior
    }

    // Determine if this push matches the configured source repo
    const pushRepo = `${event.owner}/${event.repo}`;
    const configMatches = psConfig && psConfig.source.repo === pushRepo;

    let collabEvent: CollaborationEventRecord | null = null;
    try {
      if (this.recordEventFn) {
        collabEvent = this.recordEventFn({
          type: hasPostChanges && configMatches ? 'profile_sync.triggered' : 'push.detected',
          actor: { id: 'github-watch', kind: 'github', provider: 'github' },
          object: {
            kind: 'push',
            id: `${event.owner}/${event.repo}@${event.after}`,
          },
          source: { kind: 'github', ref: 'github.watch.webhook' },
          summary: hasPostChanges
            ? `Push to ${event.owner}/${event.repo} contains whitepaper changes (${event.commits.length} commit(s))`
            : `Push to ${event.owner}/${event.repo} (no whitepaper changes)`,
          visibility: 'local',
          redacted: false,
          containsSensitiveData: false,
          metadata: {
            ref: event.ref,
            commits: event.commits.length,
            hasPostChanges,
            configMatches: configMatches ?? false,
            mode: psConfig?.mode ?? 'none',
          },
        });
      }
    } catch {
      // best-effort event recording
    }

    // If no profile-sync config or repo doesn't match, stop here
    if (!configMatches || !psConfig) {
      return {
        accepted: true,
        deliveryId: enqueue.deliveryId,
        collabEvent,
      };
    }

    // Mode: manual — record triggered event only (already done above)
    if (psConfig.mode === 'manual') {
      return {
        accepted: true,
        deliveryId: enqueue.deliveryId,
        collabEvent,
      };
    }

    // Mode: watch — record triggered + console notification
    if (psConfig.mode === 'watch') {
      console.log(
        `[Profile Sync Watch] Push to ${pushRepo} detected ${event.commits.length} post change(s). Run 'openslack collaboration workflow profile-sync run' to create PR.`,
      );
      return {
        accepted: true,
        deliveryId: enqueue.deliveryId,
        collabEvent,
      };
    }

    // Mode: auto-pr — enqueue job for worker
    if (psConfig.mode === 'auto-pr') {
      try {
        const { enqueueProfileSyncJob } = await import('./profile-sync-queue.js');

        const job = enqueueProfileSyncJob({
          deliveryId: event.deliveryId || `${event.owner}/${event.repo}@${event.after}`,
          sourceRepo: psConfig.source.repo,
          sourceSha: event.after,
          targetRepo: psConfig.target.repo,
          marker: psConfig.target.marker,
          config: psConfig,
        });

        if (!job) {
          console.log(`[Profile Sync Auto-PR] Duplicate delivery ${event.deliveryId}, skipping.`);
          return {
            accepted: true,
            deliveryId: enqueue.deliveryId,
            collabEvent,
          };
        }

        if (this.recordEventFn) {
          try {
            this.recordEventFn({
              type: 'profile_sync.queued',
              actor: { id: 'github-watch', kind: 'github', provider: 'github' },
              object: { kind: 'job', id: job.id },
              source: { kind: 'github', ref: 'profile-sync.queue' },
              summary: `Enqueued profile-sync job ${job.id} for ${pushRepo}`,
              visibility: 'local',
              redacted: false,
              containsSensitiveData: false,
              metadata: {
                jobId: job.id,
                sourceRepo: psConfig.source.repo,
                sourceSha: event.after,
                deliveryId: event.deliveryId,
                correlationId: job.id,
              },
            });
          } catch {
            // best-effort
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[Profile Sync Auto-PR] Failed to enqueue: ${msg}`);
      }
    }

    return {
      accepted: true,
      deliveryId: enqueue.deliveryId,
      collabEvent,
    };
  }

  private prepareV2Runtime(): void {
    if (this.v2Prepared || !this.deliveryQueueV2 || !this.notificationReceiptStore) return;
    this.deliveryQueueV2.recoverAcceptedReceipts(this.notificationReceiptStore);
    this.legacyMigrationFinalized = this.deliveryQueue.isV2MigrationFinalized(
      this.deliveryQueueV2.statePath,
    );
    if (!this.legacyMigrationFinalized) this.refreshV1Migration();
    this.v2Prepared = true;
  }

  private refreshV1Migration(): void {
    if (!this.deliveryQueueV2 || this.legacyMigrationFinalized) return;
    migrateWatchDeliveryQueueV1ToV2({
      v1: this.deliveryQueue,
      v2: this.deliveryQueueV2,
      bindings: this.migrationBindings,
    });
  }

  private async admitRepositoryEvent(
    event: RepositoryEvent,
    routes: GitHubWatchRoute[] | GitHubWatchRouteV2[],
    awaitDelivery: boolean,
  ): Promise<{ outcome: 'enqueued' | 'duplicate'; deliveryId?: string }> {
    this.prepareV2Runtime();
    if (this.deliveryRouterV2) {
      const result: WatchDeliveryV2AdmissionResult = await this.deliveryRouterV2.admit(
        event,
        routes as GitHubWatchRouteV2[],
      );
      if (result.outcome === 'conflict') {
        throw new WatchDeliveryQueueV2Error(
          'QUEUE_TRANSITION_INVALID',
          'A GitHub delivery identity was reused for a different event.',
        );
      }
      if (awaitDelivery) {
        if (!this.legacyMigrationFinalized) await this.deliveryRouter.drainOnce();
        this.refreshV1Migration();
        await this.deliveryRouterV2.drainOnce();
      } else {
        if (!this.legacyMigrationFinalized) this.deliveryRouter.scheduleDrain();
        this.deliveryRouterV2.scheduleDrain();
      }
      return {
        outcome: result.outcome,
        deliveryId: result.routeRecordIds[0],
      };
    }

    const enqueue = this.deliveryQueue.claimAndEnqueue(
      toPersistableRepositoryEvent(event),
      routes as GitHubWatchRoute[],
    );
    if (enqueue.outcome === 'conflict') {
      throw new WatchDeliveryQueueError(
        'QUEUE_TRANSITION_INVALID',
        'A GitHub delivery identity was reused for a different event.',
      );
    }
    if (enqueue.outcome === 'duplicate') {
      return { outcome: 'duplicate', deliveryId: enqueue.delivery?.id };
    }
    if (routes.length > 0) {
      this.deliveryRouter.remember(event);
      if (awaitDelivery) await this.deliveryRouter.drainOnce();
      else this.deliveryRouter.scheduleDrain();
    }
    return { outcome: 'enqueued', deliveryId: enqueue.delivery.id };
  }
}

function emptyLegacyDrainResult(): Awaited<ReturnType<WatchDeliveryRouter['drainOnce']>> {
  return { claimed: 0, completed: 0, retryable: 0, failed: 0 };
}

function isWatchConfigV2(
  config: GitHubWatchConfig | GitHubWatchConfigV2,
): config is GitHubWatchConfigV2 {
  return config.schema === 'openslack.github_watch.v2';
}

function configuredRoutes(
  config: GitHubWatchConfig | GitHubWatchConfigV2,
  routes:
    | GitHubWatchConfig['repositories'][number]['routes']
    | GitHubWatchConfigV2['repositories'][number]['routes'],
): GitHubWatchRoute[] | GitHubWatchRouteV2[] {
  if (isWatchConfigV2(config)) return (routes ?? []) as GitHubWatchRouteV2[];
  return (routes ?? [{ sink: 'console' as const }]) as GitHubWatchRoute[];
}

function migrationBindingsForConfig(config: GitHubWatchConfigV2): LegacyWatchRouteBindingV2[] {
  const bindings: LegacyWatchRouteBindingV2[] = [];
  for (const repository of config.repositories) {
    for (const route of repository.routes ?? []) {
      const routeKey = canonicalWatchRouteKey(repository, route);
      if (!routeKey) {
        throw new TypeError('A v2 route could not be canonicalized for legacy migration.');
      }
      bindings.push({
        routeKey,
        routeId: route.id,
        routingEpoch: route.delivery.routing_epoch,
      });
    }
  }
  return bindings;
}

export function parseNotificationServiceAdmission(env: NodeJS.ProcessEnv): boolean {
  const value = env.OPENSLACK_NOTIFICATION_SERVICE_NEW_RECORDS;
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  throw new TypeError('OPENSLACK_NOTIFICATION_SERVICE_NEW_RECORDS must be exactly true or false.');
}

function asIssueRepositoryEvent(
  event: NormalizedIssueEvent,
  sourceRef: string,
): NormalizedIssueEvent & IssueRepositoryEvent {
  if ('kind' in event && event.kind === 'issue') {
    return event as NormalizedIssueEvent & IssueRepositoryEvent;
  }
  const repository = canonicalizeRepositoryName(event.owner, event.repo);
  const eventKey = githubWebhookEventKey('issues', event.action);
  if (!repository || !eventKey || !eventKey.startsWith('issues.')) {
    throw new TypeError('The issue event cannot be normalized for durable delivery.');
  }
  return {
    ...event,
    kind: 'issue',
    eventKey: eventKey as IssueRepositoryEvent['eventKey'],
    action: event.action as IssueRepositoryEvent['action'],
    repository,
    object: {
      kind: 'issue',
      id: `${repository.canonicalFullName}#${event.issueNumber}`,
      number: event.issueNumber,
    },
    source: sourceRef === 'github.watch.poll' ? 'poll' : 'webhook',
    observedAt: event.updatedAt,
    metadata: {
      informational: false,
      senderLogin: event.senderLogin,
    },
  };
}

function asPushRepositoryEvent(
  event: NormalizedPushEvent,
): NormalizedPushEvent & PushRepositoryEvent {
  if ('kind' in event && event.kind === 'push') {
    return event as NormalizedPushEvent & PushRepositoryEvent;
  }
  const repository = canonicalizeRepositoryName(event.owner, event.repo);
  if (!repository) {
    throw new TypeError('The push event cannot be normalized for durable delivery.');
  }
  return {
    ...event,
    kind: 'push',
    eventKey: 'push',
    action: 'push',
    repository,
    object: {
      kind: 'push',
      id: `${repository.canonicalFullName}@${event.after}`,
    },
    source: 'webhook',
    observedAt: event.commits[event.commits.length - 1]?.timestamp ?? new Date().toISOString(),
    metadata: {
      informational: false,
      senderLogin: event.pusher,
    },
  };
}
