import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createWorkflowRunnerOriginGuard,
  type WorkflowRunnerOriginRole,
} from '../workflow-runner-control-http.js';
import { loadWorkflowRunnerControlConfig } from '../workflow-runner-control-client.js';
import { createWorkflowRunnerBudgetAuthorityClient } from '../workflow-runner-budget-authority-client.js';
import {
  createWorkflowRunnerAuthorityBindingClient,
  WorkflowRunnerAuthorityBindingClientError,
} from '../workflow-runner-authority-binding-client.js';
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
      /policy or role pin is invalid/u,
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
});
