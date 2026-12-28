import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createWorkflowRunnerOriginGuard,
  exactWorkflowRunnerLoopbackOrigin,
  readWorkflowRunnerResponseBytes,
  resolveWorkflowRunnerOrigin,
} from '../workflow-runner-control-http.js';

const headers = { 'content-type': 'application/json' };
const messages = {
  contentType: 'content type',
  contentLength: 'content length',
  missingBody: 'missing body',
  readFailed: 'read failed',
  exceeded: 'exceeded',
  empty: 'empty',
  lengthMismatch: 'length mismatch',
  aborted: 'aborted',
};

function read(response: Response, signal?: AbortSignal) {
  return readWorkflowRunnerResponseBytes(response, {
    maxBytes: 4,
    minimumBytes: 2,
    validateContentLength: true,
    signal,
    messages,
    failure(message, options): never {
      throw Object.assign(new Error(message, options), {
        code: options.kind === 'transport' ? 'TRANSPORT_FAILED' : 'RESPONSE_INVALID',
      });
    },
  });
}

describe('workflow runner bounded response reads', () => {
  it.each([
    ['content type', () => new Response('{}')],
    [
      'content length',
      () => new Response('{}', { headers: { ...headers, 'content-length': 'no' } }),
    ],
    ['missing body', () => new Response(null, { headers })],
    ['exceeded', () => new Response('12345', { headers })],
    ['empty', () => new Response('', { headers })],
    [
      'length mismatch',
      () => new Response('{}', { headers: { ...headers, 'content-length': '3' } }),
    ],
  ] as const)(
    'preserves the %s integrity failure from a throwing callback',
    async (message, response) => {
      await expect(read(response())).rejects.toMatchObject({ code: 'RESPONSE_INVALID', message });
    },
  );

  it('classifies actual stream failures as transport failures and retains the private cause', async () => {
    const cause = new Error('private transport details');
    const body = new ReadableStream<Uint8Array>({
      pull() {
        throw cause;
      },
    });
    await expect(read(new Response(body, { headers }))).rejects.toMatchObject({
      code: 'TRANSPORT_FAILED',
      message: 'read failed',
      cause,
    });
  });

  it.each(['before', 'during'] as const)(
    'cancels %s reading without waiting on stream cancellation',
    async (when) => {
      const controller = new AbortController();
      const response = new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            return new Promise(() => undefined);
          },
        }),
        { headers },
      );
      if (when === 'before') controller.abort(new Error('private cancellation details'));
      const pending = read(response, controller.signal);
      const rejected = expect(pending).rejects.toMatchObject({
        code: 'WORKFLOW_RUNNER_OPERATION_CANCELLED',
        message: 'Workflow runner operation was cancelled.',
      });
      controller.abort();
      await rejected;
    },
  );

  it('returns exact response bytes at the declared boundary', async () => {
    const response = new Response('{}', { headers: { ...headers, 'content-length': '2' } });
    expect(await read(response)).toEqual(Buffer.from('{}'));
  });
});

const clusterPins = {
  'runner-control': 'http://workflow-runner.openslack-qualification.svc.cluster.local:8081',
  'runtime-delivery': 'http://workflow-runner.openslack-qualification.svc.cluster.local:8081',
  'budget-authority':
    'http://workflow-control-budget.openslack-qualification.svc.cluster.local:8085',
  'run-authority':
    'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
} as const;

function rejectOrigin(message: string): never {
  throw new Error(message);
}

const originMessages = { invalid: 'invalid origin', nonLoopback: 'unauthorized origin' };

describe('workflow runner bounded origin policy', () => {
  it('resolves each cluster candidate only through its exact role pin', () => {
    const guard = createWorkflowRunnerOriginGuard('cluster-service-v1', clusterPins);
    for (const role of [
      'runner-control',
      'runtime-delivery',
      'budget-authority',
      'run-authority',
    ] as const) {
      expect(
        resolveWorkflowRunnerOrigin(clusterPins[role], guard, role, rejectOrigin, originMessages),
      ).toBe(clusterPins[role]);
    }
    for (const candidate of [
      'http://kubernetes.default.svc.cluster.local:443',
      'http://workflow-control-authority.default.svc.cluster.local:8082',
      'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8083',
      'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082/',
      'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082/v2',
      'http://user@workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
      'http://workflow-control-authority.openslack-qualification.svc.cluster.local.:8082',
      'http://WORKFLOW-CONTROL-AUTHORITY.openslack-qualification.svc.cluster.local:8082',
      'https://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
      'http://workflow-control-authority.openslack-qualification.svc.cluster.local:08082',
      'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082?next=x',
      'http://10.0.0.4:8082',
    ]) {
      expect(() =>
        resolveWorkflowRunnerOrigin(
          candidate,
          guard,
          'run-authority',
          rejectOrigin,
          originMessages,
        ),
      ).toThrow(/origin/u);
    }
    // A syntactically valid cluster name for another role is not authorized.
    expect(() =>
      resolveWorkflowRunnerOrigin(
        clusterPins['budget-authority'],
        guard,
        'run-authority',
        rejectOrigin,
        originMessages,
      ),
    ).toThrow(/unauthorized origin/u);
  });

  it('matches the shared Go/TypeScript canonical origin vectors', () => {
    const vectors = JSON.parse(
      readFileSync(
        new URL(
          '../../../../tests/contracts/fixtures/workflow-runner-origin-policy.v1.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as {
      loopback: { valid: string[]; invalid: string[] };
      clusterServiceV1: { valid: string[]; invalid: string[] };
    };
    for (const value of vectors.loopback.valid) {
      expect(
        resolveWorkflowRunnerOrigin(
          value,
          undefined,
          'runner-control',
          rejectOrigin,
          originMessages,
        ),
      ).toBe(value);
    }
    for (const value of vectors.loopback.invalid) {
      expect(() =>
        resolveWorkflowRunnerOrigin(
          value,
          undefined,
          'runner-control',
          rejectOrigin,
          originMessages,
        ),
      ).toThrow();
    }
    const guard = createWorkflowRunnerOriginGuard('cluster-service-v1', {
      'run-authority': clusterPins['run-authority'],
    });
    for (const value of vectors.clusterServiceV1.valid.filter(
      (entry) => entry === clusterPins['run-authority'],
    )) {
      expect(
        resolveWorkflowRunnerOrigin(value, guard, 'run-authority', rejectOrigin, originMessages),
      ).toBe(value);
    }
    for (const value of vectors.clusterServiceV1.invalid) {
      expect(() =>
        resolveWorkflowRunnerOrigin(value, guard, 'run-authority', rejectOrigin, originMessages),
      ).toThrow();
    }
  });

  it('keeps bare loopback validation closed and rejects malformed pins and policies', () => {
    const guard = createWorkflowRunnerOriginGuard('loopback', {
      'runner-control': 'http://127.0.0.1:8081',
    });
    expect(
      resolveWorkflowRunnerOrigin(
        'http://127.0.0.1:8081',
        guard,
        'runner-control',
        rejectOrigin,
        originMessages,
      ),
    ).toBe('http://127.0.0.1:8081');
    expect(() =>
      resolveWorkflowRunnerOrigin(
        clusterPins['runner-control'],
        guard,
        'runner-control',
        rejectOrigin,
        originMessages,
      ),
    ).toThrow(/unauthorized origin/u);
    expect(() =>
      exactWorkflowRunnerLoopbackOrigin(clusterPins['runner-control'], rejectOrigin, {
        invalid: 'invalid loopback',
        nonLoopback: 'invalid loopback',
      }),
    ).toThrow(/invalid loopback/u);
    expect(() =>
      createWorkflowRunnerOriginGuard('cluster-service-v1', {
        'run-authority': 'http://kubernetes.default.svc.cluster.local:443',
      }),
    ).toThrow(/pin is invalid/u);
    expect(() =>
      createWorkflowRunnerOriginGuard('cluster-service-v1', {
        'run-authority': 'http://workflow-control-authority.default.svc.cluster.local:8082/path',
      }),
    ).toThrow(/pin is invalid/u);
    expect(() => createWorkflowRunnerOriginGuard('public' as 'loopback', clusterPins)).toThrow(
      /policy is unsupported/u,
    );
    expect(() =>
      resolveWorkflowRunnerOrigin(
        clusterPins['run-authority'],
        guard,
        'run-authority',
        rejectOrigin,
        originMessages,
      ),
    ).toThrow(/unauthorized origin/u);
  });
});
