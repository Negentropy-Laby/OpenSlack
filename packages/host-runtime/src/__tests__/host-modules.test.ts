import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DurableHostModuleTransitionPort,
  FileHostModuleStateStore,
  HostModuleCatalog,
  HostModuleController,
  HostRuntime,
  type HostModuleApprovalPort,
  type HostModuleDescriptor,
  type HostModuleRegistration,
  type HostModuleTransitionRequest,
} from '../index.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openslack-host-modules-'));
  roots.push(root);
  return root;
}

function descriptor(overrides: Partial<HostModuleDescriptor> = {}): HostModuleDescriptor {
  return {
    id: 'test.feature',
    version: '1.0.0',
    description: 'Test feature module',
    digest: DIGEST,
    replaceable: true,
    requiresApproval: true,
    requiredCapabilities: ['test.capability'],
    effects: ['host_module.transition'],
    risk: 'medium',
    ...overrides,
  };
}

function registration(
  overrides: Partial<HostModuleDescriptor> = {},
  definition: () => void = () => {},
): HostModuleRegistration {
  const value = descriptor(overrides);
  return {
    descriptor: value,
    module: {
      id: value.id,
      version: value.version,
      replaceable: value.replaceable,
      definition,
    },
  };
}

function request(
  overrides: Partial<HostModuleTransitionRequest> = {},
): HostModuleTransitionRequest {
  return {
    transitionId: 'transition-1',
    moduleId: 'test.feature',
    version: '1.0.0',
    action: 'activate',
    workflowRunId: 'run-1',
    workflowStepId: 'step-1',
    ...overrides,
  };
}

function createController(
  root: string,
  entries: readonly HostModuleRegistration[],
  approved = true,
): {
  controller: HostModuleController;
  runtime: HostRuntime;
  audit: unknown[];
  catalog: HostModuleCatalog;
  store: FileHostModuleStateStore;
} {
  const runtime = new HostRuntime();
  const audit: unknown[] = [];
  const catalog = new HostModuleCatalog(entries);
  const store = new FileHostModuleStateStore({ rootDir: root });
  const approvalPort: HostModuleApprovalPort = {
    async authorize() {
      return { approved };
    },
  };
  const controller = new HostModuleController({
    runtime,
    catalog,
    store,
    approvalPort,
    audit: {
      record(event) {
        audit.push(event);
      },
    },
    clock: () => new Date('2026-01-01T00:00:00.000Z'),
  });
  return { controller, runtime, audit, catalog, store };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('HostModuleCatalog', () => {
  it('registers immutable descriptors and resolves exact versions without exposing definitions', () => {
    const catalog = new HostModuleCatalog([registration()]);
    expect(catalog.list()).toEqual([descriptor()]);
    expect(catalog.getDescriptor('test.feature', '1.0.0')).toEqual(descriptor());
    expect(catalog.resolve('test.feature', '1.0.0')?.module.id).toBe('test.feature');
    expect(JSON.stringify(catalog.list())).not.toContain('definition');
    expect(() => catalog.register(registration())).toThrow(/Duplicate module/);
    expect(() => catalog.register(registration({ id: 'other.feature' }))).not.toThrow();
    expect(
      () =>
        new HostModuleCatalog([
          {
            ...registration(),
            module: { ...registration().module, id: 'different.id' },
          },
        ]),
    ).toThrow(/Registration module identity/);
  });
});

describe('HostModuleController', () => {
  it('denies transitions without an approval port', async () => {
    const root = tempRoot();
    const runtime = new HostRuntime();
    const catalog = new HostModuleCatalog([registration()]);
    const store = new FileHostModuleStateStore({ rootDir: root });
    const controller = new HostModuleController({ runtime, catalog, store });
    const receipt = await controller.requestTransition(request());
    expect(receipt.outcome).toBe('rejected');
    expect(receipt.errorCode).toBe('HOST_MODULE_APPROVAL_UNAVAILABLE');
    expect(await store.readDesiredState()).toBeUndefined();
    expect(runtime.inspect('test.feature')).toBeUndefined();
  });

  it('applies approved transitions, persists state, and is idempotent by transitionId', async () => {
    const root = tempRoot();
    const { controller, runtime, audit, store } = createController(root, [registration()]);
    const first = await controller.requestTransition(request());
    expect(first).toMatchObject({
      outcome: 'applied',
      generation: 1,
      observedState: 'active',
      workflowRunId: 'run-1',
      workflowStepId: 'step-1',
    });
    expect(runtime.inspect('test.feature')).toMatchObject({ state: 'active', generation: 1 });
    expect(audit).toHaveLength(1);
    expect(await store.readDesiredState()).toMatchObject({
      records: {
        'test.feature': { version: '1.0.0', state: 'active', transitionId: 'transition-1' },
      },
    });
    const duplicate = await controller.requestTransition(request());
    expect(duplicate).toEqual(first);
    expect(audit).toHaveLength(1);
    await expect(
      controller.requestTransition(
        request({ moduleId: 'test.other', transitionId: 'transition-1' }),
      ),
    ).rejects.toMatchObject({ code: 'HOST_MODULE_TRANSITION_CONFLICT' });
    await controller.dispose();
  });

  it('rejects invalid transitions and non-replaceable or inactive modules', async () => {
    const root = tempRoot();
    const { controller, runtime, store } = createController(root, [
      registration(),
      registration({ id: 'test.fixed', version: '1.0.0', replaceable: false }),
    ]);
    expect(
      (
        await controller.requestTransition(
          request({ transitionId: 'missing-module', moduleId: 'missing.module' }),
        )
      ).errorCode,
    ).toBe('HOST_MODULE_NOT_FOUND');
    expect(
      (
        await controller.requestTransition(
          request({
            transitionId: 'replace-inactive',
            moduleId: 'test.feature',
            action: 'replace',
          }),
        )
      ).errorCode,
    ).toBe('HOST_MODULE_NOT_ACTIVE');
    await controller.requestTransition(
      request({ moduleId: 'test.fixed', transitionId: 'fixed-activate' }),
    );
    expect(
      (
        await controller.requestTransition(
          request({ moduleId: 'test.fixed', transitionId: 'fixed-replace', action: 'replace' }),
        )
      ).errorCode,
    ).toBe('HOST_MODULE_NOT_REPLACEABLE');
    await controller.requestTransition(request());
    expect(
      (await controller.requestTransition(request({ transitionId: 'activate-again' }))).errorCode,
    ).toBe('HOST_MODULE_ALREADY_ACTIVE');
    await expect(
      controller.requestTransition(request({ transitionId: 'bad/id' })),
    ).rejects.toMatchObject({ code: 'HOST_MODULE_REQUEST_INVALID' });
    await expect(
      controller.requestTransition({
        ...request({ transitionId: 'bad-field' }),
        path: './x.js',
      } as never),
    ).rejects.toMatchObject({ code: 'HOST_MODULE_REQUEST_INVALID' });
    expect(await store.readDesiredState()).toBeDefined();
    expect(runtime.inspect('test.feature')).toBeDefined();
    await controller.dispose();
  });

  it('replace updates desired state and deactivate removes the active module', async () => {
    const root = tempRoot();
    const { controller, runtime, store } = createController(root, [
      registration(),
      registration({ version: '2.0.0' }),
    ]);
    await controller.requestTransition(request());
    const replaced = await controller.requestTransition(
      request({ transitionId: 'replace-1', version: '2.0.0', action: 'replace' }),
    );
    expect(replaced).toMatchObject({ outcome: 'applied', generation: 2, version: '2.0.0' });
    expect(runtime.inspect('test.feature')).toMatchObject({ version: '2.0.0', state: 'active' });
    const deactivated = await controller.requestTransition(
      request({ transitionId: 'deactivate-1', version: '2.0.0', action: 'deactivate' }),
    );
    expect(deactivated.outcome).toBe('applied');
    expect(runtime.inspect('test.feature')).toBeUndefined();
    expect((await store.readDesiredState())?.records['test.feature']).toMatchObject({
      state: 'inactive',
      version: '2.0.0',
    });
    await controller.dispose();
  });

  it('reconciles desired state after restart and reports missing modules', async () => {
    const root = tempRoot();
    const first = createController(root, [registration()]);
    await first.controller.requestTransition(request());
    await first.controller.dispose();

    const second = createController(root, [registration()]);
    const reconciled = await second.controller.reconcile();
    expect(reconciled).toEqual({
      applied: ['test.feature'],
      unchanged: [],
      reconciliationRequired: [],
    });
    expect(second.runtime.inspect('test.feature')).toMatchObject({ state: 'active' });
    await second.controller.dispose();

    const third = createController(root, []);
    const missing = await third.controller.reconcile();
    expect(missing.reconciliationRequired).toEqual([
      { moduleId: 'test.feature', errorCode: 'HOST_MODULE_NOT_FOUND' },
    ]);
    await third.controller.dispose();
  });

  it('inspects modules without leaking module definitions', async () => {
    const root = tempRoot();
    const { controller } = createController(root, [registration()], true);
    const modules = await controller.listModules();
    expect(modules).toEqual([descriptor()]);
    expect(JSON.stringify(modules)).not.toContain('function');
    const inspection = await controller.inspectModule('test.feature');
    expect(inspection.descriptor?.id).toBe('test.feature');
    expect(inspection.active).toBeUndefined();
    await controller.dispose();
  });

  it('consumes pending intents from the durable store', async () => {
    const root = tempRoot();
    const { controller, store, runtime } = createController(root, [registration()]);
    await store.writeIntent(request({ transitionId: 'intent-1' }));
    expect(await store.listIntents()).toHaveLength(1);
    const receipts = await controller.consumePendingIntents();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ transitionId: 'intent-1', outcome: 'applied' });
    expect(runtime.inspect('test.feature')).toMatchObject({ state: 'active' });
    await controller.dispose();
  });

  it('rejects corrupt state files and unsafe transition ids', async () => {
    const root = tempRoot();
    const store = new FileHostModuleStateStore({ rootDir: root });
    mkdirSync(store.root, { recursive: true });
    writeFileSync(store.statePath, '{"schema":"bad"', 'utf8');
    await expect(store.readDesiredState()).rejects.toMatchObject({
      code: 'HOST_MODULE_STATE_INVALID',
    });
    await expect(store.readReceipt('../escape')).rejects.toMatchObject({
      code: 'HOST_MODULE_TRANSITION_ID_INVALID',
    });
  });

  it('bridges worker intents to the host controller and exposes applied receipts', async () => {
    const root = tempRoot();
    const workerStore = new FileHostModuleStateStore({ rootDir: root });
    const durablePort = new DurableHostModuleTransitionPort({ store: workerStore });
    const pending = await durablePort.requestTransition(request({ transitionId: 'durable-1' }));
    expect(pending.outcome).toBe('pending');
    const host = createController(root, [registration()]);
    const receipts = await host.controller.consumePendingIntents();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ transitionId: 'durable-1', outcome: 'applied' });
    expect(
      await durablePort.requestTransition(request({ transitionId: 'durable-1' })),
    ).toMatchObject({
      outcome: 'applied',
    });
    expect(await durablePort.inspectModule({ moduleId: 'test.feature' })).toMatchObject({
      moduleId: 'test.feature',
      desired: { state: 'active', version: '1.0.0' },
    });
    await host.controller.dispose();
  });
});
