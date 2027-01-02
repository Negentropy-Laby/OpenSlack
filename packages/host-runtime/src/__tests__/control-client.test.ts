import { describe, expect, it, vi } from 'vitest';
import {
  HostModuleCatalog,
  HostModuleControlClient,
  HostModuleControlClientError,
  HostRuntime,
  RemoteHostModuleController,
  type HostModuleApprovalPort,
  type HostModuleControlTransitionRecord,
  type HostModuleRegistration,
} from '../index.js';

const BUILD_SHA = 'a'.repeat(64);
const DESCRIPTOR = {
  id: 'test.feature',
  version: '1.0.0',
  description: 'Test feature',
  digest: `sha256:${'b'.repeat(64)}`,
  replaceable: true,
  requiresApproval: true,
  requiredCapabilities: ['test.capability'],
  effects: ['host_module.transition'],
  risk: 'medium' as const,
};

const WIRE_DESCRIPTOR = {
  moduleId: DESCRIPTOR.id,
  version: DESCRIPTOR.version,
  description: DESCRIPTOR.description,
  digest: DESCRIPTOR.digest,
  replaceable: DESCRIPTOR.replaceable,
  requiresApproval: DESCRIPTOR.requiresApproval,
  requiredCapabilities: DESCRIPTOR.requiredCapabilities,
  effects: DESCRIPTOR.effects,
  risk: DESCRIPTOR.risk,
};

function registration(): HostModuleRegistration {
  return {
    descriptor: DESCRIPTOR,
    module: {
      id: DESCRIPTOR.id,
      version: DESCRIPTOR.version,
      replaceable: true,
      definition: () => {},
    },
  };
}

function clientOptions(fetchImpl: typeof fetch) {
  return {
    baseUrl: 'http://127.0.0.1:18085',
    token: 'test-token',
    buildSha: BUILD_SHA,
    workspaceId: 'workspace.test',
    callerId: 'typescript:test',
    fetchImpl,
  };
}

class FakeControlClient {
  record: HostModuleControlTransitionRecord | undefined;
  reclaimExpired = false;
  claimAttempts = 0;
  desired: Array<{
    hostId: string;
    moduleId: string;
    version: string;
    state: 'active' | 'inactive';
    transitionId: string;
    updatedAt: string;
  }> = [];
  catalog = [DESCRIPTOR];

  async listCatalog() {
    return this.catalog;
  }

  async createTransition(request: {
    transitionId: string;
    moduleId: string;
    version: string;
    action: 'activate' | 'replace' | 'deactivate';
    workflowRunId?: string;
    workflowStepId?: string;
    reason?: string;
    hostId?: string;
  }) {
    if (this.record) return this.record;
    const now = '2026-01-01T00:00:00.000Z';
    this.record = {
      transitionId: request.transitionId,
      moduleId: request.moduleId,
      version: request.version,
      action: request.action,
      status: 'pending_approval',
      workflowRunId: request.workflowRunId,
      workflowStepId: request.workflowStepId,
      reason: request.reason,
      hostId: request.hostId ?? 'local',
      createdAt: now,
      updatedAt: now,
    };
    return this.record;
  }

  async approveTransition(id: string, approved: boolean, approvalRef: string) {
    if (!this.record || this.record.transitionId !== id) throw new Error('missing record');
    this.record = {
      ...this.record,
      status: approved ? 'approved' : 'rejected',
      approvalRef,
      ...(approved ? {} : { errorCode: 'HOST_MODULE_APPROVAL_DENIED' }),
    };
    return this.record;
  }

  async claimTransition(id: string, hostId: string) {
    if (!this.record || this.record.transitionId !== id) throw new Error('missing record');
    this.claimAttempts += 1;
    if (this.record.status === 'claimed' && !this.reclaimExpired) {
      throw new HostModuleControlClientError(
        'HOST_MODULE_INVALID_STATE',
        'host module transition is not claimable',
        409,
      );
    }
    this.record = {
      ...this.record,
      status: 'claimed',
      hostId,
      fencingToken: (this.record.fencingToken ?? 0) + 1,
    };
    return this.record;
  }

  async getTransition(id: string) {
    if (!this.record || this.record.transitionId !== id) {
      throw new HostModuleControlClientError('HOST_MODULE_NOT_FOUND', undefined, 404);
    }
    return this.record;
  }

  async completeTransition(
    id: string,
    result: {
      hostId: string;
      fencingToken: number;
      outcome: 'applied' | 'failed';
      generation: number;
      observedState?: string;
      errorCode?: string;
    },
  ) {
    if (!this.record || this.record.transitionId !== id) throw new Error('missing record');
    this.record = {
      ...this.record,
      status: result.outcome === 'applied' ? 'applied' : 'failed',
      outcome: result.outcome,
      generation: result.generation,
      observedState: result.observedState,
      errorCode: result.errorCode,
    };
    if (result.outcome === 'applied') {
      this.desired = [
        {
          hostId: result.hostId,
          moduleId: this.record.moduleId,
          version: this.record.version,
          state: this.record.action === 'deactivate' ? 'inactive' : 'active',
          transitionId: this.record.transitionId,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ];
    }
    return this.record;
  }

  async desiredState() {
    return this.desired;
  }

  async pendingTransitions() {
    return this.record?.status === 'pending_approval' ? [this.record] : [];
  }
}

describe('HostModuleControlClient', () => {
  it('sends authenticated bounded control requests and validates URL/error mapping', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ items: [WIRE_DESCRIPTOR] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    ) as unknown as typeof fetch;
    const client = new HostModuleControlClient(clientOptions(fetchMock));
    expect(await client.listCatalog()).toEqual([DESCRIPTOR]);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:18085/v1/catalog',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
          'X-OpenSlack-Service-Build': BUILD_SHA,
          'X-OpenSlack-Workspace': 'workspace.test',
          'X-OpenSlack-Caller': 'typescript:test',
        }),
        redirect: 'error',
      }),
    );
    for (const baseUrl of [
      'https://example.com',
      'http://127.example.com',
      'http://10.example.com',
      'http://172.16.example.com',
      'http://192.168.example.com',
      'http://127.0.0.1.example.com',
    ]) {
      expect(
        () =>
          new HostModuleControlClient({
            ...clientOptions(fetchMock),
            baseUrl,
          }),
      ).toThrow(HostModuleControlClientError);
    }

    const conflictFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'HOST_MODULE_CONFLICT' } }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }),
    ) as unknown as typeof fetch;
    const conflictClient = new HostModuleControlClient(clientOptions(conflictFetch));
    await expect(conflictClient.listCatalog()).rejects.toMatchObject({
      code: 'HOST_MODULE_CONFLICT',
      status: 409,
    });
  });

  it('maps Go catalog and transition wire fields without leaking TS-only schema', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const record = {
      transitionId: 'wire-1',
      moduleId: DESCRIPTOR.id,
      version: DESCRIPTOR.version,
      action: 'activate' as const,
      status: 'pending_approval' as const,
      hostId: 'host-a',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const fetchMock = vi.fn(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = String(input);
        calls.push({ url, ...(init === undefined ? {} : { init }) });
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.endsWith('/v1/catalog')) {
          return new Response(JSON.stringify({ items: [WIRE_DESCRIPTOR] }), { status: 200 });
        }
        if (method === 'POST' && url.endsWith('/v1/catalog')) {
          return new Response(JSON.stringify(WIRE_DESCRIPTOR), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/v1/transitions')) {
          return new Response(JSON.stringify(record), { status: 201 });
        }
        if (method === 'GET' && url.includes('/v1/transitions/pending')) {
          return new Response(JSON.stringify({ items: [record] }), { status: 200 });
        }
        if (method === 'GET' && url.endsWith('/v1/desired-state')) {
          return new Response(JSON.stringify({ records: [] }), { status: 200 });
        }
        throw new Error(`unexpected request ${method} ${url}`);
      },
    ) as unknown as typeof fetch;
    const client = new HostModuleControlClient(clientOptions(fetchMock));

    expect(await client.putCatalog(DESCRIPTOR)).toEqual(DESCRIPTOR);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(WIRE_DESCRIPTOR);
    expect(
      await client.createTransition({
        schema: 'openslack.host_module_transition_request.v1',
        transitionId: 'wire-1',
        moduleId: DESCRIPTOR.id,
        version: DESCRIPTOR.version,
        action: 'activate',
        reason: 'enable feature',
        hostId: 'host-a',
      }),
    ).toEqual(record);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      transitionId: 'wire-1',
      moduleId: DESCRIPTOR.id,
      version: DESCRIPTOR.version,
      action: 'activate',
      reason: 'enable feature',
      hostId: 'host-a',
    });
    expect(await client.pendingTransitions('host-a')).toEqual([record]);
    expect(await client.desiredState()).toEqual([]);
    expect(calls[2]?.url).toBe('http://127.0.0.1:18085/v1/transitions/pending?hostId=host-a');

    const malformed = new HostModuleControlClient(
      clientOptions(
        vi.fn(
          async () =>
            new Response(JSON.stringify({ items: [{ ...WIRE_DESCRIPTOR, moduleId: undefined }] }), {
              status: 200,
            }),
        ) as unknown as typeof fetch,
      ),
    );
    await expect(malformed.listCatalog()).rejects.toMatchObject({
      code: 'HOST_MODULE_CONTROL_RESPONSE_INVALID',
    });
  });
});

describe('RemoteHostModuleController', () => {
  it('orchestrates approval, claim, local HostRuntime apply, and Go result reporting', async () => {
    const runtime = new HostRuntime();
    const fake = new FakeControlClient();
    const approvalPort: HostModuleApprovalPort = {
      authorize: async () => ({ approved: true, approvalRef: 'approval-1' }),
    };
    const controller = new RemoteHostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      client: fake as never,
      approvalPort,
    });
    const receipt = await controller.requestTransition({
      transitionId: 'remote-1',
      moduleId: 'test.feature',
      version: '1.0.0',
      action: 'activate',
    });
    expect(receipt.outcome).toBe('applied');
    expect(runtime.inspect('test.feature')).toMatchObject({ state: 'active', generation: 1 });
    expect(fake.record).toMatchObject({ status: 'applied', outcome: 'applied', generation: 1 });
    expect(await controller.inspectModule('test.feature')).toMatchObject({
      active: { state: 'active' },
      desired: { state: 'active' },
    });
    await controller.dispose();
  });

  it('rejects denied approvals and digest mismatches without mutating local runtime', async () => {
    const runtime = new HostRuntime();
    const fake = new FakeControlClient();
    const denied: HostModuleApprovalPort = {
      authorize: async () => ({ approved: false, reasonCode: 'HOST_MODULE_APPROVAL_DENIED' }),
    };
    const controller = new RemoteHostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      client: fake as never,
      approvalPort: denied,
    });
    expect(
      (
        await controller.requestTransition({
          transitionId: 'remote-denied',
          moduleId: 'test.feature',
          version: '1.0.0',
          action: 'activate',
        })
      ).outcome,
    ).toBe('rejected');
    expect(runtime.inspect('test.feature')).toBeUndefined();

    const mismatchRuntime = new HostRuntime();
    const mismatch = new FakeControlClient();
    mismatch.catalog = [{ ...DESCRIPTOR, digest: `sha256:${'c'.repeat(64)}` }];
    const mismatchController = new RemoteHostModuleController({
      runtime: mismatchRuntime,
      catalog: new HostModuleCatalog([registration()]),
      client: mismatch as never,
      approvalPort: denied,
    });
    expect(
      (
        await mismatchController.requestTransition({
          transitionId: 'remote-mismatch',
          moduleId: 'test.feature',
          version: '1.0.0',
          action: 'activate',
        })
      ).errorCode,
    ).toBe('HOST_MODULE_CATALOG_MISMATCH');
    expect(mismatch.record).toBeUndefined();
    await controller.dispose();
    await mismatchController.dispose();
  });

  it('does not reapply a transition already claimed by an active lease', async () => {
    const runtime = new HostRuntime();
    const fake = new FakeControlClient();
    const now = '2026-01-01T00:00:00.000Z';
    fake.record = {
      transitionId: 'remote-claimed',
      moduleId: 'test.feature',
      version: '1.0.0',
      action: 'activate',
      status: 'claimed',
      hostId: 'local',
      fencingToken: 1,
      createdAt: now,
      updatedAt: now,
    };
    let approvalCalls = 0;
    const controller = new RemoteHostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      client: fake as never,
      approvalPort: {
        authorize: async () => {
          approvalCalls += 1;
          return { approved: true, approvalRef: 'should-not-run' };
        },
      },
    });
    const receipt = await controller.requestTransition({
      transitionId: 'remote-claimed',
      moduleId: 'test.feature',
      version: '1.0.0',
      action: 'activate',
    });
    expect(receipt.outcome).toBe('approved');
    expect(runtime.inspect('test.feature')).toBeUndefined();
    expect(approvalCalls).toBe(1);
    expect(fake.claimAttempts).toBe(1);
    expect(fake.record.fencingToken).toBe(1);
    await controller.dispose();

    const reclaimRuntime = new HostRuntime();
    fake.reclaimExpired = true;
    fake.record = {
      ...fake.record,
      status: 'claimed',
      leaseExpiresAt: '2000-01-01T00:00:00.000Z',
    };
    const reclaimController = new RemoteHostModuleController({
      runtime: reclaimRuntime,
      catalog: new HostModuleCatalog([registration()]),
      client: fake as never,
      hostId: 'local',
      approvalPort: undefined,
    });
    const reclaimed = await reclaimController.requestTransition({
      transitionId: 'remote-claimed',
      moduleId: 'test.feature',
      version: '1.0.0',
      action: 'activate',
    });
    expect(reclaimed.outcome).toBe('failed');
    expect(reclaimed.errorCode).toBe('HOST_MODULE_APPROVAL_UNAVAILABLE');
    expect(fake.claimAttempts).toBe(2);
    expect(fake.record.fencingToken).toBe(2);
    expect(reclaimRuntime.inspect('test.feature')).toBeUndefined();
    await reclaimController.dispose();
  });

  it('rejects full descriptor policy drift before creating a transition', async () => {
    const runtime = new HostRuntime();
    const fake = new FakeControlClient();
    fake.catalog = [{ ...DESCRIPTOR, requiresApproval: false }];
    const controller = new RemoteHostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      client: fake as never,
      approvalPort: { authorize: async () => ({ approved: true }) },
    });
    const receipt = await controller.requestTransition({
      transitionId: 'policy-drift',
      moduleId: DESCRIPTOR.id,
      version: DESCRIPTOR.version,
      action: 'activate',
    });
    expect(receipt).toMatchObject({
      outcome: 'rejected',
      errorCode: 'HOST_MODULE_CATALOG_MISMATCH',
    });
    expect(fake.record).toBeUndefined();
    await controller.dispose();
  });

  it('fails closed on non-boolean approval and missing approval port for approved records', async () => {
    const runtime = new HostRuntime();
    const fake = new FakeControlClient();
    const controller = new RemoteHostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      client: fake as never,
      approvalPort: {
        authorize: async () => ({ approved: 'false' as unknown as boolean }),
      },
    });
    const denied = await controller.requestTransition({
      transitionId: 'truthy-false',
      moduleId: DESCRIPTOR.id,
      version: DESCRIPTOR.version,
      action: 'activate',
    });
    expect(denied).toMatchObject({ outcome: 'rejected', errorCode: 'HOST_MODULE_APPROVAL_DENIED' });
    expect(fake.record?.status).toBe('rejected');
    expect(runtime.inspect(DESCRIPTOR.id)).toBeUndefined();
    await controller.dispose();

    const approvedRuntime = new HostRuntime();
    const approvedFake = new FakeControlClient();
    approvedFake.record = {
      transitionId: 'already-approved',
      moduleId: DESCRIPTOR.id,
      version: DESCRIPTOR.version,
      action: 'activate',
      status: 'approved',
      hostId: 'local',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const noPort = new RemoteHostModuleController({
      runtime: approvedRuntime,
      catalog: new HostModuleCatalog([registration()]),
      client: approvedFake as never,
    });
    const refused = await noPort.requestTransition({
      transitionId: 'already-approved',
      moduleId: DESCRIPTOR.id,
      version: DESCRIPTOR.version,
      action: 'activate',
    });
    expect(refused).toMatchObject({
      outcome: 'failed',
      errorCode: 'HOST_MODULE_APPROVAL_UNAVAILABLE',
    });
    expect(approvedFake.claimAttempts).toBe(1);
    expect(approvedRuntime.inspect(DESCRIPTOR.id)).toBeUndefined();
    await noPort.dispose();
  });

  it('derives a bounded approval reference for long transition identifiers', async () => {
    const runtime = new HostRuntime();
    const fake = new FakeControlClient();
    const controller = new RemoteHostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      client: fake as never,
      approvalPort: { authorize: async () => ({ approved: true, approvalRef: '' }) },
    });
    const transitionId = 't'.repeat(160);
    const receipt = await controller.requestTransition({
      transitionId,
      moduleId: DESCRIPTOR.id,
      version: DESCRIPTOR.version,
      action: 'activate',
    });
    expect(receipt.outcome).toBe('applied');
    expect(fake.record?.approvalRef).toMatch(/^approval:[0-9a-f]{48}$/);
    await controller.dispose();
  });
});
