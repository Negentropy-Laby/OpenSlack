import { isAbsolute, resolve } from 'node:path';
import { types as nodeTypes } from 'node:util';
import { SAFE_IDENTIFIER_REGEX } from './internal/workflow-binding-field-rules.js';
import { isWorkflowControlBearerToken } from './workflow-control-routing-identity.js';

const SAFE_ID = SAFE_IDENTIFIER_REGEX;

export interface WorkflowRunnerTransportConfigShape {
  readonly origin: string;
  readonly workspaceId: string;
  readonly bearerToken: string;
  readonly descriptorRoot: string;
  readonly originGuard?: WorkflowRunnerOriginGuard;
}

export type WorkflowRunnerOriginPolicy = 'loopback' | 'cluster-service-v1';

export type WorkflowRunnerOriginRole =
  | 'runner-control'
  | 'runtime-delivery'
  | 'budget-authority'
  | 'run-authority';

export interface WorkflowRunnerOriginGuard {
  readonly policy: WorkflowRunnerOriginPolicy;
  readonly pins: Readonly<Partial<Record<WorkflowRunnerOriginRole, string>>>;
}

const ORIGIN_ROLES = Object.freeze([
  'runner-control',
  'runtime-delivery',
  'budget-authority',
  'run-authority',
] as const satisfies readonly WorkflowRunnerOriginRole[]);
const CLUSTER_SERVICE_ORIGIN =
  /^http:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.svc\.cluster\.local:([1-9][0-9]{0,4})$/u;
const LOOPBACK_ORIGIN = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/u;

function canonicalLoopbackOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = LOOPBACK_ORIGIN.exec(value);
  if (!match) return undefined;
  const port = Number(match[2]);
  // :80 is serialized away by WHATWG URL and :0 is not a routable origin.
  return Number.isInteger(port) && port >= 1 && port <= 65_535 && port !== 80 ? value : undefined;
}

function canonicalPolicyOrigin(
  value: unknown,
  policy: WorkflowRunnerOriginPolicy,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (policy === 'cluster-service-v1') {
    const match = CLUSTER_SERVICE_ORIGIN.exec(value);
    if (!match || match[1] === 'kubernetes') return undefined;
    const port = Number(match[3]);
    return Number.isInteger(port) && port >= 1 && port <= 65_535 ? value : undefined;
  }
  return canonicalLoopbackOrigin(value);
}

function isWorkflowRunnerOriginPolicy(value: unknown): value is WorkflowRunnerOriginPolicy {
  return value === 'loopback' || value === 'cluster-service-v1';
}

export function parseWorkflowRunnerOriginPolicy(value: unknown): WorkflowRunnerOriginPolicy {
  if (!isWorkflowRunnerOriginPolicy(value)) {
    throw new TypeError('Workflow runner origin policy is unsupported.');
  }
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    nodeTypes.isProxy(value)
  ) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

type OwnDataProperty =
  | { readonly found: false }
  | { readonly found: true; readonly data: false }
  | { readonly found: true; readonly data: true; readonly value: unknown };

function ownDataValue(record: object, key: PropertyKey): OwnDataProperty {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) return { found: false };
  if (!Object.hasOwn(descriptor, 'value')) return { found: true, data: false };
  return { found: true, data: true, value: descriptor.value };
}
/** Runtime shape validation that never invokes accessors or throws. */
export function isWorkflowRunnerOriginGuard(value: unknown): value is WorkflowRunnerOriginGuard {
  if (!isPlainRecord(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => key !== 'policy' && key !== 'pins')) return false;
  const policyProperty = ownDataValue(value, 'policy');
  if (
    !policyProperty.found ||
    !policyProperty.data ||
    !isWorkflowRunnerOriginPolicy(policyProperty.value)
  )
    return false;
  const policy = policyProperty.value;
  const pinsProperty = ownDataValue(value, 'pins');
  if (!pinsProperty.found || !pinsProperty.data || !isPlainRecord(pinsProperty.value)) return false;
  const pins = pinsProperty.value;
  for (const key of Reflect.ownKeys(pins)) {
    if (typeof key !== 'string' || !(ORIGIN_ROLES as readonly string[]).includes(key)) return false;
    const pinProperty = ownDataValue(pins, key);
    if (!pinProperty.found || !pinProperty.data || typeof pinProperty.value !== 'string')
      return false;
    const canonical = canonicalPolicyOrigin(pinProperty.value, policy);
    if (canonical === undefined || canonical !== pinProperty.value) return false;
  }
  return true;
}

/**
 * Builds an immutable role-to-origin pin table. Pins are trusted startup
 * configuration; candidates arriving from records, jobs, or responses must be
 * resolved against a role below before receiving any bearer token.
 */
export function createWorkflowRunnerOriginGuard(
  policy: WorkflowRunnerOriginPolicy,
  pins: Partial<Record<WorkflowRunnerOriginRole, string>>,
): WorkflowRunnerOriginGuard {
  parseWorkflowRunnerOriginPolicy(policy);
  if (!isPlainRecord(pins)) throw new TypeError('Workflow runner origin pins are invalid.');
  const verified: Partial<Record<WorkflowRunnerOriginRole, string>> = {};
  for (const role of ORIGIN_ROLES) {
    const property = ownDataValue(pins, role);
    if (!property.found) continue;
    if (!property.data) throw new TypeError(`Workflow runner ${role} origin pin is invalid.`);
    const pin = property.value;
    const canonical = canonicalPolicyOrigin(pin, policy);
    if (typeof pin !== 'string' || canonical === undefined || canonical !== pin) {
      throw new TypeError(`Workflow runner ${role} origin pin is invalid.`);
    }
    verified[role] = canonical;
  }
  return Object.freeze({ policy, pins: Object.freeze(verified) });
}

export function isWorkflowRunnerTransportConfigShape(
  value: unknown,
): value is WorkflowRunnerTransportConfigShape {
  if (!value || typeof value !== 'object') return false;
  const config = value as Partial<WorkflowRunnerTransportConfigShape>;
  if ('originGuard' in config) {
    if ('originGuard' in config) {
      if (!Object.hasOwn(config, 'originGuard')) return false;
      const guard = ownDataValue(config, 'originGuard');
      if (
        !guard.found ||
        !guard.data ||
        (guard.value !== undefined && !isWorkflowRunnerOriginGuard(guard.value))
      ) {
        return false;
      }
    }
  }
  return (
    typeof config.origin === 'string' &&
    typeof config.workspaceId === 'string' &&
    SAFE_ID.test(config.workspaceId) &&
    typeof config.bearerToken === 'string' &&
    isWorkflowControlBearerToken(config.bearerToken) &&
    typeof config.descriptorRoot === 'string' &&
    isAbsolute(config.descriptorRoot) &&
    resolve(config.descriptorRoot) === config.descriptorRoot
  );
}

function rejectUncanonicalOrigin(
  value: unknown,
  failure: (message: string, options?: ErrorOptions) => never,
  messages: { readonly invalid: string; readonly nonLoopback: string },
): never {
  if (typeof value !== 'string') return failure(messages.invalid);
  try {
    // Parsing only distinguishes malformed input from a valid but unpinned
    // origin. The canonical spelling accepted by the regex remains authoritative.
    new URL(value);
  } catch (cause) {
    return failure(messages.invalid, { cause });
  }
  return failure(messages.nonLoopback);
}

export function exactWorkflowRunnerLoopbackOrigin(
  value: unknown,
  failure: (message: string, options?: ErrorOptions) => never,
  messages: { readonly invalid: string; readonly nonLoopback: string },
): string {
  const canonical = canonicalLoopbackOrigin(value);
  return canonical ?? rejectUncanonicalOrigin(value, failure, messages);
}
/**
 * Authorizes one candidate for one role. A valid cluster DNS spelling is not
 * sufficient: it must equal that role's trusted pin exactly.
 */
export function resolveWorkflowRunnerOrigin(
  value: unknown,
  guard: WorkflowRunnerOriginGuard | undefined,
  role: WorkflowRunnerOriginRole,
  failure: (message: string, options?: ErrorOptions) => never,
  messages: { readonly invalid: string; readonly nonLoopback: string },
): string {
  if (guard === undefined) {
    return exactWorkflowRunnerLoopbackOrigin(value, failure, messages);
  }
  if (!isWorkflowRunnerOriginGuard(guard)) {
    return failure(messages.invalid);
  }
  const pinProperty = ownDataValue(guard.pins, role);
  if (!pinProperty.found) return failure(messages.nonLoopback);
  if (!pinProperty.data || typeof pinProperty.value !== 'string') {
    return failure(messages.invalid);
  }
  const pin = pinProperty.value;
  if (typeof value !== 'string') return failure(messages.invalid);
  const canonical = canonicalPolicyOrigin(value, guard.policy);
  if (canonical === undefined || canonical !== value) {
    return rejectUncanonicalOrigin(value, failure, messages);
  }
  if (canonical !== pin) {
    return failure(messages.nonLoopback);
  }
  return canonical;
}

export async function cancelWorkflowRunnerResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export class WorkflowRunnerOperationCancelledError extends Error {
  readonly code = 'WORKFLOW_RUNNER_OPERATION_CANCELLED';

  constructor(cause?: unknown) {
    super('Workflow runner operation was cancelled.', { cause });
    this.name = 'WorkflowRunnerOperationCancelledError';
  }
}

export function throwIfWorkflowRunnerAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new WorkflowRunnerOperationCancelledError(signal.reason);
}

export async function readWorkflowRunnerResponseBytes(
  response: Response,
  options: {
    readonly maxBytes: number;
    /** Opt-in for explicitly negotiated JSON protocols; other callers retain application/json. */
    readonly acceptedContentTypes?: readonly string[];
    readonly signal?: AbortSignal;
    readonly validateContentLength: boolean;
    readonly minimumBytes: number;
    readonly failure: (
      message: string,
      options: ErrorOptions & { readonly kind: 'invalid' | 'transport' },
    ) => never;
    readonly messages: {
      readonly contentType: string;
      readonly contentLength: string;
      readonly missingBody: string;
      readonly readFailed: string;
      readonly exceeded: string;
      readonly empty: string;
      readonly lengthMismatch: string;
      readonly aborted: string;
    };
  },
): Promise<Buffer> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const invalid = (message: string): never => options.failure(message, { kind: 'invalid' });
  try {
    throwIfWorkflowRunnerAborted(options.signal);
    if (
      !(options.acceptedContentTypes ?? ['application/json']).includes(
        response.headers.get('content-type') ?? '',
      )
    ) {
      return invalid(options.messages.contentType);
    }
    const declaredLength = response.headers.get('content-length');
    let expectedLength: number | null = null;
    if (options.validateContentLength && declaredLength !== null) {
      const parsed = Number(declaredLength);
      if (
        !/^(0|[1-9][0-9]*)$/u.test(declaredLength) ||
        !Number.isSafeInteger(parsed) ||
        parsed < options.minimumBytes ||
        parsed > options.maxBytes
      ) {
        return invalid(options.messages.contentLength);
      }
      expectedLength = parsed;
    }
    try {
      reader = response.body?.getReader();
    } catch (cause) {
      return options.failure(options.messages.readFailed, { kind: 'transport', cause });
    }
    if (!reader) return invalid(options.messages.missingBody);

    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      throwIfWorkflowRunnerAborted(options.signal);
      let abort: (() => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        abort = () => reject(new WorkflowRunnerOperationCancelledError(options.signal?.reason));
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) abort();
      });
      let next;
      try {
        next = await Promise.race([reader.read(), aborted]);
      } catch (cause) {
        throwIfWorkflowRunnerAborted(options.signal);
        return options.failure(options.messages.readFailed, { kind: 'transport', cause });
      } finally {
        if (abort) options.signal?.removeEventListener('abort', abort);
      }
      if (next.done) break;
      size += next.value.byteLength;
      if (size > options.maxBytes) return invalid(options.messages.exceeded);
      chunks.push(next.value);
    }
    if (size < options.minimumBytes) return invalid(options.messages.empty);
    if (expectedLength !== null && expectedLength !== size) {
      return invalid(options.messages.lengthMismatch);
    }
    return Buffer.concat(
      chunks.map((chunk) => Buffer.from(chunk)),
      size,
    );
  } finally {
    // Cancelling the underlying stream must not delay a cancelled caller.
    void reader?.cancel().catch(() => undefined);
    if (!reader) void response.body?.cancel().catch(() => undefined);
  }
}
