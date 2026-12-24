import { describe, expect, it } from 'vitest';
import {
  compileWorkflowSpec,
  getWorkflowCapabilityDefinition,
  invokeWorkflowCapability,
  validateWorkflowSpec,
  type WorkflowHostModulePort,
} from '../index.js';
import { createRuntime } from '../runtime.js';

function hostModuleSpec() {
  return {
    schema: 'openslack.workflow_spec.v1',
    id: 'workflow-host-module-test',
    version: '0.1.0',
    description: 'Inspect and transition a trusted host module.',
    phases: [{ id: 'main', title: 'Main', detail: 'Adjust one trusted host feature.' }],
    inputs: {},
    nodes: [
      {
        id: 'inspect',
        kind: 'tool',
        phase: 'main',
        config: {
          capability: 'openslack.host_module.inspect',
          input: { moduleId: { kind: 'literal', value: 'test.feature' } },
        },
      },
      {
        id: 'transition',
        kind: 'tool',
        phase: 'main',
        needs: ['inspect'],
        config: {
          capability: 'openslack.host_module.transition',
          input: {
            transitionId: { kind: 'literal', value: 'transition-1' },
            moduleId: { kind: 'literal', value: 'test.feature' },
            version: { kind: 'literal', value: '1.0.0' },
            action: { kind: 'literal', value: 'activate' },
            reason: { kind: 'literal', value: 'workflow requested feature' },
          },
        },
      },
      {
        id: 'output',
        kind: 'aggregate',
        phase: 'main',
        needs: ['inspect', 'transition'],
        config: {
          fields: {
            inspection: { kind: 'node', nodeId: 'inspect' },
            receipt: { kind: 'node', nodeId: 'transition' },
          },
        },
      },
    ],
  };
}

describe('workflow host-module capabilities', () => {
  it('registers an effectful transition capability and derives trusted policy', () => {
    const transition = getWorkflowCapabilityDefinition('openslack.host_module.transition');
    expect(transition).toMatchObject({
      readOnly: false,
      supportsDryRun: false,
      idempotency: 'required',
      risk: 'medium',
      effects: ['host_module.transition'],
    });
    const validation = validateWorkflowSpec(hostModuleSpec());
    expect(validation.ok).toBe(true);
    expect(validation.derived).toMatchObject({
      risk: 'medium',
      sideEffects: ['host_module.transition'],
      trustRequirement: 'trusted',
      permissions: { openslack: ['host_module:inspect', 'host_module:transition'] },
    });
    const compiled = compileWorkflowSpec(hostModuleSpec());
    expect(compiled.meta.sideEffects).toEqual(['host_module.transition']);
    expect(compiled.meta.risk).toBe('medium');
  });

  it('invokes transition through the host port and executes inspect in dry-run', async () => {
    const compiled = compileWorkflowSpec(hostModuleSpec());
    const calls: unknown[] = [];
    const hostModules: WorkflowHostModulePort = {
      async inspectModule(input) {
        calls.push(['inspect', input]);
        return { moduleId: input.moduleId };
      },
      async requestTransition(request) {
        calls.push(['transition', request]);
        return {
          schema: 'openslack.host_module_transition_receipt.v1',
          transitionId: request.transitionId,
          moduleId: request.moduleId,
          version: request.version,
          action: request.action,
          outcome: 'applied',
        };
      },
    };
    const transitionResult = await invokeWorkflowCapability(
      {
        capabilityId: 'openslack.host_module.transition',
        input: {
          transitionId: 'transition-1',
          moduleId: 'test.feature',
          version: '1.0.0',
          action: 'activate',
          reason: 'workflow requested feature',
        },
      },
      {
        rootDir: process.cwd(),
        runId: 'run-host-module-test',
        mode: 'execute',
        prmsClassify: async () => ({}),
        taskPreview: async () => ({}),
        hostModuleTransition: (request) => hostModules.requestTransition(request),
        hostModuleInspect: (request) =>
          hostModules.inspectModule({
            moduleId: String(request.moduleId),
            ...(typeof request.version === 'string' ? { version: request.version } : {}),
          }),
      },
    );
    expect(transitionResult).toMatchObject({
      outcome: 'applied',
      transitionId: 'transition-1',
    });
    expect(calls).toEqual([
      [
        'transition',
        {
          transitionId: 'transition-1',
          moduleId: 'test.feature',
          version: '1.0.0',
          action: 'activate',
          reason: 'workflow requested feature',
          workflowRunId: 'run-host-module-test',
        },
      ],
    ]);

    calls.length = 0;
    const runtime = createRuntime({
      runId: 'run-host-module-inspect',
      mode: 'dry-run',
      manifest: compiled.meta,
      args: {},
      permissions: {
        declared: compiled.meta.permissions ?? {},
        granted: compiled.meta.permissions ?? {},
        trustLevel: 'trusted',
      },
      hostModules,
    });
    expect(
      await runtime.tool!('openslack.host_module.inspect', { moduleId: 'test.feature' }),
    ).toEqual({ moduleId: 'test.feature' });
    expect(calls).toEqual([['inspect', { moduleId: 'test.feature' }]]);
  });

  it('fails closed before invoking host transition without authenticated effect authority', async () => {
    const compiled = compileWorkflowSpec(hostModuleSpec());
    const calls: unknown[] = [];
    const hostModules: WorkflowHostModulePort = {
      inspectModule: async (input) => ({ moduleId: input.moduleId }),
      requestTransition: async (request) => {
        calls.push(request);
        return { outcome: 'applied' };
      },
    };
    const runtime = createRuntime({
      runId: 'run-host-module-no-authority',
      mode: 'execute',
      manifest: compiled.meta,
      args: {},
      permissions: {
        declared: compiled.meta.permissions ?? {},
        granted: compiled.meta.permissions ?? {},
        trustLevel: 'trusted',
      },
      hostModules,
      onConfirm: async () => true,
    });
    await expect(
      runtime.tool!('openslack.host_module.transition', {
        transitionId: 'transition-1',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
      }),
    ).rejects.toThrow(/requires the authenticated TypeScript authorization path/);
    expect(calls).toEqual([]);
  });

  it('denies effectful transitions in dry-run and untrusted contexts', async () => {
    const compiled = compileWorkflowSpec(hostModuleSpec());
    const calls: unknown[] = [];
    const hostModules: WorkflowHostModulePort = {
      async inspectModule(input) {
        return { moduleId: input.moduleId };
      },
      async requestTransition(request) {
        calls.push(request);
        throw new Error('must not be called');
      },
    };
    const dryRuntime = createRuntime({
      runId: 'run-host-module-dry',
      mode: 'dry-run',
      manifest: compiled.meta,
      args: {},
      permissions: {
        declared: compiled.meta.permissions ?? {},
        granted: compiled.meta.permissions ?? {},
        trustLevel: 'trusted',
      },
      hostModules,
    });
    await expect(
      dryRuntime.tool!('openslack.host_module.transition', {
        transitionId: 'transition-1',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
      }),
    ).rejects.toThrow(/WORKFLOW_CAPABILITY_WRITE_DISABLED|WORKFLOW_CAPABILITY_DRY_RUN_DENIED/);
    expect(calls).toEqual([]);

    const untrustedRuntime = createRuntime({
      runId: 'run-host-module-untrusted',
      mode: 'execute',
      manifest: compiled.meta,
      args: {},
      permissions: {
        declared: compiled.meta.permissions ?? {},
        granted: compiled.meta.permissions ?? {},
        trustLevel: 'untrusted',
      },
      hostModules,
      onConfirm: async () => true,
    });
    await expect(
      untrustedRuntime.tool!('openslack.host_module.transition', {
        transitionId: 'transition-1',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
      }),
    ).rejects.toThrow(/WORKFLOW_CAPABILITY_PERMISSION_DENIED/);
    expect(calls).toEqual([]);
  });

  it('rejects request fields outside the closed transition schema', async () => {
    await expect(
      invokeWorkflowCapability(
        {
          capabilityId: 'openslack.host_module.transition',
          input: {
            transitionId: 'transition-1',
            moduleId: 'test.feature',
            version: '1.0.0',
            action: 'activate',
            path: './module.js',
          },
        },
        {
          rootDir: process.cwd(),
          runId: 'run-host-module-fields',
          mode: 'execute',
          prmsClassify: async () => ({}),
          taskPreview: async () => ({}),
          hostModuleTransition: async () => ({ outcome: 'applied' }),
        },
      ),
    ).rejects.toThrow(/WORKFLOW_CAPABILITY_INPUT_INVALID/);
  });
});
