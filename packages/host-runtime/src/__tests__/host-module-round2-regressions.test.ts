import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FileHostModuleStateStore,
  HostModuleCatalog,
  HostModuleControlClient,
  HostModuleControlClientError,
  HostModuleError,
  HostModuleController,
  HostRuntime,
  RemoteHostModuleController,
  validateReceipt,
  type HostModuleControlTransitionRecord,
  type HostModuleRegistration,
  type HostModuleStateStore,
} from '../index.js';

const DIGEST = `sha256:${'b'.repeat(64)}`;
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openslack-host-round2-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const DESCRIPTOR = {
  id: 'test.feature',
  version: '1.0.0',
  description: 'Test feature',
  digest: DIGEST,
  replaceable: true,
  requiresApproval: true,
  requiredCapabilities: ['test.capability'],
  effects: ['host_module.transition'],
  risk: 'medium' as const,
};

function registration(version = DESCRIPTOR.version): HostModuleRegistration {
  return {
    descriptor: { ...DESCRIPTOR, version },
    module: {
      id: DESCRIPTOR.id,
      version,
      replaceable: true,
      definition: () => undefined,
    },
  };
}

function record(
  status: HostModuleControlTransitionRecord['status'],
  overrides: Partial<HostModuleControlTransitionRecord> = {},
): HostModuleControlTransitionRecord {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    transitionId: 'transition-1',
    moduleId: DESCRIPTOR.id,
    version: DESCRIPTOR.version,
    action: 'activate',
    status,
    hostId: 'local',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

class ScriptedClient {
  record: HostModuleControlTransitionRecord | undefined = record('pending_approval');
  readRecord: HostModuleControlTransitionRecord | undefined;
  desired: Array<{
    hostId: string;
    moduleId: string;
    version: string;
    state: 'active' | 'inactive';
    generation?: number;
    transitionId: string;
    updatedAt: string;
  }> = [];
  pending: HostModuleControlTransitionRecord[] = [];
  claimCalls = 0;
  lastLeaseSeconds: number | undefined;
  createError?: Error;
  claimError?: Error;
  failReportError?: Error;
  failByTransition = new Map<string, Error>();

  async listCatalog() {
    return [DESCRIPTOR];
  }
  async desiredState() {
    return this.desired;
  }
  async createTransition(request: { transitionId: string }) {
    if (this.createError) throw this.createError;
    const existing = this.pending.find((entry) => entry.transitionId === request.transitionId);
    if (existing) return existing;
    if (this.record) return this.record;
    this.record = record('pending_approval', { transitionId: request.transitionId });
    return this.record;
  }
  async pendingTransitions() {
    return this.pending;
  }
  async approveTransition(id: string, approved: boolean, approvalRef: string) {
    if (!this.record || this.record.transitionId !== id) {
      this.record = this.pending.find((entry) => entry.transitionId === id);
    }
    if (!this.record) throw new Error('missing record');
    this.record = {
      ...this.record,
      status: approved ? 'approved' : 'rejected',
      approvalRef,
      ...(approved ? {} : { errorCode: 'HOST_MODULE_APPROVAL_DENIED' }),
    };
    return this.record;
  }
  async claimTransition(id: string, hostId: string, leaseSeconds?: number) {
    this.claimCalls += 1;
    this.lastLeaseSeconds = leaseSeconds;
    if (this.claimError) throw this.claimError;
    if (!this.record || this.record.transitionId !== id) {
      this.record = this.pending.find((entry) => entry.transitionId === id);
    }
    if (!this.record) throw new Error('missing record');
    this.record = {
      ...this.record,
      status: 'claimed',
      hostId,
      fencingToken: (this.record.fencingToken ?? 0) + 1,
    };
    return this.record;
  }
  async getTransition() {
    if (this.readRecord) return this.readRecord;
    if (!this.record) {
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
    if (result.outcome === 'failed' && this.failReportError) throw this.failReportError;
    if (!this.record || this.record.transitionId !== id) throw new Error('missing record');
    if (this.record.status !== 'claimed' || this.record.fencingToken !== result.fencingToken) {
      throw new HostModuleControlClientError('HOST_MODULE_INVALID_STATE', undefined, 409);
    }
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
          generation: result.generation,
          transitionId: this.record.transitionId,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ];
    }
    return this.record;
  }
}

const input = {
  transitionId: 'transition-1',
  moduleId: DESCRIPTOR.id,
  version: DESCRIPTOR.version,
  action: 'activate' as const,
};

function remote(
  fake: ScriptedClient,
  runtime: HostRuntime,
  approvalPort: { authorize: () => Promise<{ approved: boolean; reasonCode?: string }> } = {
    authorize: async () => ({ approved: true }),
  },
) {
  return new RemoteHostModuleController({
    runtime,
    catalog: new HostModuleCatalog([registration()]),
    client: fake as never,
    approvalPort: approvalPort as never,
  });
}

describe('host-module round-two remote authority regressions', () => {
  it('never reports failed for another executor’s active claim', async () => {
    const fake = new ScriptedClient();
    fake.record = record('claimed', {
      fencingToken: 4,
      leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    });
    fake.claimError = new HostModuleControlClientError('HOST_MODULE_INVALID_STATE', undefined, 409);
    const runtime = new HostRuntime();
    const authorize = vi.fn(async () => ({ approved: true }));
    const controller = remote(fake, runtime, { authorize });
    const receipt = await controller.requestTransition(input);
    expect(receipt.outcome).toBe('approved');
    expect(fake.claimCalls).toBe(1);
    expect(fake.record.fencingToken).toBe(4);
    expect(authorize).toHaveBeenCalledTimes(1);
    await controller.dispose();
  });

  it('closes an approved record by claiming with a fresh token before failing it', async () => {
    const fake = new ScriptedClient();
    fake.record = record('approved');
    const runtime = new HostRuntime();
    vi.spyOn(runtime, 'activate').mockRejectedValueOnce(new Error('activation failed'));
    const controller = remote(fake, runtime);
    const receipt = await controller.requestTransition(input);
    expect(fake.claimCalls).toBe(1);
    expect(fake.record).toMatchObject({ status: 'failed', fencingToken: 1 });
    expect(receipt.outcome).toBe('failed');
    await controller.dispose();
  });

  it('reports reconciliation when failure acknowledgement lost a nonterminal claim', async () => {
    const fake = new ScriptedClient();
    fake.record = record('approved');
    fake.failReportError = new HostModuleControlClientError(
      'HOST_MODULE_INVALID_STATE',
      undefined,
      409,
    );
    const runtime = new HostRuntime();
    vi.spyOn(runtime, 'activate').mockRejectedValueOnce(new Error('activation failed'));
    const controller = remote(fake, runtime);
    const receipt = await controller.requestTransition(input);
    expect(receipt.outcome).toBe('reconciliation_required');
    expect(fake.record.status).toBe('claimed');
    await controller.dispose();
  });

  it('reads latest after claim conflict and maps an actually applied record', async () => {
    const fake = new ScriptedClient();
    fake.record = record('approved');
    fake.claimError = new HostModuleControlClientError('HOST_MODULE_INVALID_STATE', undefined, 409);
    fake.readRecord = record('applied', { outcome: 'applied', generation: 2 });
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime);
    const receipt = await controller.requestTransition(input);
    expect(receipt.outcome).toBe('applied');
    expect(receipt.generation).toBe(2);
    expect(runtime.inspect(DESCRIPTOR.id)).toBeUndefined();
    await controller.dispose();
  });

  it('reclaims an expired record idempotently when the local runtime already matches', async () => {
    const fake = new ScriptedClient();
    fake.record = record('claimed', {
      leaseExpiresAt: '2000-01-01T00:00:00.000Z',
      fencingToken: 2,
    });
    fake.desired = [
      {
        hostId: 'local',
        moduleId: DESCRIPTOR.id,
        version: DESCRIPTOR.version,
        state: 'active',
        generation: 5,
        transitionId: input.transitionId,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const runtime = new HostRuntime();
    await runtime.activate(registration().module);
    const controller = remote(fake, runtime);
    const receipt = await controller.requestTransition(input);
    expect(receipt).toMatchObject({ outcome: 'applied', generation: 6 });
    expect(fake.record).toMatchObject({ status: 'applied', fencingToken: 3, generation: 6 });
    expect(runtime.inspect(DESCRIPTOR.id)?.generation).toBe(1);
    await controller.dispose();
  });

  it('uses the Go rejection receipt and preserves the specific reason only in approvalRef', async () => {
    const fake = new ScriptedClient();
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime, {
      authorize: async () => ({ approved: false, reasonCode: 'HOST_MODULE_CHANGE_FREEZE' }),
    });
    const receipt = await controller.requestTransition(input);
    expect(receipt).toMatchObject({
      outcome: 'rejected',
      errorCode: 'HOST_MODULE_APPROVAL_DENIED',
      approvalRef: 'HOST_MODULE_CHANGE_FREEZE',
    });
    expect('appliedAt' in receipt).toBe(false);
    await controller.dispose();
  });

  it('does not classify a control protocol error as a domain rejection', async () => {
    const fake = new ScriptedClient();
    fake.record = undefined;
    fake.createError = new HostModuleControlClientError(
      'HOST_MODULE_CONTROL_RESPONSE_INVALID',
      'proxy returned text',
      404,
    );
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime);
    await expect(controller.requestTransition(input)).rejects.toMatchObject({
      code: 'HOST_MODULE_CONTROL_RESPONSE_INVALID',
    });
    await controller.dispose();
  });

  it('continues consuming later pending records after one transient failure', async () => {
    const fake = new ScriptedClient();
    const a = record('pending_approval', { transitionId: 'a' });
    const b = record('pending_approval', { transitionId: 'b' });
    fake.pending = [a, b];
    fake.record = undefined;
    const originalClaim = fake.claimTransition.bind(fake);
    vi.spyOn(fake, 'claimTransition').mockImplementation(async (id, hostId) => {
      if (id === 'a') {
        throw new HostModuleControlClientError('HOST_MODULE_CONTROL_UNAVAILABLE');
      }
      fake.record = b;
      return originalClaim(id, hostId);
    });
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime);
    const receipts = await controller.consumePendingTransitions();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      transitionId: 'a',
      outcome: 'reconciliation_required',
    });
    expect(fake.record).toMatchObject({ transitionId: 'a', status: 'approved' });
    await controller.dispose();
  });

  it('reconciles Go desired state into an empty runtime above the stored generation', async () => {
    const fake = new ScriptedClient();
    fake.desired = [
      {
        hostId: 'local',
        moduleId: DESCRIPTOR.id,
        version: DESCRIPTOR.version,
        state: 'active',
        generation: 8,
        transitionId: 'desired-transition',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime);
    const reconciled = await controller.reconcile();
    expect(reconciled.applied).toEqual([DESCRIPTOR.id]);
    expect(runtime.inspect(DESCRIPTOR.id)).toMatchObject({ state: 'active', generation: 9 });
    await controller.dispose();
  });

  it('bounds post-approval execution without allowing an ignored client signal to block the caller', async () => {
    const fake = new ScriptedClient();
    fake.record = record('approved');
    const originalClaim = fake.claimTransition.bind(fake);
    vi.spyOn(fake, 'claimTransition').mockImplementation(async (id, hostId) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return originalClaim(id, hostId);
    });
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime);
    await expect(
      controller.requestTransition(input, { executionTimeoutMs: 10 }),
    ).rejects.toMatchObject({ code: 'HOST_MODULE_OPERATION_TIMEOUT' });
    // Claiming is allowed to leave a reclaimable lease, but no local module
    // mutation or applied report may happen after the execution timeout.
    expect(runtime.inspect(DESCRIPTOR.id)).toBeUndefined();
    expect(fake.record.status).toBe('claimed');
    await controller.dispose();
  });
});

describe('host-module round-two contract, client and persistence regressions', () => {
  it('rejects non-string receipt enums without coercion', () => {
    const base = {
      schema: 'openslack.host_module_transition_receipt.v1',
      transitionId: 'transition-1',
      moduleId: DESCRIPTOR.id,
      version: DESCRIPTOR.version,
      action: 'activate',
      outcome: 'pending',
    };
    for (const bad of [
      { ...base, action: ['activate'] },
      { ...base, outcome: ['pending'] },
      {
        ...base,
        outcome: { toString: () => 'pending' },
      },
    ]) {
      expect(() => validateReceipt(bad)).toThrow(HostModuleError);
    }
  });

  it('validates URL suffixes, identities and timeout bounds in the control client', () => {
    const options = {
      baseUrl: 'http://127.0.0.1:18085',
      token: 'token',
      buildSha: 'a'.repeat(64),
      workspaceId: 'workspace.test',
      callerId: 'typescript:test',
      fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch,
    };
    expect(
      () => new HostModuleControlClient({ ...options, baseUrl: 'http://127.0.0.1:18085?' }),
    ).toThrow(/CONFIG|URL/);
    expect(
      () => new HostModuleControlClient({ ...options, baseUrl: 'http://127.0.0.1:18085#' }),
    ).toThrow(/CONFIG|URL/);
    for (const workspaceId of ['bad id', 'é', 'control\nchar']) {
      expect(() => new HostModuleControlClient({ ...options, workspaceId })).toThrow(
        /HOST_MODULE_CONTROL_CONFIG_INVALID/,
      );
    }
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
      expect(() => new HostModuleControlClient({ ...options, timeoutMs })).toThrow(
        /HOST_MODULE_CONTROL_CONFIG_INVALID/,
      );
    }
  });

  it('quarantines malformed intent files individually and keeps valid intents', async () => {
    const root = tempRoot();
    const store = new FileHostModuleStateStore({ rootDir: root });
    await store.writeIntent(input);
    const directory = join(root, '.openslack.local', 'host-runtime', 'intents');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'broken.json'), '{"transitionId":');
    const intents = await store.listIntents();
    expect(intents).toEqual([expect.objectContaining(input)]);
    const quarantine = join(root, '.openslack.local', 'host-runtime', 'quarantine');
    expect(readdirSync(quarantine).some((entry) => entry.startsWith('broken.json.'))).toBe(true);
    expect(readdirSync(directory)).toHaveLength(1);
  });

  it('recovers applied desired state before a removed catalog version is consulted', async () => {
    const root = tempRoot();
    const runtime = new HostRuntime();
    const store = new FileHostModuleStateStore({ rootDir: root });
    const registrationValue = registration();
    const original = new HostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registrationValue]),
      store,
      approvalPort: { authorize: async () => ({ approved: true }) },
    });
    await runtime.activate(registrationValue.module);

    // Simulate applied desired state plus a lost receipt, then remove the version.
    const writer = new HostModuleController({
      runtime,
      catalog: new HostModuleCatalog([]),
      store,
    });
    await store.writeDesiredState({
      schema: 'openslack.host_module_desired_state.v1',
      records: {
        [DESCRIPTOR.id]: {
          version: DESCRIPTOR.version,
          state: 'active',
          transitionId: input.transitionId,
          updatedAt: '2026-01-01T00:00:00.000Z',
          generation: 1,
        },
      },
    });
    const receipt = await writer.requestTransition(input);
    expect(receipt.outcome).toBe('applied');
    expect(receipt.generation).toBe(1);
    void original;
    await runtime.dispose();
  });

  it('keeps a pending intent on transient receipt I/O failure instead of quarantining it', async () => {
    const root = tempRoot();
    const backing = new FileHostModuleStateStore({ rootDir: root });
    await backing.writeIntent(input);
    let failRead = true;
    const store: HostModuleStateStore = {
      readDesiredState: () => backing.readDesiredState(),
      writeDesiredState: (state) => backing.writeDesiredState(state),
      readReceipt: async (transitionId) => {
        if (failRead && transitionId === input.transitionId) {
          failRead = false;
          throw new HostModuleError('HOST_MODULE_STATE_READ_FAILED');
        }
        return backing.readReceipt(transitionId);
      },
      writeReceipt: (receipt) => backing.writeReceipt(receipt),
      writeReceiptIfAbsent: (receipt) => backing.writeReceiptIfAbsent(receipt),
      readIntent: (transitionId) => backing.readIntent(transitionId),
      writeIntent: (request) => backing.writeIntent(request),
      writeIntentIfAbsent: (request) => backing.writeIntentIfAbsent(request),
      listIntents: () => backing.listIntents(),
      deleteIntent: (transitionId) => backing.deleteIntent(transitionId),
      quarantineIntent: vi.fn(async (transitionId, errorCode) => {
        await backing.quarantineIntent(transitionId, errorCode);
      }),
    };
    const runtime = new HostRuntime();
    const controller = new HostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      store,
      approvalPort: { authorize: async () => ({ approved: true }) },
    });
    await expect(controller.consumePendingIntents()).rejects.toMatchObject({
      code: 'HOST_MODULE_STATE_READ_FAILED',
    });
    expect(store.quarantineIntent).not.toHaveBeenCalled();
    expect(await backing.readIntent(input.transitionId)).toBeDefined();
    const replay = await controller.consumePendingIntents();
    expect(replay[0]?.outcome).toBe('applied');
    expect(await backing.readIntent(input.transitionId)).toBeUndefined();
    await runtime.dispose();
  });

  it('does not persist a terminal receipt when desired state itself cannot be read', async () => {
    const root = tempRoot();
    const backing = new FileHostModuleStateStore({ rootDir: root });
    let failDesired = true;
    const store: HostModuleStateStore = {
      readDesiredState: async () => {
        if (failDesired) {
          failDesired = false;
          throw new HostModuleError('HOST_MODULE_STATE_READ_FAILED');
        }
        return backing.readDesiredState();
      },
      writeDesiredState: (state) => backing.writeDesiredState(state),
      readReceipt: (transitionId) => backing.readReceipt(transitionId),
      writeReceipt: (receipt) => backing.writeReceipt(receipt),
      writeReceiptIfAbsent: (receipt) => backing.writeReceiptIfAbsent(receipt),
      readIntent: (transitionId) => backing.readIntent(transitionId),
      writeIntent: (request) => backing.writeIntent(request),
      writeIntentIfAbsent: (request) => backing.writeIntentIfAbsent(request),
      listIntents: () => backing.listIntents(),
      deleteIntent: (transitionId) => backing.deleteIntent(transitionId),
    };
    const runtime = new HostRuntime();
    const controller = new HostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      store,
      approvalPort: { authorize: async () => ({ approved: true }) },
    });
    await expect(controller.requestTransition(input)).rejects.toMatchObject({
      code: 'HOST_MODULE_STATE_READ_FAILED',
    });
    expect(await backing.readReceipt(input.transitionId)).toBeUndefined();
    expect((await controller.requestTransition(input)).outcome).toBe('applied');
    await runtime.dispose();
  });

  it('does not apply a queued local transition after its caller aborts', async () => {
    const root = tempRoot();
    const runtime = new HostRuntime();
    const store = new FileHostModuleStateStore({ rootDir: root });
    let releaseApproval: ((value: { approved: boolean }) => void) | undefined;
    let markApprovalCalled: (() => void) | undefined;
    const called = new Promise<void>((resolve) => {
      markApprovalCalled = resolve;
    });
    const controller = new HostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      store,
      approvalPort: {
        authorize: async () => {
          markApprovalCalled?.();
          return new Promise((resolve) => {
            releaseApproval = resolve;
          });
        },
      },
    });
    const first = controller.requestTransition(input);
    await called;
    const abort = new AbortController();
    const second = controller.requestTransition(
      { ...input, transitionId: 'transition-2' },
      { signal: abort.signal },
    );
    abort.abort();
    releaseApproval!({ approved: true });
    expect((await first).outcome).toBe('applied');
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(await store.readReceipt('transition-2')).toBeUndefined();
    expect(runtime.inspect(DESCRIPTOR.id)?.version).toBe(DESCRIPTOR.version);
    await runtime.dispose();
  });

  it('times out local execution promptly but finalizes the committed mutation in order', async () => {
    const root = tempRoot();
    const runtime = new HostRuntime();
    vi.spyOn(runtime, 'activate').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {
        id: DESCRIPTOR.id,
        version: DESCRIPTOR.version,
        generation: 1,
        state: 'active' as const,
        replaceable: true,
      };
    });
    const store = new FileHostModuleStateStore({ rootDir: root });
    const controller = new HostModuleController({
      runtime,
      catalog: new HostModuleCatalog([registration()]),
      store,
      approvalPort: { authorize: async () => ({ approved: true }) },
    });
    const started = Date.now();
    await expect(
      controller.requestTransition(input, { executionTimeoutMs: 10 }),
    ).rejects.toMatchObject({ code: 'HOST_MODULE_OPERATION_TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(55);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(await store.readReceipt(input.transitionId)).toMatchObject({
      outcome: 'applied',
      generation: 1,
    });
    await runtime.dispose();
  });

  it('reads durable intents in persisted write order with portable hashed paths', async () => {
    const root = tempRoot();
    const store = new FileHostModuleStateStore({ rootDir: root });
    const ids = ['z:first', 'a-second', 'CON', 'feature:activate'];
    for (const transitionId of ids) await store.writeIntent({ ...input, transitionId });
    expect((await store.listIntents()).map((entry) => entry.transitionId)).toEqual(ids);
    const names = readdirSync(join(root, '.openslack.local', 'host-runtime', 'intents'));
    expect(names).toHaveLength(4);
    expect(names.every((name) => /^[0-9a-f]{64}\.json$/u.test(name))).toBe(true);
  });

  it('quarantines an intent whose filename hash does not match its body identity', async () => {
    const root = tempRoot();
    const store = new FileHostModuleStateStore({ rootDir: root });
    await store.writeIntent(input);
    const intents = join(root, '.openslack.local', 'host-runtime', 'intents');
    const [file] = readdirSync(intents);
    const path = join(intents, file!);
    const envelope = JSON.parse(readFileSync(path, 'utf8')) as {
      request: { transitionId: string };
    };
    envelope.request.transitionId = 'different-transition';
    writeFileSync(path, JSON.stringify(envelope));
    expect(await store.listIntents()).toEqual([]);
    expect(readdirSync(intents)).toEqual([]);
    expect(readdirSync(join(root, '.openslack.local', 'host-runtime', 'quarantine'))).toHaveLength(
      1,
    );
  });

  it('keeps a pre-mutation timeout unclaimed and does not report a terminal failure', async () => {
    const fake = new ScriptedClient();
    fake.record = record('approved');
    vi.spyOn(fake, 'desiredState').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return [];
    });
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime);
    await expect(
      controller.requestTransition(input, { executionTimeoutMs: 10 }),
    ).rejects.toMatchObject({ code: 'HOST_MODULE_OPERATION_TIMEOUT' });
    expect(fake.claimCalls).toBe(0);
    expect(fake.record.status).toBe('approved');
    expect(runtime.inspect(DESCRIPTOR.id)).toBeUndefined();
    await controller.dispose();
  });

  it('returns authoritative applied before consulting a removed local catalog', async () => {
    const fake = new ScriptedClient();
    fake.record = record('applied', { outcome: 'applied', generation: 4 });
    const runtime = new HostRuntime();
    const controller = new RemoteHostModuleController({
      runtime,
      catalog: new HostModuleCatalog([]),
      client: fake as never,
      approvalPort: { authorize: async () => ({ approved: true }) },
    });
    expect(await controller.requestTransition(input)).toMatchObject({
      outcome: 'applied',
      generation: 4,
    });
    expect(fake.claimCalls).toBe(0);
    await controller.dispose();
  });

  it('fails an unknown deactivate instead of synthesizing applied from an empty runtime', async () => {
    const fake = new ScriptedClient();
    fake.record = record('approved', { action: 'deactivate' });
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime);
    const receipt = await controller.requestTransition({ ...input, action: 'deactivate' });
    expect(receipt).toMatchObject({ outcome: 'failed', errorCode: 'HOST_MODULE_NOT_ACTIVE' });
    expect(fake.record).toMatchObject({ status: 'failed', errorCode: 'HOST_MODULE_NOT_ACTIVE' });
    await controller.dispose();
  });

  it('refuses reconcile activation when the authority catalog descriptor drifted', async () => {
    const fake = new ScriptedClient();
    fake.desired = [
      {
        hostId: 'local',
        moduleId: DESCRIPTOR.id,
        version: DESCRIPTOR.version,
        state: 'active',
        generation: 2,
        transitionId: 'desired',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    vi.spyOn(fake, 'listCatalog').mockResolvedValue([
      { ...DESCRIPTOR, digest: `sha256:${'c'.repeat(64)}` } as never,
    ]);
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime);
    const result = await controller.reconcile();
    expect(result.reconciliationRequired).toEqual([
      { moduleId: DESCRIPTOR.id, errorCode: 'HOST_MODULE_CATALOG_MISMATCH' },
    ]);
    expect(runtime.inspect(DESCRIPTOR.id)).toBeUndefined();
    await controller.dispose();
  });

  it('widens the claim lease to cover the admitted execution budget', async () => {
    const fake = new ScriptedClient();
    fake.record = record('approved');
    const runtime = new HostRuntime();
    const controller = remote(fake, runtime);
    expect(
      (await controller.requestTransition(input, { executionTimeoutMs: 120_000 })).outcome,
    ).toBe('applied');
    expect(fake.lastLeaseSeconds).toBe(150);
    await controller.dispose();
  });
});
