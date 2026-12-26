import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import type { OpenSlackMcpHttpAuditEvent } from './http-host.js';
import {
  createWorkflowEffectDecisionAuthority,
  type HumanWorkflowEffectDecisionBinding,
  type WorkflowEffectApprovalDecision,
} from '@openslack/workflows';
import type {
  OpenSlackWorkflowApprovalAttestationPort,
  WorkflowApprovalAttestationRequest,
} from './workflow-approvals.js';
import { createOpenSlackWorkflowApprovalAttestationPort } from './workflow-approvals.js';

const MIN_BINDING_TTL_MS = 1_000;
const BINDING_TTL_MS = 30_000;
const MAX_REQUEST_BYTES = 8 * 1024;
const CHALLENGE_ID = /^[A-Za-z0-9-]{1,128}$/u;

export type RemoteHumanAttestationErrorCode =
  | 'REMOTE_HUMAN_ATTESTATION_ABORTED'
  | 'REMOTE_HUMAN_ATTESTATION_BUSY'
  | 'REMOTE_HUMAN_ATTESTATION_CONFIRMATION_MISMATCH'
  | 'REMOTE_HUMAN_ATTESTATION_EXPIRED'
  | 'REMOTE_HUMAN_ATTESTATION_INVALID'
  | 'REMOTE_HUMAN_ATTESTATION_NOT_FOUND';

export class RemoteHumanAttestationError extends Error {
  constructor(
    readonly code: RemoteHumanAttestationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RemoteHumanAttestationError';
  }
}

function fail(code: RemoteHumanAttestationErrorCode, message: string): never {
  throw new RemoteHumanAttestationError(code, message);
}

export interface RemoteHumanAttestationChallenge {
  readonly challengeId: string;
  readonly expiresAt: string;
  readonly expectedConfirmation: 'APPROVE' | 'REJECT';
  readonly workspaceId: string;
  readonly humanPrincipalId: string;
  readonly runId: string;
  readonly approvalId: string;
  readonly decision: WorkflowEffectApprovalDecision;
  readonly reason: string;
  readonly reasonHash: string;
  readonly requiredCapability: string;
  readonly correlationId: string;
  readonly approvalExpiresAt: string;
}

interface PendingChallenge {
  readonly details: RemoteHumanAttestationChallenge;
  readonly request: WorkflowApprovalAttestationRequest;
  readonly expiresAtMs: number;
  readonly timer: NodeJS.Timeout;
  readonly onAbort: () => void;
  readonly resolve: (binding: HumanWorkflowEffectDecisionBinding) => void;
  readonly reject: (error: Error) => void;
  reserved: boolean;
  deferredError?: Error;
}

export interface RemoteHumanAttestationBroker {
  readonly humanPrincipalId: string;
  readonly workspaceId: string;
  readonly authority: ReturnType<typeof createWorkflowEffectDecisionAuthority>;
  readonly attestation: OpenSlackWorkflowApprovalAttestationPort;
  attest(request: WorkflowApprovalAttestationRequest): Promise<HumanWorkflowEffectDecisionBinding>;
  list(): readonly RemoteHumanAttestationChallenge[];
  get(challengeId: string): RemoteHumanAttestationChallenge | undefined;
  checkDecision(
    challengeId: string,
    confirmation: string,
  ): { readonly ok: true } | { readonly ok: false; readonly code: RemoteHumanAttestationErrorCode };
  reserveDecision(
    challengeId: string,
    confirmation: string,
  ):
    | {
        readonly ok: true;
        readonly reservation: {
          commit(): Readonly<{
            challengeId: string;
            runId: string;
            approvalId: string;
            decision: WorkflowEffectApprovalDecision;
            attestedAt: string;
          }>;
          rollback(): void;
        };
      }
    | { readonly ok: false; readonly code: RemoteHumanAttestationErrorCode };
  decide(
    challengeId: string,
    confirmation: string,
  ): Readonly<{
    challengeId: string;
    runId: string;
    approvalId: string;
    decision: WorkflowEffectApprovalDecision;
    attestedAt: string;
  }>;
  close(): Promise<void>;
}

export interface CreateRemoteHumanAttestationBrokerOptions {
  readonly stateRoot: string;
  readonly workspaceId: string;
  readonly humanPrincipalId: string;
  readonly maxPending?: number;
  readonly now?: () => number;
}

/**
 * Host-owned per-decision human channel for the remote MCP service. The agent
 * request blocks on an opaque challenge; only the independently authenticated
 * human HTTP route can answer it with the exact expected confirmation word.
 */
export function createRemoteHumanAttestationBroker(
  options: CreateRemoteHumanAttestationBrokerOptions,
): RemoteHumanAttestationBroker {
  const maxPending = options.maxPending ?? 64;
  if (
    !Number.isInteger(maxPending) ||
    maxPending < 1 ||
    maxPending > 1_024 ||
    typeof options.humanPrincipalId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(options.humanPrincipalId)
  ) {
    throw new TypeError('Remote human attestation options are invalid.');
  }
  const now = options.now ?? Date.now;
  const authority = createWorkflowEffectDecisionAuthority({
    workspaceId: options.workspaceId,
    humanPrincipalIds: [options.humanPrincipalId],
    capabilities: ['workflow.effect.decide'],
    maxBindingTtlMs: 60_000,
  });
  const pending = new Map<string, PendingChallenge>();

  const finish = (challengeId: string): PendingChallenge | undefined => {
    const challenge = pending.get(challengeId);
    if (!challenge) return undefined;
    clearTimeout(challenge.timer);
    challenge.request.signal.removeEventListener('abort', challenge.onAbort);
    pending.delete(challengeId);
    return challenge;
  };
  const rejectPending = (challengeId: string, error: Error): void => {
    const active = pending.get(challengeId);
    if (active?.reserved) {
      active.deferredError ??= error;
      return;
    }
    const challenge = finish(challengeId);
    challenge?.reject(error);
  };

  const attest = (request: WorkflowApprovalAttestationRequest) =>
    new Promise<HumanWorkflowEffectDecisionBinding>((resolve, reject) => {
      const at = now();
      if (request.signal.aborted) {
        reject(
          new RemoteHumanAttestationError(
            'REMOTE_HUMAN_ATTESTATION_ABORTED',
            'The workflow approval request was aborted before human attestation.',
          ),
        );
        return;
      }
      if (
        Date.parse(request.deadlineAt) - at < MIN_BINDING_TTL_MS ||
        Date.parse(request.approvalExpiresAt) - at < MIN_BINDING_TTL_MS
      ) {
        reject(
          new RemoteHumanAttestationError(
            'REMOTE_HUMAN_ATTESTATION_EXPIRED',
            'The workflow approval request is too close to expiry for human attestation.',
          ),
        );
        return;
      }
      if (pending.size >= maxPending) {
        reject(
          new RemoteHumanAttestationError(
            'REMOTE_HUMAN_ATTESTATION_BUSY',
            'The remote human attestation channel is at capacity.',
          ),
        );
        return;
      }
      const challengeId = `human-attestation-${randomUUID()}`;
      const expiresAtMs = Math.min(
        Date.parse(request.deadlineAt),
        Date.parse(request.approvalExpiresAt),
      );
      const details: RemoteHumanAttestationChallenge = Object.freeze({
        challengeId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        expectedConfirmation: request.decision === 'approved' ? 'APPROVE' : 'REJECT',
        workspaceId: options.workspaceId,
        humanPrincipalId: options.humanPrincipalId,
        runId: request.runId,
        approvalId: request.approvalId,
        decision: request.decision,
        reason: request.reason,
        reasonHash: request.reasonHash,
        requiredCapability: request.requiredCapability,
        correlationId: request.correlationId,
        approvalExpiresAt: request.approvalExpiresAt,
      });
      const onAbort = (): void => {
        rejectPending(
          challengeId,
          new RemoteHumanAttestationError(
            'REMOTE_HUMAN_ATTESTATION_ABORTED',
            'The workflow approval request was aborted while awaiting human attestation.',
          ),
        );
      };
      const timer = setTimeout(
        () => {
          rejectPending(
            challengeId,
            new RemoteHumanAttestationError(
              'REMOTE_HUMAN_ATTESTATION_EXPIRED',
              'The remote human attestation challenge expired.',
            ),
          );
        },
        Math.max(0, expiresAtMs - at),
      );
      timer.unref?.();
      request.signal.addEventListener('abort', onAbort, { once: true });
      pending.set(challengeId, {
        details,
        request,
        expiresAtMs,
        timer,
        onAbort,
        resolve,
        reject,
        reserved: false,
      });
    });

  const list = (): readonly RemoteHumanAttestationChallenge[] => {
    const at = now();
    for (const [challengeId, challenge] of pending) {
      if (at >= challenge.expiresAtMs) {
        rejectPending(
          challengeId,
          new RemoteHumanAttestationError(
            'REMOTE_HUMAN_ATTESTATION_EXPIRED',
            'The remote human attestation challenge expired.',
          ),
        );
      }
    }
    return Object.freeze(
      [...pending.values()]
        .map((challenge) => challenge.details)
        .sort(
          (left, right) =>
            left.expiresAt.localeCompare(right.expiresAt) ||
            left.challengeId.localeCompare(right.challengeId),
        ),
    );
  };

  const get = (challengeId: string): RemoteHumanAttestationChallenge | undefined => {
    list();
    return pending.get(challengeId)?.details;
  };

  const decide = (challengeId: string, confirmation: string) => {
    const challenge = pending.get(challengeId);
    if (!challenge) {
      return fail(
        'REMOTE_HUMAN_ATTESTATION_NOT_FOUND',
        'The remote human attestation challenge is not pending.',
      );
    }
    if (challenge.reserved) {
      return fail(
        'REMOTE_HUMAN_ATTESTATION_BUSY',
        'The remote human attestation challenge is being audited.',
      );
    }
    const at = now();
    if (at >= challenge.expiresAtMs) {
      rejectPending(
        challengeId,
        new RemoteHumanAttestationError(
          'REMOTE_HUMAN_ATTESTATION_EXPIRED',
          'The remote human attestation challenge expired.',
        ),
      );
      return fail(
        'REMOTE_HUMAN_ATTESTATION_EXPIRED',
        'The remote human attestation challenge expired.',
      );
    }
    if (confirmation !== challenge.details.expectedConfirmation) {
      return fail(
        'REMOTE_HUMAN_ATTESTATION_CONFIRMATION_MISMATCH',
        'The independent human credential did not confirm the exact requested decision.',
      );
    }
    const expiresAtMs = Math.min(
      at + BINDING_TTL_MS,
      Date.parse(challenge.request.deadlineAt),
      Date.parse(challenge.request.approvalExpiresAt),
    );
    if (expiresAtMs - at < MIN_BINDING_TTL_MS) {
      const error = new RemoteHumanAttestationError(
        'REMOTE_HUMAN_ATTESTATION_EXPIRED',
        'The remote human attestation challenge no longer has a valid binding lifetime.',
      );
      rejectPending(challengeId, error);
      throw error;
    }
    let binding: HumanWorkflowEffectDecisionBinding;
    try {
      binding = authority.issueHumanDecisionBinding({
        principalId: options.humanPrincipalId,
        capability: challenge.request.requiredCapability,
        runId: challenge.request.runId,
        approvalId: challenge.request.approvalId,
        correlationId: challenge.request.correlationId,
        approvalExpiresAt: challenge.request.approvalExpiresAt,
        decision: challenge.request.decision,
        reasonHash: challenge.request.reasonHash,
        expiresAt: new Date(expiresAtMs).toISOString(),
      });
    } catch {
      const error = new RemoteHumanAttestationError(
        'REMOTE_HUMAN_ATTESTATION_INVALID',
        'The independent human attestation could not be bound to this decision.',
      );
      rejectPending(challengeId, error);
      throw error;
    }
    finish(challengeId);
    challenge.resolve(binding);
    return Object.freeze({
      challengeId,
      runId: challenge.details.runId,
      approvalId: challenge.details.approvalId,
      decision: challenge.details.decision,
      attestedAt: new Date(at).toISOString(),
    });
  };

  const checkDecision = (
    challengeId: string,
    confirmation: string,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly code: RemoteHumanAttestationErrorCode } => {
    const challenge = pending.get(challengeId);
    if (!challenge) return Object.freeze({ ok: false, code: 'REMOTE_HUMAN_ATTESTATION_NOT_FOUND' });
    if (challenge.reserved) {
      return Object.freeze({ ok: false, code: 'REMOTE_HUMAN_ATTESTATION_BUSY' });
    }
    const at = now();
    if (at >= challenge.expiresAtMs) {
      return Object.freeze({ ok: false, code: 'REMOTE_HUMAN_ATTESTATION_EXPIRED' });
    }
    if (confirmation !== challenge.details.expectedConfirmation) {
      return Object.freeze({
        ok: false,
        code: 'REMOTE_HUMAN_ATTESTATION_CONFIRMATION_MISMATCH',
      });
    }
    const expiresAtMs = Math.min(
      at + BINDING_TTL_MS,
      Date.parse(challenge.request.deadlineAt),
      Date.parse(challenge.request.approvalExpiresAt),
    );
    if (expiresAtMs - at < MIN_BINDING_TTL_MS) {
      return Object.freeze({ ok: false, code: 'REMOTE_HUMAN_ATTESTATION_EXPIRED' });
    }
    return Object.freeze({ ok: true });
  };

  const reserveDecision = (
    challengeId: string,
    confirmation: string,
  ):
    | {
        readonly ok: true;
        readonly reservation: {
          commit(): Readonly<{
            challengeId: string;
            runId: string;
            approvalId: string;
            decision: WorkflowEffectApprovalDecision;
            attestedAt: string;
          }>;
          rollback(): void;
        };
      }
    | { readonly ok: false; readonly code: RemoteHumanAttestationErrorCode } => {
    const challenge = pending.get(challengeId);
    if (!challenge) return Object.freeze({ ok: false, code: 'REMOTE_HUMAN_ATTESTATION_NOT_FOUND' });
    if (challenge.reserved) {
      return Object.freeze({ ok: false, code: 'REMOTE_HUMAN_ATTESTATION_BUSY' });
    }
    const checked = checkDecision(challengeId, confirmation);
    if (!checked.ok) return checked;
    challenge.reserved = true;
    let settled = false;
    return Object.freeze({
      ok: true as const,
      reservation: Object.freeze({
        commit: () => {
          if (settled) {
            throw new RemoteHumanAttestationError(
              'REMOTE_HUMAN_ATTESTATION_INVALID',
              'The remote human attestation reservation is already settled.',
            );
          }
          settled = true;
          challenge.reserved = false;
          if (challenge.deferredError !== undefined) {
            const error = challenge.deferredError;
            rejectPending(challengeId, error);
            throw error;
          }
          const at = now();
          if (
            at >= challenge.expiresAtMs ||
            challenge.request.signal.aborted ||
            confirmation !== challenge.details.expectedConfirmation
          ) {
            const error = new RemoteHumanAttestationError(
              challenge.request.signal.aborted
                ? 'REMOTE_HUMAN_ATTESTATION_ABORTED'
                : at >= challenge.expiresAtMs
                  ? 'REMOTE_HUMAN_ATTESTATION_EXPIRED'
                  : 'REMOTE_HUMAN_ATTESTATION_CONFIRMATION_MISMATCH',
              'The remote human attestation is no longer valid at commit.',
            );
            rejectPending(challengeId, error);
            throw error;
          }
          const expiresAtMs = Math.min(
            at + BINDING_TTL_MS,
            Date.parse(challenge.request.deadlineAt),
            Date.parse(challenge.request.approvalExpiresAt),
          );
          if (expiresAtMs - at < MIN_BINDING_TTL_MS) {
            const error = new RemoteHumanAttestationError(
              'REMOTE_HUMAN_ATTESTATION_EXPIRED',
              'The remote human attestation challenge no longer has a valid binding lifetime.',
            );
            rejectPending(challengeId, error);
            throw error;
          }
          let binding: HumanWorkflowEffectDecisionBinding;
          try {
            binding = authority.issueHumanDecisionBinding({
              principalId: options.humanPrincipalId,
              capability: challenge.request.requiredCapability,
              runId: challenge.request.runId,
              approvalId: challenge.request.approvalId,
              correlationId: challenge.request.correlationId,
              approvalExpiresAt: challenge.request.approvalExpiresAt,
              decision: challenge.request.decision,
              reasonHash: challenge.request.reasonHash,
              expiresAt: new Date(expiresAtMs).toISOString(),
            });
          } catch {
            const error = new RemoteHumanAttestationError(
              'REMOTE_HUMAN_ATTESTATION_INVALID',
              'The independent human attestation could not be bound to this decision.',
            );
            rejectPending(challengeId, error);
            throw error;
          }
          finish(challengeId);
          challenge.resolve(binding);
          return Object.freeze({
            challengeId,
            runId: challenge.details.runId,
            approvalId: challenge.details.approvalId,
            decision: challenge.details.decision,
            attestedAt: new Date(at).toISOString(),
          });
        },
        rollback: () => {
          if (settled) return;
          settled = true;
          challenge.reserved = false;
          if (challenge.deferredError !== undefined) {
            const error = challenge.deferredError;
            rejectPending(challengeId, error);
          }
        },
      }),
    });
  };

  return Object.freeze({
    humanPrincipalId: options.humanPrincipalId,
    workspaceId: options.workspaceId,
    authority,
    attestation: createOpenSlackWorkflowApprovalAttestationPort(attest),
    attest,
    list,
    get,
    checkDecision,
    reserveDecision,
    decide,
    async close(): Promise<void> {
      for (const challengeId of [...pending.keys()]) {
        rejectPending(
          challengeId,
          new RemoteHumanAttestationError(
            'REMOTE_HUMAN_ATTESTATION_ABORTED',
            'The remote MCP service closed while awaiting human attestation.',
          ),
        );
      }
    },
  });
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) return;
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

function tlsSocketPeerKey(request: IncomingMessage): string | undefined {
  const socket = request.socket as Partial<TLSSocket> | undefined;
  try {
    const certificate = socket?.getPeerCertificate?.(true);
    const fingerprint = certificate?.fingerprint256 ?? certificate?.fingerprint;
    if (typeof fingerprint === 'string' && fingerprint.length > 0) return `cert:${fingerprint}`;
  } catch {
    // Fall back to the transport peer address below.
  }
  return typeof request.socket.remoteAddress === 'string'
    ? `addr:${request.socket.remoteAddress}`
    : undefined;
}

function createHumanPeerLimiter(): (key: string) => boolean {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const capacity = 600;
  const refillPerSecond = 50;
  return (key: string): boolean => {
    const at = Date.now();
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      if (buckets.size >= 4_096) {
        const oldest = buckets.keys().next().value as string | undefined;
        if (oldest !== undefined) buckets.delete(oldest);
      }
      bucket = { tokens: capacity, at };
      buckets.set(key, bucket);
    } else {
      buckets.delete(key);
      buckets.set(key, bucket);
      const elapsed = Math.max(0, at - bucket.at) / 1000;
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerSecond);
      bucket.at = Math.max(bucket.at, at);
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };
}

function tlsAuthorized(request: IncomingMessage): boolean {
  const socket = request.socket as Partial<TLSSocket> | undefined;
  return (
    socket?.encrypted === true &&
    socket.authorized === true &&
    (socket.authorizationError === null || socket.authorizationError === undefined)
  );
}

async function readConfirmation(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_REQUEST_BYTES) throw new Error('TOO_LARGE');
    chunks.push(bytes);
  }
  if (size === 0) throw new Error('INVALID');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('INVALID');
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 1 ||
    typeof (parsed as { confirmation?: unknown }).confirmation !== 'string'
  ) {
    throw new Error('INVALID');
  }
  return (parsed as { confirmation: string }).confirmation;
}

export interface RemoteHumanAttestationRouteOptions {
  readonly broker: RemoteHumanAttestationBroker;
  readonly authorizeHuman: (
    request: IncomingMessage,
  ) => Promise<
    | { readonly subject: string; readonly workspaceId: string; readonly tenantId?: string }
    | undefined
  >;
  readonly audit?: (event: OpenSlackMcpHttpAuditEvent) => void | Promise<void>;
}

/**
 * Independent human HTTPS surface. It never accepts the agent certificate:
 * the caller supplies a separate mTLS authorizer bound to the human identity.
 */
export function createRemoteHumanAttestationRoute(
  options: RemoteHumanAttestationRouteOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const humanPeerLimiter = createHumanPeerLimiter();
  let sampleBudget = 64;
  let sampleBudgetAt = Date.now();
  return async (request, response) => {
    let pathname = '/';
    let segments: string[] | undefined;
    try {
      pathname = new URL(request.url ?? '/', 'https://localhost').pathname;
      segments = pathname
        .split('/')
        .filter(Boolean)
        .map((segment) => decodeURIComponent(segment));
    } catch {
      segments = undefined;
    }
    const challengeId =
      segments !== undefined &&
      segments[0] === 'human-attestations' &&
      segments.length === 2 &&
      segments[1] !== undefined &&
      CHALLENGE_ID.test(segments[1])
        ? segments[1]
        : undefined;
    // Independent per-peer admission runs before certificate work and never
    // consumes the /mcp principal quota.
    const peer =
      tlsSocketPeerKey(request) ??
      (typeof request.socket.remoteAddress === 'string' ? request.socket.remoteAddress : 'unknown');
    if (!humanPeerLimiter(peer)) {
      const now = Date.now();
      sampleBudget = Math.min(64, sampleBudget + (Math.max(0, now - sampleBudgetAt) / 1000) * 10);
      sampleBudgetAt = Math.max(sampleBudgetAt, now);
      if (options.audit !== undefined && sampleBudget >= 1) {
        sampleBudget -= 1;
        const method = request.method ?? '';
        void Promise.resolve(
          options.audit({
            at: new Date(now).toISOString(),
            method: /^[A-Z]{1,16}$/u.test(method) ? method : 'OTHER',
            path: pathname.startsWith('/') ? pathname.slice(0, 2048) : '/',
            outcome: 'rate_limited',
            ...(challengeId === undefined ? {} : { challengeId }),
          }),
        ).catch(() => undefined);
      }
      response.setHeader('Retry-After', '1');
      sendJson(response, 429, { error: 'MCP_HTTP_RATE_LIMITED' });
      return;
    }
    let principal:
      | { readonly subject: string; readonly workspaceId: string; readonly tenantId?: string }
      | undefined;
    try {
      principal =
        tlsAuthorized(request) === true ? await options.authorizeHuman(request) : undefined;
    } catch {
      principal = undefined;
    }
    const writeAudit = async (outcome: OpenSlackMcpHttpAuditEvent['outcome']): Promise<boolean> => {
      if (options.audit === undefined) return true;
      const method = request.method ?? '';
      const safeMethod = /^[A-Z]{1,16}$/u.test(method) ? method : 'OTHER';
      try {
        await options.audit({
          at: new Date().toISOString(),
          ...(principal?.tenantId === undefined
            ? {}
            : {
                principal: {
                  subject: principal.subject,
                  workspaceId: principal.workspaceId,
                  tenantId: principal.tenantId,
                },
              }),
          method: safeMethod,
          path: pathname.startsWith('/') ? pathname.slice(0, 2048) : '/',
          outcome,
          ...(challengeId === undefined ? {} : { challengeId }),
        });
        return true;
      } catch {
        return false;
      }
    };
    const sampleAudit = (outcome: OpenSlackMcpHttpAuditEvent['outcome']): void => {
      if (options.audit === undefined) return;
      const now = Date.now();
      sampleBudget = Math.min(64, sampleBudget + (Math.max(0, now - sampleBudgetAt) / 1000) * 10);
      sampleBudgetAt = Math.max(sampleBudgetAt, now);
      if (sampleBudget < 1) return;
      sampleBudget -= 1;
      // Rejection diagnostics are sampled, best-effort, and never serialize a
      // caller-controlled fsync storm ahead of critical decision audits.
      void Promise.resolve(writeAudit(outcome)).catch(() => undefined);
    };
    const respond = async (
      status: number,
      body: Record<string, unknown>,
      outcome: OpenSlackMcpHttpAuditEvent['outcome'],
    ): Promise<void> => {
      if (!(await writeAudit(outcome))) {
        sendJson(response, 503, { error: 'MCP_HTTP_HUMAN_ATTESTATION_UNAVAILABLE' });
        return;
      }
      sendJson(response, status, body);
    };
    if (
      principal === undefined ||
      principal.subject !== options.broker.humanPrincipalId ||
      principal.workspaceId !== options.broker.workspaceId
    ) {
      response.setHeader('WWW-Authenticate', 'Mutual');
      sampleAudit('unauthenticated');
      sendJson(response, 401, { error: 'MCP_HTTP_HUMAN_UNAUTHENTICATED' });
      return;
    }
    if (segments === undefined) {
      await respond(400, { error: 'MCP_HTTP_HUMAN_REQUEST_INVALID' }, 'body_invalid');
      return;
    }
    if (segments[0] !== 'human-attestations' || segments.length > 2) {
      sampleAudit('not_found');
      sendJson(response, 404, { error: 'MCP_HTTP_HUMAN_NOT_FOUND' });
      return;
    }
    if (segments.length === 1) {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET');
        await respond(405, { error: 'MCP_HTTP_HUMAN_METHOD_NOT_ALLOWED' }, 'method_not_allowed');
        return;
      }
      await respond(200, { challenges: options.broker.list() }, 'completed');
      return;
    }
    const pathChallengeId = segments[1]!;
    if (!CHALLENGE_ID.test(pathChallengeId)) {
      await respond(400, { error: 'MCP_HTTP_HUMAN_REQUEST_INVALID' }, 'body_invalid');
      return;
    }
    if (request.method === 'GET') {
      const challenge = options.broker.get(pathChallengeId);
      if (!challenge) {
        await respond(404, { error: 'MCP_HTTP_HUMAN_ATTESTATION_NOT_FOUND' }, 'not_found');
        return;
      }
      await respond(200, { challenge }, 'completed');
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'GET, POST');
      await respond(405, { error: 'MCP_HTTP_HUMAN_METHOD_NOT_ALLOWED' }, 'method_not_allowed');
      return;
    }
    let confirmation: string;
    try {
      confirmation = await readConfirmation(request);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === 'TOO_LARGE';
      await respond(
        tooLarge ? 413 : 400,
        {
          error: tooLarge ? 'MCP_HTTP_HUMAN_REQUEST_TOO_LARGE' : 'MCP_HTTP_HUMAN_REQUEST_INVALID',
        },
        tooLarge ? 'request_too_large' : 'body_invalid',
      );
      return;
    }
    const statusFor = (code: RemoteHumanAttestationErrorCode): number =>
      code === 'REMOTE_HUMAN_ATTESTATION_NOT_FOUND'
        ? 404
        : code === 'REMOTE_HUMAN_ATTESTATION_EXPIRED'
          ? 410
          : 409;
    const outcomeFor = (status: number): OpenSlackMcpHttpAuditEvent['outcome'] =>
      status === 404 ? 'not_found' : status === 410 ? 'expired' : 'conflict';
    const reserved = options.broker.reserveDecision(pathChallengeId, confirmation);
    if (!reserved.ok) {
      const status = statusFor(reserved.code);
      await respond(status, { error: `MCP_HTTP_${reserved.code}` }, outcomeFor(status));
      return;
    }
    if (!(await writeAudit('decision_pending'))) {
      reserved.reservation.rollback();
      sendJson(response, 503, { error: 'MCP_HTTP_HUMAN_ATTESTATION_UNAVAILABLE' });
      return;
    }
    try {
      const decided = reserved.reservation.commit();
      // The commit is already durable. A post-commit audit failure must not turn a
      // committed human decision into a retryable error response.
      await writeAudit('completed');
      sendJson(response, 200, { status: 'attested', ...decided });
    } catch (error) {
      if (error instanceof RemoteHumanAttestationError) {
        const status = statusFor(error.code);
        await writeAudit(outcomeFor(status));
        sendJson(response, status, { error: `MCP_HTTP_${error.code}` });
        return;
      }
      await writeAudit('unavailable');
      sendJson(response, 503, { error: 'MCP_HTTP_HUMAN_ATTESTATION_UNAVAILABLE' });
    }
  };
}
