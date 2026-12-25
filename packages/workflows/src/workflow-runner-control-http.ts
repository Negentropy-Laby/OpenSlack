import { isAbsolute, resolve } from 'node:path';
import { SAFE_IDENTIFIER_REGEX } from './internal/workflow-binding-field-rules.js';
import { isWorkflowControlBearerToken } from './workflow-control-routing-identity.js';

const SAFE_ID = SAFE_IDENTIFIER_REGEX;

export interface WorkflowRunnerTransportConfigShape {
  readonly origin: string;
  readonly workspaceId: string;
  readonly bearerToken: string;
  readonly descriptorRoot: string;
}

export type WorkflowRunnerOriginPolicy = 'loopback' | 'cluster-service-v1';

const CLUSTER_SERVICE_HOST =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.svc\.cluster\.local$/u;

export function isWorkflowRunnerTransportConfigShape(
  value: unknown,
): value is WorkflowRunnerTransportConfigShape {
  if (!value || typeof value !== 'object') return false;
  const config = value as Partial<WorkflowRunnerTransportConfigShape>;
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

export function exactWorkflowRunnerLoopbackOrigin(
  value: string,
  failure: (message: string, options?: ErrorOptions) => never,
  messages: { readonly invalid: string; readonly nonLoopback: string },
  policy: WorkflowRunnerOriginPolicy = 'loopback',
): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (error) {
    return failure(messages.invalid, { cause: error });
  }
  const allowedHost =
    policy === 'cluster-service-v1'
      ? CLUSTER_SERVICE_HOST.test(parsed.hostname)
      : ['127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (
    parsed.protocol !== 'http:' ||
    !allowedHost ||
    parsed.port === '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.origin !== value
  ) {
    return failure(messages.nonLoopback);
  }
  return parsed.origin;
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
