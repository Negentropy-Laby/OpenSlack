import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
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
}

export interface RemoteHumanAttestationBroker {
  readonly humanPrincipalId: string;
  readonly workspaceId: string;
  readonly authority: ReturnType<typeof createWorkflowEffectDecisionAuthority>;
  readonly attestation: OpenSlackWorkflowApprovalAttestationPort;
  attest(request: WorkflowApprovalAttestationRequest): Promise<HumanWorkflowEffectDecisionBinding>;
  list(): readonly RemoteHumanAttestationChallenge[];
  get(challengeId: string): RemoteHumanAttestationChallenge | undefined;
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
      const timer = setTimeout(() => {
        rejectPending(
          challengeId,
          new RemoteHumanAttestationError(
            'REMOTE_HUMAN_ATTESTATION_EXPIRED',
            'The remote human attestation challenge expired.',
          ),
        );
      }, Math.max(0, expiresAtMs - at));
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

  return Object.freeze({
    humanPrincipalId: options.humanPrincipalId,
    workspaceId: options.workspaceId,
    authority,
    attestation: createOpenSlackWorkflowApprovalAttestationPort(attest),
    attest,
    list,
    get,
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
  ) => Promise<{ readonly subject: string; readonly workspaceId: string } | undefined>;
}

/**
 * Independent human HTTPS surface. It never accepts the agent certificate:
 * the caller supplies a separate mTLS authorizer bound to the human identity.
 */
export function createRemoteHumanAttestationRoute(
  options: RemoteHumanAttestationRouteOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  return async (request, response) => {
    let principal: { readonly subject: string; readonly workspaceId: string } | undefined;
    try {
      principal =
        tlsAuthorized(request) === true ? await options.authorizeHuman(request) : undefined;
    } catch {
      principal = undefined;
    }
    if (
      principal === undefined ||
      principal.subject !== options.broker.humanPrincipalId ||
      principal.workspaceId !== options.broker.workspaceId
    ) {
      response.setHeader('WWW-Authenticate', 'Mutual');
      sendJson(response, 401, { error: 'MCP_HTTP_HUMAN_UNAUTHENTICATED' });
      return;
    }
    let segments: string[];
    try {
      const pathname = new URL(request.url ?? '/', 'https://localhost').pathname;
      segments = pathname.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
    } catch {
      sendJson(response, 400, { error: 'MCP_HTTP_HUMAN_REQUEST_INVALID' });
      return;
    }
    if (segments[0] !== 'human-attestations' || segments.length > 2) {
      sendJson(response, 404, { error: 'MCP_HTTP_HUMAN_NOT_FOUND' });
      return;
    }
    if (segments.length === 1) {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET');
        sendJson(response, 405, { error: 'MCP_HTTP_HUMAN_METHOD_NOT_ALLOWED' });
        return;
      }
      sendJson(response, 200, { challenges: options.broker.list() });
      return;
    }
    const challengeId = segments[1]!;
    if (!CHALLENGE_ID.test(challengeId)) {
      sendJson(response, 400, { error: 'MCP_HTTP_HUMAN_REQUEST_INVALID' });
      return;
    }
    if (request.method === 'GET') {
      const challenge = options.broker.get(challengeId);
      if (!challenge) {
        sendJson(response, 404, { error: 'MCP_HTTP_HUMAN_ATTESTATION_NOT_FOUND' });
        return;
      }
      sendJson(response, 200, { challenge });
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'GET, POST');
      sendJson(response, 405, { error: 'MCP_HTTP_HUMAN_METHOD_NOT_ALLOWED' });
      return;
    }
    let confirmation: string;
    try {
      confirmation = await readConfirmation(request);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === 'TOO_LARGE';
      sendJson(response, tooLarge ? 413 : 400, {
        error: tooLarge ? 'MCP_HTTP_HUMAN_REQUEST_TOO_LARGE' : 'MCP_HTTP_HUMAN_REQUEST_INVALID',
      });
      return;
    }
    try {
      const decided = options.broker.decide(challengeId, confirmation);
      sendJson(response, 200, { status: 'attested', ...decided });
    } catch (error) {
      if (error instanceof RemoteHumanAttestationError) {
        const status =
          error.code === 'REMOTE_HUMAN_ATTESTATION_NOT_FOUND'
            ? 404
            : error.code === 'REMOTE_HUMAN_ATTESTATION_EXPIRED'
              ? 410
              : 409;
        sendJson(response, status, { error: `MCP_HTTP_${error.code}` });
        return;
      }
      sendJson(response, 503, { error: 'MCP_HTTP_HUMAN_ATTESTATION_UNAVAILABLE' });
    }
  };
}
