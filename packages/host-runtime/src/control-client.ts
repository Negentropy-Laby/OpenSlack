import { normalizeHostModuleDescriptor, type HostModuleDescriptor } from './module-catalog.js';
import type { HostModuleTransitionRequest } from './transition-contract.js';
import { validMultilineText, validSingleLineText } from './validation.js';

const SAFE_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const BUILD_SHA = /^[0-9a-f]{64}$/;
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/u;

export interface HostModuleControlClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly buildSha: string;
  readonly workspaceId: string;
  readonly callerId: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface HostModuleControlRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type HostModuleControlCatalogEntry = HostModuleDescriptor;

export interface HostModuleControlTransitionRecord {
  readonly transitionId: string;
  readonly moduleId: string;
  readonly version: string;
  readonly action: 'activate' | 'replace' | 'deactivate';
  readonly status: 'pending_approval' | 'approved' | 'rejected' | 'claimed' | 'applied' | 'failed';
  readonly outcome?: 'applied' | 'failed';
  readonly workflowRunId?: string;
  readonly workflowStepId?: string;
  readonly reason?: string;
  readonly hostId: string;
  readonly approvalRef?: string;
  readonly fencingToken?: number;
  readonly generation?: number;
  readonly observedState?: string;
  readonly errorCode?: string;
  readonly leaseExpiresAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HostModuleControlDesiredRecord {
  readonly hostId: string;
  readonly moduleId: string;
  readonly version: string;
  readonly state: 'active' | 'inactive';
  readonly generation?: number;
  readonly transitionId: string;
  readonly updatedAt: string;
}

export interface HostModuleControlResultInput {
  readonly hostId: string;
  readonly fencingToken: number;
  readonly outcome: 'applied' | 'failed';
  readonly generation: number;
  readonly observedState?: string;
  readonly errorCode?: string;
}

export class HostModuleControlClientError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message?: string, status?: number) {
    super(message ?? code);
    this.name = 'HostModuleControlClientError';
    this.code = code;
    this.status = status;
  }
}

function isLoopbackOrPrivateHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') return true;
  const parts = hostname.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/u.test(part) || Number(part) > 255)) {
    return false;
  }
  const [first, second] = parts.map(Number);
  return (
    first === 127 ||
    first === 10 ||
    (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function normalizeBaseUrl(value: string): string {
  if (/[?#]$/u.test(value.trim())) {
    throw new HostModuleControlClientError('HOST_MODULE_CONTROL_URL_INVALID');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HostModuleControlClientError('HOST_MODULE_CONTROL_URL_INVALID');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    /[?#]$/u.test(url.href) ||
    url.search !== '' ||
    url.hash !== '' ||
    !isLoopbackOrPrivateHost(url.hostname)
  ) {
    throw new HostModuleControlClientError('HOST_MODULE_CONTROL_URL_INVALID');
  }
  return url.toString().replace(/\/$/u, '');
}

function responseError(message: string, status?: number): HostModuleControlClientError {
  return new HostModuleControlClientError('HOST_MODULE_CONTROL_RESPONSE_INVALID', message, status);
}

function decodeCatalogEntry(value: unknown, status?: number): HostModuleDescriptor {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw responseError('catalog entry is invalid', status);
  }
  const raw = value as Record<string, unknown>;
  try {
    return normalizeHostModuleDescriptor({
      id: raw.moduleId,
      version: raw.version,
      description: raw.description,
      digest: raw.digest,
      replaceable: raw.replaceable,
      requiresApproval: raw.requiresApproval,
      requiredCapabilities: raw.requiredCapabilities,
      effects: raw.effects,
      risk: raw.risk,
    });
  } catch {
    throw responseError('catalog entry is invalid', status);
  }
}

function decodeItems(payload: unknown, status?: number): readonly unknown[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw responseError('collection response is invalid', status);
  }
  const items = (payload as { items?: unknown }).items;
  if (!Array.isArray(items)) throw responseError('collection response is invalid', status);
  return items;
}

function decodeRecords(payload: unknown, status?: number): readonly unknown[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw responseError('collection response is invalid', status);
  }
  const records = (payload as { records?: unknown }).records;
  if (!Array.isArray(records)) throw responseError('collection response is invalid', status);
  return records;
}

const TRANSITION_ACTIONS = new Set(['activate', 'replace', 'deactivate']);
const TRANSITION_STATUSES = new Set([
  'pending_approval',
  'approved',
  'rejected',
  'claimed',
  'applied',
  'failed',
]);
const RESULT_OUTCOMES = new Set(['applied', 'failed']);
const TRANSITION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const MODULE_ID = /^[a-z][a-zA-Z0-9]*(?:[.:-][a-zA-Z0-9]+)*$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{1,95}$/u;

function recordValue(value: unknown, status?: number): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw responseError('record is invalid', status);
  }
  return value as Record<string, unknown>;
}

function transitionIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== 'pending' &&
    value.length <= 160 &&
    TRANSITION_ID.test(value)
  );
}

function optionalText(
  raw: Record<string, unknown>,
  field: string,
  maximum: number,
  multiline: boolean,
  status?: number,
): void {
  if (raw[field] === undefined) return;
  const valid = multiline
    ? validMultilineText(raw[field], maximum)
    : validSingleLineText(raw[field], maximum);
  if (!valid) throw responseError(`${field} is invalid`, status);
}

function optionalInteger(
  raw: Record<string, unknown>,
  field: string,
  minimum: number,
  status?: number,
): void {
  if (raw[field] === undefined) return;
  if (
    typeof raw[field] !== 'number' ||
    !Number.isSafeInteger(raw[field]) ||
    (raw[field] as number) < minimum
  ) {
    throw responseError(`${field} is invalid`, status);
  }
}

function decodeTransitionRecord(
  value: unknown,
  status?: number,
): HostModuleControlTransitionRecord {
  const raw = recordValue(value, status);
  if (
    !transitionIdentifier(raw.transitionId) ||
    typeof raw.moduleId !== 'string' ||
    !MODULE_ID.test(raw.moduleId) ||
    raw.moduleId.length > 96 ||
    typeof raw.version !== 'string' ||
    !VERSION.test(raw.version) ||
    raw.version.length > 80 ||
    typeof raw.action !== 'string' ||
    !TRANSITION_ACTIONS.has(raw.action) ||
    typeof raw.status !== 'string' ||
    !TRANSITION_STATUSES.has(raw.status) ||
    !validSingleLineText(raw.hostId, 160) ||
    raw.hostId.length === 0 ||
    !validSingleLineText(raw.createdAt, 64) ||
    !validSingleLineText(raw.updatedAt, 64)
  ) {
    throw responseError('transition record is invalid', status);
  }
  if (
    raw.outcome !== undefined &&
    (typeof raw.outcome !== 'string' || !RESULT_OUTCOMES.has(raw.outcome))
  ) {
    throw responseError('transition outcome is invalid', status);
  }
  optionalText(raw, 'workflowRunId', 160, false, status);
  optionalText(raw, 'workflowStepId', 160, false, status);
  optionalText(raw, 'reason', 500, true, status);
  optionalText(raw, 'approvalRef', 160, false, status);
  optionalText(raw, 'observedState', 80, false, status);
  optionalText(raw, 'errorCode', 96, false, status);
  optionalText(raw, 'leaseExpiresAt', 64, false, status);
  optionalInteger(raw, 'fencingToken', 0, status);
  optionalInteger(raw, 'generation', 0, status);
  if (
    raw.errorCode !== undefined &&
    typeof raw.errorCode === 'string' &&
    raw.errorCode.length > 0 &&
    !SAFE_CODE.test(raw.errorCode)
  ) {
    throw responseError('transition errorCode is invalid', status);
  }
  return Object.freeze(raw as unknown as HostModuleControlTransitionRecord);
}

function decodeDesiredRecord(value: unknown, status?: number): HostModuleControlDesiredRecord {
  const raw = recordValue(value, status);
  if (
    !validSingleLineText(raw.hostId, 160) ||
    raw.hostId.length === 0 ||
    typeof raw.moduleId !== 'string' ||
    !MODULE_ID.test(raw.moduleId) ||
    raw.moduleId.length > 96 ||
    typeof raw.version !== 'string' ||
    !VERSION.test(raw.version) ||
    raw.version.length > 80 ||
    (raw.state !== 'active' && raw.state !== 'inactive') ||
    !transitionIdentifier(raw.transitionId) ||
    !validSingleLineText(raw.updatedAt, 64)
  ) {
    throw responseError('desired record is invalid', status);
  }
  if (raw.generation !== undefined) optionalInteger(raw, 'generation', 0, status);
  return Object.freeze(raw as unknown as HostModuleControlDesiredRecord);
}

export class HostModuleControlClient {
  readonly #baseUrl: string;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: HostModuleControlClientOptions) {
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    const workspaceId = options.workspaceId.trim();
    const callerId = options.callerId.trim();
    const timeoutMs = options.timeoutMs ?? 35_000;
    if (
      !SAFE_TOKEN.test(options.token) ||
      !BUILD_SHA.test(options.buildSha) ||
      !IDENTITY.test(workspaceId) ||
      !IDENTITY.test(callerId) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 2_147_483_647
    ) {
      throw new HostModuleControlClientError('HOST_MODULE_CONTROL_CONFIG_INVALID');
    }
    this.#timeoutMs = timeoutMs;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#headers = Object.freeze({
      Authorization: `Bearer ${options.token}`,
      'Content-Type': 'application/json',
      'X-OpenSlack-Service-Build': options.buildSha,
      'X-OpenSlack-Workspace': workspaceId,
      'X-OpenSlack-Caller': callerId,
    });
  }

  async #request<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: HostModuleControlRequestOptions,
  ): Promise<T> {
    const timeoutMs = options?.timeoutMs ?? this.#timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new HostModuleControlClientError('HOST_MODULE_CONTROL_CONFIG_INVALID');
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const externalSignal = options?.signal;
    const abortFromExternal = () => controller.abort();
    if (externalSignal?.aborted) {
      controller.abort();
    } else {
      externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
    }
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: this.#headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
        redirect: 'error',
      });
      text = await response.text();
    } catch (error) {
      throw new HostModuleControlClientError(
        externalSignal?.aborted
          ? 'HOST_MODULE_CONTROL_ABORTED'
          : timedOut || (error instanceof Error && error.name === 'AbortError')
            ? 'HOST_MODULE_CONTROL_TIMEOUT'
            : 'HOST_MODULE_CONTROL_UNAVAILABLE',
      );
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', abortFromExternal);
    }
    let payload: unknown;
    try {
      payload = text.length === 0 ? {} : JSON.parse(text);
    } catch {
      throw new HostModuleControlClientError(
        'HOST_MODULE_CONTROL_RESPONSE_INVALID',
        undefined,
        response.status,
      );
    }
    if (!response.ok) {
      const envelope =
        typeof payload === 'object' && payload !== null && !Array.isArray(payload)
          ? (payload as { error?: unknown }).error
          : undefined;
      const error =
        typeof envelope === 'object' && envelope !== null && !Array.isArray(envelope)
          ? (envelope as { code?: unknown; message?: unknown })
          : undefined;
      throw new HostModuleControlClientError(
        typeof error?.code === 'string' ? error.code : 'HOST_MODULE_CONTROL_REJECTED',
        typeof error?.message === 'string' ? error.message : undefined,
        response.status,
      );
    }
    return payload as T;
  }

  async listCatalog(
    options?: HostModuleControlRequestOptions,
  ): Promise<readonly HostModuleControlCatalogEntry[]> {
    const result = await this.#request<unknown>('GET', '/v1/catalog', undefined, options);
    return Object.freeze(decodeItems(result).map((entry) => decodeCatalogEntry(entry)));
  }

  async putCatalog(
    entry: HostModuleControlCatalogEntry,
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleControlCatalogEntry> {
    const descriptor = normalizeHostModuleDescriptor(entry);
    const result = await this.#request<unknown>(
      'POST',
      '/v1/catalog',
      {
        moduleId: descriptor.id,
        version: descriptor.version,
        description: descriptor.description,
        digest: descriptor.digest,
        replaceable: descriptor.replaceable,
        requiresApproval: descriptor.requiresApproval,
        requiredCapabilities: descriptor.requiredCapabilities,
        effects: descriptor.effects,
        risk: descriptor.risk,
      },
      options,
    );
    return decodeCatalogEntry(result);
  }

  async createTransition(
    request: HostModuleTransitionRequest & { readonly hostId?: string },
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleControlTransitionRecord> {
    return decodeTransitionRecord(
      await this.#request(
        'POST',
        '/v1/transitions',
        {
          transitionId: request.transitionId,
          moduleId: request.moduleId,
          version: request.version,
          action: request.action,
          ...(request.workflowRunId === undefined ? {} : { workflowRunId: request.workflowRunId }),
          ...(request.workflowStepId === undefined
            ? {}
            : { workflowStepId: request.workflowStepId }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          ...(request.hostId === undefined ? {} : { hostId: request.hostId }),
        },
        options,
      ),
    );
  }

  async getTransition(
    transitionId: string,
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleControlTransitionRecord> {
    return decodeTransitionRecord(
      await this.#request(
        'GET',
        `/v1/transitions/${encodeURIComponent(transitionId)}`,
        undefined,
        options,
      ),
    );
  }

  async pendingTransitions(
    hostId: string,
    options?: HostModuleControlRequestOptions,
  ): Promise<readonly HostModuleControlTransitionRecord[]> {
    const result = await this.#request<unknown>(
      'GET',
      `/v1/transitions/pending?hostId=${encodeURIComponent(hostId)}`,
      undefined,
      options,
    );
    return Object.freeze(decodeItems(result).map((entry) => decodeTransitionRecord(entry)));
  }

  async approveTransition(
    transitionId: string,
    approved: boolean,
    approvalRef: string,
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleControlTransitionRecord> {
    return decodeTransitionRecord(
      await this.#request(
        'POST',
        `/v1/transitions/${encodeURIComponent(transitionId)}/approval`,
        {
          approved,
          approvalRef,
        },
        options,
      ),
    );
  }

  async claimTransition(
    transitionId: string,
    hostId: string,
    leaseSeconds = 60,
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleControlTransitionRecord> {
    return decodeTransitionRecord(
      await this.#request(
        'POST',
        `/v1/transitions/${encodeURIComponent(transitionId)}/claim`,
        {
          hostId,
          leaseSeconds,
        },
        options,
      ),
    );
  }

  async completeTransition(
    transitionId: string,
    result: HostModuleControlResultInput,
    options?: HostModuleControlRequestOptions,
  ): Promise<HostModuleControlTransitionRecord> {
    return decodeTransitionRecord(
      await this.#request(
        'POST',
        `/v1/transitions/${encodeURIComponent(transitionId)}/result`,
        result,
        options,
      ),
    );
  }

  async desiredState(
    options?: HostModuleControlRequestOptions,
  ): Promise<readonly HostModuleControlDesiredRecord[]> {
    const result = await this.#request<unknown>('GET', '/v1/desired-state', undefined, options);
    return Object.freeze(decodeRecords(result).map((entry) => decodeDesiredRecord(entry)));
  }
}
