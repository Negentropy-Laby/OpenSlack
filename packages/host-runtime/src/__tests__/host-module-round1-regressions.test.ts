import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DurableHostModuleTransitionPort,
  FileHostModuleStateStore,
  HostModuleCatalog,
  HostModuleController,
  HostRuntime,
  createReceipt,
  normalizeTransitionRequest,
  sameTransition,
  validateDesiredState,
} from '../index.js';

const roots: string[] = [];
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openslack-host-module-round1-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('host-module round-one security regressions', () => {
  it('keeps runtime generations monotonic across deactivate and reactivate', async () => {
    const runtime = new HostRuntime();
    const module = (version: string) => ({
      id: 'test.generation',
      version,
      replaceable: true,
      definition: () => undefined,
    });
    const first = await runtime.activate(module('1.0.0'));
    const replaced = await runtime.replace('test.generation', module('1.1.0'));
    expect(replaced.outcome).toBe('replaced');
    if (replaced.outcome !== 'replaced') return;
    const deactivated = await runtime.deactivate('test.generation');
    const reactivated = await runtime.activate(module('1.0.0'));
    expect(first.generation).toBe(1);
    expect(replaced.module.generation).toBe(2);
    expect(deactivated.generation).toBe(3);
    expect(reactivated.generation).toBe(4);
    await runtime.dispose();
  });

  it('reserves pending and bounds version lengths in the shared contract', () => {
    expect(() =>
      normalizeTransitionRequest({
        transitionId: 'pending',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
      }),
    ).toThrow(/HOST_MODULE_REQUEST_INVALID/);
    expect(() =>
      normalizeTransitionRequest({
        transitionId: 'transition-1',
        moduleId: 'test.feature',
        version: `1.0.0+${'a'.repeat(75)}`,
        action: 'activate',
      }),
    ).toThrow(/HOST_MODULE_REQUEST_INVALID/);
    const base = normalizeTransitionRequest({
      transitionId: 'transition-1',
      moduleId: 'test.feature',
      version: '1.0.0',
      action: 'activate',
      workflowRunId: 'run-1',
    });
    expect(sameTransition(base, createReceipt(base, 'applied'))).toBe(true);
    expect(
      sameTransition(
        normalizeTransitionRequest({ ...base, workflowRunId: 'run-2' }),
        createReceipt(base, 'applied'),
      ),
    ).toBe(false);
    expect(
      sameTransition(
        normalizeTransitionRequest({ ...base, reason: 'different reason' }),
        createReceipt(base, 'applied'),
      ),
    ).toBe(false);
    const desired = validateDesiredState({
      schema: 'openslack.host_module_desired_state.v1',
      records: {
        constructor: {
          version: '1.0.0',
          state: 'active',
          transitionId: 'transition-1',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    expect(Object.hasOwn(desired.records, 'constructor')).toBe(true);
    expect(desired.records['constructor']?.version).toBe('1.0.0');
  });

  it('does not overwrite a concurrently committed terminal receipt with pending', async () => {
    const store = new FileHostModuleStateStore({ rootDir: tempRoot() });
    const request = normalizeTransitionRequest({
      transitionId: 'race-1',
      moduleId: 'test.feature',
      version: '1.0.0',
      action: 'activate',
    });
    await store.writeIntentIfAbsent(request);
    const applied = createReceipt(request, 'applied', { generation: 1, observedState: 'active' });
    await store.writeReceipt(applied);
    const reservation = await store.writeReceiptIfAbsent(createReceipt(request, 'pending'));
    expect(reservation.created).toBe(false);
    expect(reservation.receipt.outcome).toBe('applied');
    const port = new DurableHostModuleTransitionPort({ store });
    expect((await port.requestTransition(request)).outcome).toBe('applied');
    expect((await store.readReceipt('race-1'))?.outcome).toBe('applied');
  });

  it('rejects deactivation of a different active version without calling approval', async () => {
    const store = new FileHostModuleStateStore({ rootDir: tempRoot() });
    const runtime = new HostRuntime();
    const definition = () => undefined;
    const catalog = new HostModuleCatalog([
      {
        descriptor: {
          id: 'test.versioned',
          version: '1.0.0',
          description: 'Version one',
          digest: `sha256:${'a'.repeat(64)}`,
          replaceable: true,
          requiresApproval: true,
          requiredCapabilities: [],
          effects: [],
          risk: 'high',
        },
        module: { id: 'test.versioned', version: '1.0.0', definition, replaceable: true },
      },
      {
        descriptor: {
          id: 'test.versioned',
          version: '2.0.0',
          description: 'Version two',
          digest: `sha256:${'b'.repeat(64)}`,
          replaceable: true,
          requiresApproval: false,
          requiredCapabilities: [],
          effects: [],
          risk: 'low',
        },
        module: { id: 'test.versioned', version: '2.0.0', definition, replaceable: true },
      },
    ]);
    await runtime.activate({ id: 'test.versioned', version: '1.0.0', definition });
    const authorize = vi.fn(async () => ({ approved: true }));
    const controller = new HostModuleController({
      runtime,
      catalog,
      store,
      approvalPort: { authorize },
    });
    const receipt = await controller.requestTransition({
      transitionId: 'deactivate-wrong',
      moduleId: 'test.versioned',
      version: '2.0.0',
      action: 'deactivate',
    });
    expect(receipt).toMatchObject({
      outcome: 'rejected',
      errorCode: 'HOST_MODULE_VERSION_MISMATCH',
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(runtime.inspect('test.versioned')?.version).toBe('1.0.0');
    await runtime.dispose();
  });

  it('reconciles inactive desired state even when the catalog no longer has that version', async () => {
    const store = new FileHostModuleStateStore({ rootDir: tempRoot() });
    const runtime = new HostRuntime();
    await runtime.activate({
      id: 'test.retired',
      version: '1.0.0',
      definition: () => undefined,
    });
    await store.writeDesiredState({
      schema: 'openslack.host_module_desired_state.v1',
      records: {
        'test.retired': {
          version: '1.0.0',
          state: 'inactive',
          transitionId: 'retire-1',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    const controller = new HostModuleController({
      runtime,
      catalog: new HostModuleCatalog([]),
      store,
      approvalPort: { authorize: async () => ({ approved: true }) },
    });
    const result = await controller.reconcile();
    expect(result.applied).toEqual(['test.retired']);
    expect(result.reconciliationRequired).toEqual([]);
    expect(runtime.inspect('test.retired')).toBeUndefined();
    await runtime.dispose();
  });
});
