import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createWorkflowRunnerOriginGuard,
  exactWorkflowRunnerLoopbackOrigin,
  isWorkflowRunnerOriginGuard,
  isWorkflowRunnerTransportConfigShape,
  resolveWorkflowRunnerOrigin,
  type WorkflowRunnerOriginGuard,
  type WorkflowRunnerOriginRole,
} from '../workflow-runner-control-http.js';
import {
  loadWorkflowRunnerControlConfig,
  WorkflowRunnerControlError,
  WorkflowRunnerStatusClient,
} from '../workflow-runner-control-client.js';
import { createWorkflowRunnerBudgetAuthorityClient } from '../workflow-runner-budget-authority-client.js';
import {
  createWorkflowRunRecoveryEvidenceClient,
  createWorkflowRunnerAuthorityBindingClient,
  WorkflowRunnerAuthorityBindingClientError,
} from '../workflow-runner-authority-binding-client.js';
import { createWorkflowBindingReconciliationClient } from '../workflow-binding-reconciliation.js';
import {
  WorkflowControlAuthorityHttpClient,
  WorkflowControlAuthorityClientError,
} from '../workflow-control-authority-client.js';

const token = 't'.repeat(48);
const workspaceId = 'workspace.demo';
const clusterOrigins = {
  'runner-control': 'http://workflow-runner.openslack-qualification.svc.cluster.local:8081',
  'runtime-delivery': 'http://workflow-runner.openslack-qualification.svc.cluster.local:8081',
  'budget-authority':
    'http://workflow-control-budget.openslack-qualification.svc.cluster.local:8085',
  'run-authority':
    'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
} as const satisfies Record<WorkflowRunnerOriginRole, string>;

function guardFor(...roles: WorkflowRunnerOriginRole[]) {
  return createWorkflowRunnerOriginGuard(
    'cluster-service-v1',
    Object.fromEntries(roles.map((role) => [role, clusterOrigins[role]])),
  );
}

describe('cluster origin wiring in TypeScript clients', () => {
  it('loads an explicitly pinned runner control origin and rejects a missing pin', () => {
    const environment = {
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN: clusterOrigins['runner-control'],
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_WORKSPACE_ID: workspaceId,
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_BEARER_TOKEN: token,
      OPENSLACK_WORKFLOW_RUNNER_DESCRIPTOR_ROOT: resolve('runner-descriptors'),
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY: 'cluster-service-v1',
    };
    expect(() => loadWorkflowRunnerControlConfig(environment)).toThrow(
      /policy and pinned origin must be provided together/u,
    );
    const config = loadWorkflowRunnerControlConfig({
      ...environment,
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_PINNED_ORIGIN: clusterOrigins['runner-control'],
    });
    expect(config.origin).toBe(clusterOrigins['runner-control']);
    expect(config.originGuard?.policy).toBe('cluster-service-v1');
    expect(() =>
      loadWorkflowRunnerControlConfig({
        ...environment,
        OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN: clusterOrigins['run-authority'],
        OPENSLACK_WORKFLOW_RUNNER_CONTROL_PINNED_ORIGIN: clusterOrigins['runner-control'],
      }),
    ).toThrow(/not authorized for its role/u);
  });

  it('sends a budget request only to its pinned cluster role without redirect following', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    const client = createWorkflowRunnerBudgetAuthorityClient({
      origin: clusterOrigins['budget-authority'],
      originGuard: guardFor('budget-authority'),
      workspaceId,
      bearerToken: token,
      callerId: 'typescript:budget-qualification',
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(
      client.readAccount('run-1', {
        backend: 'go',
        authority: 'workflow-control',
        routingEpoch: 1,
        authorityBuildHash: 'a'.repeat(64),
      }),
    ).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url.startsWith(`${clusterOrigins['budget-authority']}/`)).toBe(true);
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
  });

  it('rejects cluster origins whose guard pins another role or no role at all', () => {
    expect(() =>
      createWorkflowRunnerBudgetAuthorityClient({
        origin: clusterOrigins['run-authority'],
        originGuard: guardFor('budget-authority'),
        workspaceId,
        bearerToken: token,
        callerId: 'typescript:budget-qualification',
      }),
    ).toThrow(/not authorized for its role/u);
    expect(() =>
      createWorkflowRunnerAuthorityBindingClient({
        origin: clusterOrigins['run-authority'],
        originGuard: guardFor('runtime-delivery'),
        workspaceId,
        bearerToken: token,
      }),
    ).toThrow(WorkflowRunnerAuthorityBindingClientError);
    expect(
      () =>
        new WorkflowControlAuthorityHttpClient({
          origin: clusterOrigins['budget-authority'],
          originGuard: guardFor('run-authority'),
          workspaceId,
          callerId: 'typescript:workflow-control',
          bearerToken: token,
          expectedBuildHash: 'a'.repeat(64),
        }),
    ).toThrow(WorkflowControlAuthorityClientError);
    expect(() =>
      createWorkflowRunnerAuthorityBindingClient({
        origin: clusterOrigins['runtime-delivery'],
        workspaceId,
        bearerToken: token,
      }),
    ).toThrow(/exact loopback HTTP origin/u);
  });

  it('constructs an authority client for its pinned cluster role', () => {
    const client = new WorkflowControlAuthorityHttpClient({
      origin: clusterOrigins['run-authority'],
      originGuard: guardFor('run-authority'),
      workspaceId,
      callerId: 'typescript:workflow-control',
      bearerToken: token,
      expectedBuildHash: 'a'.repeat(64),
    });
    expect(client).toBeInstanceOf(WorkflowControlAuthorityHttpClient);
  });

  it('uses the same pinned runner origin for recovery and reconciliation clients', async () => {
    const config = loadWorkflowRunnerControlConfig({
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN: clusterOrigins['runner-control'],
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_WORKSPACE_ID: workspaceId,
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_BEARER_TOKEN: token,
      OPENSLACK_WORKFLOW_RUNNER_DESCRIPTOR_ROOT: resolve('runner-descriptors'),
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY: 'cluster-service-v1',
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_PINNED_ORIGIN: clusterOrigins['runner-control'],
    });
    expect(config.originGuard?.pins['runtime-delivery']).toBe(clusterOrigins['runtime-delivery']);
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    const fetchImpl = fetchMock as unknown as typeof fetch;
    const recovery = createWorkflowRunRecoveryEvidenceClient({ ...config, fetch: fetchImpl });
    await recovery.readRecoveryEvidence('run-1').catch(() => undefined);
    expect(fetchMock).toHaveBeenCalled();
    const [recoveryUrl, recoveryInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(recoveryUrl.startsWith(`${clusterOrigins['runtime-delivery']}/`)).toBe(true);
    expect(recoveryInit.redirect).toBe('error');
    expect((recoveryInit.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);

    fetchMock.mockClear();
    const reconciliation = createWorkflowBindingReconciliationClient({
      ...config,
      fetch: fetchImpl,
    });
    await reconciliation.preview('run-1').catch(() => undefined);
    expect(fetchMock).toHaveBeenCalled();
    const [reconcileUrl, reconcileInit] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(reconcileUrl.startsWith(`${clusterOrigins['runtime-delivery']}/`)).toBe(true);
    expect(reconcileInit.redirect).toBe('error');
    expect((reconcileInit.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
  });

  it('returns typed failures for malformed programmatic guards without invoking accessors', () => {
    const getterGuard = {
      policy: 'cluster-service-v1',
      get pins(): never {
        throw new Error('getter must not run');
      },
    };
    const throwingProxy = new Proxy(
      {},
      {
        get(): never {
          throw new Error('proxy trap must not run');
        },
        ownKeys(): never {
          throw new Error('proxy trap must not run');
        },
      },
    );
    const malformed: unknown[] = [
      null,
      [],
      { policy: 'public', pins: {} },
      { policy: 'cluster-service-v1', pins: null },
      { policy: 'cluster-service-v1', pins: { unknown: clusterOrigins['run-authority'] } },
      {
        policy: 'cluster-service-v1',
        pins: { 'run-authority': clusterOrigins['run-authority'] },
        extra: true,
      },
      { policy: 'cluster-service-v1', pins: { 'run-authority': 'http://127.0.0.1:8082' } },
      { policy: 'loopback', pins: { 'run-authority': 'http://127.0.0.1:80' } },
      getterGuard,
      throwingProxy,
      { policy: 'cluster-service-v1', pins: throwingProxy },
    ];
    for (const guard of malformed) {
      expect(isWorkflowRunnerOriginGuard(guard)).toBe(false);
      expect(() =>
        resolveWorkflowRunnerOrigin(
          clusterOrigins['run-authority'],
          guard as WorkflowRunnerOriginGuard,
          'run-authority',
          (message) => {
            throw new Error(message);
          },
          { invalid: 'invalid guard', nonLoopback: 'unauthorized origin' },
        ),
      ).toThrow(/invalid guard/u);
    }
    const valid = guardFor('run-authority');
    expect(isWorkflowRunnerOriginGuard(valid)).toBe(true);
    expect(() =>
      resolveWorkflowRunnerOrigin(
        clusterOrigins['run-authority'],
        valid,
        'budget-authority',
        (message) => {
          throw new Error(message);
        },
        { invalid: 'invalid guard', nonLoopback: 'missing role pin' },
      ),
    ).toThrow(/missing role pin/u);
    expect(
      isWorkflowRunnerTransportConfigShape({
        origin: clusterOrigins['run-authority'],
        workspaceId,
        bearerToken: token,
        descriptorRoot: resolve('runner-descriptors'),
        originGuard: getterGuard,
      }),
    ).toBe(false);
    expect(
      () =>
        new WorkflowRunnerStatusClient({
          origin: clusterOrigins['run-authority'],
          workspaceId,
          bearerToken: token,
          descriptorRoot: resolve('runner-descriptors'),
          originGuard: getterGuard as unknown as WorkflowRunnerOriginGuard,
        }),
    ).toThrow(WorkflowRunnerControlError);
    expect(() =>
      createWorkflowRunnerBudgetAuthorityClient({
        origin: clusterOrigins['budget-authority'],
        originGuard: getterGuard as unknown as WorkflowRunnerOriginGuard,
        workspaceId,
        bearerToken: token,
        callerId: 'typescript:budget-qualification',
      }),
    ).toThrow(/Budget authority origin is invalid/u);
    expect(() =>
      createWorkflowRunnerAuthorityBindingClient({
        origin: clusterOrigins['runtime-delivery'],
        originGuard: getterGuard as unknown as WorkflowRunnerOriginGuard,
        workspaceId,
        bearerToken: token,
      }),
    ).toThrow(WorkflowRunnerAuthorityBindingClientError);
    expect(
      () =>
        new WorkflowControlAuthorityHttpClient({
          origin: clusterOrigins['run-authority'],
          originGuard: getterGuard as unknown as WorkflowRunnerOriginGuard,
          workspaceId,
          callerId: 'typescript:workflow-control',
          bearerToken: token,
          expectedBuildHash: 'a'.repeat(64),
        }),
    ).toThrow(WorkflowControlAuthorityClientError);
  });
});

describe('origin parser ownership and configuration snapshots', () => {
  const loopback = 'http://127.0.0.1:18081';
  const otherLoopback = 'http://127.0.0.1:18082';
  const loopbackGuard = createWorkflowRunnerOriginGuard('loopback', {
    'runtime-delivery': loopback,
  });
  const messages = { invalid: 'invalid origin', nonLoopback: 'not an exact authorized origin' };
  const fail = (message: string, options?: ErrorOptions): never => {
    throw Object.assign(new Error(message), options);
  };

  it('requires a paired guard for loopback and never ignores a pin', () => {
    const base = {
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN: loopback,
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_WORKSPACE_ID: workspaceId,
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_BEARER_TOKEN: token,
      OPENSLACK_WORKFLOW_RUNNER_DESCRIPTOR_ROOT: resolve('runner-descriptors'),
    };
    const pinned = loadWorkflowRunnerControlConfig({
      ...base,
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY: 'loopback',
      OPENSLACK_WORKFLOW_RUNNER_CONTROL_PINNED_ORIGIN: loopback,
    });
    expect(pinned.originGuard).toMatchObject({ policy: 'loopback' });
    for (const mixed of [
      {
        OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY: 'loopback',
        OPENSLACK_WORKFLOW_RUNNER_CONTROL_PINNED_ORIGIN: otherLoopback,
      },
      { OPENSLACK_WORKFLOW_RUNNER_CONTROL_PINNED_ORIGIN: loopback },
      { OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY: 'loopback' },
      {
        OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY: 'loopback',
        OPENSLACK_WORKFLOW_RUNNER_CONTROL_PINNED_ORIGIN: 'not a url',
      },
    ]) {
      expect(() => loadWorkflowRunnerControlConfig({ ...base, ...mixed })).toThrow(
        WorkflowRunnerControlError,
      );
    }
  });

  it('classifies malformed input without coercing untrusted values', () => {
    expect(() => exactWorkflowRunnerLoopbackOrigin('not a url', fail, messages)).toThrow(
      /invalid origin/u,
    );
    try {
      exactWorkflowRunnerLoopbackOrigin('not a url', fail, messages);
    } catch (error) {
      expect((error as Error).cause).toBeInstanceOf(TypeError);
    }
    expect(() => exactWorkflowRunnerLoopbackOrigin('https://example.test', fail, messages)).toThrow(
      /not an exact authorized origin/u,
    );
    let coerced = false;
    const hostile = { toString: () => ((coerced = true), loopback) };
    expect(() => exactWorkflowRunnerLoopbackOrigin(Symbol('origin'), fail, messages)).toThrow(
      /invalid origin/u,
    );
    expect(() => exactWorkflowRunnerLoopbackOrigin(hostile, fail, messages)).toThrow(
      /invalid origin/u,
    );
    expect(coerced).toBe(false);
  });

  it('does not execute or inherit role pins', () => {
    let read = false;
    const inheritedPins = Object.create({
      'run-authority': clusterOrigins['run-authority'],
    }) as Record<string, string>;
    Object.defineProperty(inheritedPins, 'budget-authority', {
      enumerable: true,
      get() {
        read = true;
        return clusterOrigins['budget-authority'];
      },
    });
    expect(() => createWorkflowRunnerOriginGuard('cluster-service-v1', inheritedPins)).toThrow(
      TypeError,
    );
    expect(read).toBe(false);
    const guard = guardFor('run-authority');
    try {
      (Object.prototype as Record<string, unknown>)['budget-authority'] =
        clusterOrigins['budget-authority'];
      expect(() =>
        resolveWorkflowRunnerOrigin(
          clusterOrigins['budget-authority'],
          guard,
          'budget-authority',
          fail,
          messages,
        ),
      ).toThrow(/not an exact authorized origin/u);
      expect(isWorkflowRunnerOriginGuard(guard)).toBe(true);
    } finally {
      delete (Object.prototype as Record<string, unknown>)['budget-authority'];
    }
  });

  it('rejects an accessor originGuard instead of validating and reading it again', () => {
    let reads = 0;
    const config = {
      origin: loopback,
      workspaceId,
      bearerToken: token,
      descriptorRoot: resolve('runner-descriptors'),
    };
    Object.defineProperty(config, 'originGuard', {
      enumerable: true,
      get() {
        reads += 1;
        return guardFor('run-authority');
      },
    });
    expect(isWorkflowRunnerTransportConfigShape(config)).toBe(false);
    expect(reads).toBe(0);
  });

  it('uses one validated snapshot for reconciliation URLs, headers and fetch', async () => {
    const reads = { origin: 0, guard: 0, workspace: 0, bearer: 0, fetch: 0 };
    const firstFetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(null, { status: 404 }),
    );
    const config = {
      get origin() {
        reads.origin += 1;
        return reads.origin === 1 ? loopback : otherLoopback;
      },
      get originGuard() {
        reads.guard += 1;
        return reads.guard === 1 ? loopbackGuard : undefined;
      },
      get workspaceId() {
        reads.workspace += 1;
        return reads.workspace === 1 ? workspaceId : 'workspace.other';
      },
      get bearerToken() {
        reads.bearer += 1;
        return reads.bearer === 1 ? token : 'x'.repeat(48);
      },
      get fetch() {
        reads.fetch += 1;
        return reads.fetch === 1
          ? firstFetch
          : () => {
              throw new Error('second fetch must not be used');
            };
      },
    };
    const client = createWorkflowBindingReconciliationClient(config);
    await client.preview('run-1').catch(() => undefined);
    expect(firstFetch).toHaveBeenCalledTimes(1);
    expect(Object.values(reads)).toEqual([1, 1, 1, 1, 1]);
    const [url, init] = firstFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${loopback}/v2/runner/runs/run-1/binding-reconciliation`);
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${token}`,
      'X-OpenSlack-Workspace-ID': workspaceId,
    });

    const mutable = {
      origin: loopback,
      originGuard: loopbackGuard,
      workspaceId,
      bearerToken: token,
      fetch: firstFetch as unknown as typeof fetch,
    };
    firstFetch.mockClear();
    createWorkflowBindingReconciliationClient(mutable)
      .preview('run-1')
      .catch(() => undefined);
    mutable.origin = otherLoopback;
    mutable.bearerToken = 'x'.repeat(48);
    mutable.workspaceId = 'workspace.other';
    mutable.fetch = (() => Promise.reject(new Error('mutated fetch must not run'))) as typeof fetch;
    await Promise.resolve();
    expect(firstFetch).toHaveBeenCalledTimes(1);
    expect(firstFetch.mock.calls[0]?.[0]).toBe(
      `${loopback}/v2/runner/runs/run-1/binding-reconciliation`,
    );
  });

  it('turns throwing configuration accessors into a typed error without fetch', async () => {
    const fetchMock = vi.fn();
    const config = {
      get origin(): string {
        throw new Error('configuration accessor failed');
      },
      workspaceId,
      bearerToken: token,
      fetch: fetchMock as unknown as typeof fetch,
      originGuard: guardFor('runtime-delivery'),
    };
    expect(() => createWorkflowRunnerAuthorityBindingClient(config)).toThrow(
      WorkflowRunnerAuthorityBindingClientError,
    );
    expect(() => createWorkflowBindingReconciliationClient(config)).toThrow(
      WorkflowRunnerAuthorityBindingClientError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
