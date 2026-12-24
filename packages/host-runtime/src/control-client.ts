import { normalizeHostModuleDescriptor, type HostModuleDescriptor } from './module-catalog.js';
import type { HostModuleTransitionRequest } from './transition-contract.js';

const SAFE_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const BUILD_SHA = /^[0-9a-f]{64}$/;

export interface HostModuleControlClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly buildSha: string;
  readonly workspaceId: string;
  readonly callerId: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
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

export class HostModuleControlClient {
  readonly #baseUrl: string;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: HostModuleControlClientOptions) {
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    if (
      !SAFE_TOKEN.test(options.token) ||
      !BUILD_SHA.test(options.buildSha) ||
      options.workspaceId.length === 0 ||
      options.workspaceId.length > 160 ||
      options.callerId.length === 0 ||
      options.callerId.length > 160
    ) {
      throw new HostModuleControlClientError('HOST_MODULE_CONTROL_CONFIG_INVALID');
    }
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#headers = Object.freeze({
      Authorization: `Bearer ${options.token}`,
      'Content-Type': 'application/json',
      'X-OpenSlack-Service-Build': options.buildSha,
      'X-OpenSlack-Workspace': options.workspaceId,
      'X-OpenSlack-Caller': options.callerId,
    });
  }

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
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
        error instanceof Error && error.name === 'AbortError'
          ? 'HOST_MODULE_CONTROL_TIMEOUT'
          : 'HOST_MODULE_CONTROL_UNAVAILABLE',
      );
    } finally {
      clearTimeout(timer);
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
      const error = (payload as { error?: { code?: unknown; message?: unknown } }).error;
      throw new HostModuleControlClientError(
        typeof error?.code === 'string' ? error.code : 'HOST_MODULE_CONTROL_REJECTED',
        typeof error?.message === 'string' ? error.message : undefined,
        response.status,
      );
    }
    return payload as T;
  }

  async listCatalog(): Promise<readonly HostModuleControlCatalogEntry[]> {
    const result = await this.#request<unknown>('GET', '/v1/catalog');
    return Object.freeze(decodeItems(result).map((entry) => decodeCatalogEntry(entry)));
  }

  async putCatalog(entry: HostModuleControlCatalogEntry): Promise<HostModuleControlCatalogEntry> {
    const descriptor = normalizeHostModuleDescriptor(entry);
    const result = await this.#request<unknown>('POST', '/v1/catalog', {
      moduleId: descriptor.id,
      version: descriptor.version,
      description: descriptor.description,
      digest: descriptor.digest,
      replaceable: descriptor.replaceable,
      requiresApproval: descriptor.requiresApproval,
      requiredCapabilities: descriptor.requiredCapabilities,
      effects: descriptor.effects,
      risk: descriptor.risk,
    });
    return decodeCatalogEntry(result);
  }

  async createTransition(
    request: HostModuleTransitionRequest & { readonly hostId?: string },
  ): Promise<HostModuleControlTransitionRecord> {
    return this.#request('POST', '/v1/transitions', {
      transitionId: request.transitionId,
      moduleId: request.moduleId,
      version: request.version,
      action: request.action,
      ...(request.workflowRunId === undefined ? {} : { workflowRunId: request.workflowRunId }),
      ...(request.workflowStepId === undefined ? {} : { workflowStepId: request.workflowStepId }),
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.hostId === undefined ? {} : { hostId: request.hostId }),
    });
  }

  async getTransition(transitionId: string): Promise<HostModuleControlTransitionRecord> {
    return this.#request('GET', `/v1/transitions/${encodeURIComponent(transitionId)}`);
  }

  async pendingTransitions(hostId: string): Promise<readonly HostModuleControlTransitionRecord[]> {
    const result = await this.#request<unknown>(
      'GET',
      `/v1/transitions/pending?hostId=${encodeURIComponent(hostId)}`,
    );
    return Object.freeze(decodeItems(result) as HostModuleControlTransitionRecord[]);
  }

  async approveTransition(
    transitionId: string,
    approved: boolean,
    approvalRef: string,
  ): Promise<HostModuleControlTransitionRecord> {
    return this.#request('POST', `/v1/transitions/${encodeURIComponent(transitionId)}/approval`, {
      approved,
      approvalRef,
    });
  }

  async claimTransition(
    transitionId: string,
    hostId: string,
    leaseSeconds = 60,
  ): Promise<HostModuleControlTransitionRecord> {
    return this.#request('POST', `/v1/transitions/${encodeURIComponent(transitionId)}/claim`, {
      hostId,
      leaseSeconds,
    });
  }

  async completeTransition(
    transitionId: string,
    result: HostModuleControlResultInput,
  ): Promise<HostModuleControlTransitionRecord> {
    return this.#request(
      'POST',
      `/v1/transitions/${encodeURIComponent(transitionId)}/result`,
      result,
    );
  }

  async desiredState(): Promise<readonly HostModuleControlDesiredRecord[]> {
    const result = await this.#request<unknown>('GET', '/v1/desired-state');
    return Object.freeze(decodeRecords(result) as HostModuleControlDesiredRecord[]);
  }
}
