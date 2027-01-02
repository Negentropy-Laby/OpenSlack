import { describe, expect, it, vi } from 'vitest';
import {
  compileWorkflowSpec,
  getWorkflowCapabilityDefinition,
  invokeWorkflowCapability,
  validateWorkflowSpec,
  type WorkflowHostModulePort,
} from '../index.js';
import { createRuntime } from '../runtime.js';
import { prepareHostModuleTransitionRequest } from '../workflow-capability.js';
import { firstJsonSchemaIssueIsolated } from '../workflow-json-schema-isolated.js';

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
    ],
  };
}

describe('workflow host-module capabilities', () => {
  it('registers a three-segment effect and derives trusted workflow policy', () => {
    const transition = getWorkflowCapabilityDefinition('openslack.host_module.transition');
    expect(transition).toMatchObject({
      readOnly: false,
      supportsDryRun: false,
      effects: ['openslack.host_module.transition'],
      timeoutMs: 120_000,
    });
    const validation = validateWorkflowSpec(hostModuleSpec());
    expect(validation.ok).toBe(true);
    expect(validation.derived).toMatchObject({
      risk: 'medium',
      sideEffects: ['openslack.host_module.transition'],
      trustRequirement: 'trusted',
    });
    const compiled = compileWorkflowSpec(hostModuleSpec());
    expect(compiled.meta.sideEffects).toEqual(['openslack.host_module.transition']);
  });

  it('counts isolated worker schema lengths by Unicode code point', async () => {
    const schema = { type: 'string', minLength: 2, maxLength: 3 };
    expect(await firstJsonSchemaIssueIsolated(schema, '😀😀')).toBeUndefined();
    expect(await firstJsonSchemaIssueIsolated(schema, '😀')).toBeDefined();
    expect(await firstJsonSchemaIssueIsolated(schema, '😀😀😀😀')).toBeDefined();
  });

  it('denies direct execution of effectful capability helpers', async () => {
    const requestTransition = vi.fn();
    await expect(
      invokeWorkflowCapability(
        {
          capabilityId: 'openslack.host_module.transition',
          input: {
            transitionId: 'transition-1',
            moduleId: 'test.feature',
            version: '1.0.0',
            action: 'activate',
          },
        },
        {
          rootDir: process.cwd(),
          runId: 'run-host-module-direct',
          mode: 'execute',
          prmsClassify: async () => ({}),
          taskPreview: async () => ({}),
        },
      ),
    ).rejects.toThrow(/WORKFLOW_CAPABILITY_WRITE_DISABLED/);
    expect(requestTransition).not.toHaveBeenCalled();
  });

  it('prepares full requests and rejects schema-admissible invalid identity before effects', () => {
    expect(
      prepareHostModuleTransitionRequest(
        {
          transitionId: 'transition-1',
          moduleId: 'test.feature',
          version: '1.0.0',
          action: 'activate',
          reason: 'line one\nline two',
        },
        'run-1',
      ),
    ).toEqual({
      transitionId: 'transition-1',
      moduleId: 'test.feature',
      version: '1.0.0',
      action: 'activate',
      reason: 'line one\nline two',
      workflowRunId: 'run-1',
    });
    const emojiReason = '😀'.repeat(300);
    expect(
      prepareHostModuleTransitionRequest(
        {
          transitionId: 'transition-emoji',
          moduleId: 'test.feature',
          version: '1.0.0',
          action: 'activate',
          reason: emojiReason,
        },
        'run-1',
      ).reason,
    ).toBe(emojiReason);
    for (const badRunId of [
      '',
      'run\nline',
      'x'.repeat(161),
      `bad${String.fromCharCode(0xd800)}`,
    ]) {
      expect(() =>
        prepareHostModuleTransitionRequest(
          {
            transitionId: 'transition-1',
            moduleId: 'test.feature',
            version: '1.0.0',
            action: 'activate',
          },
          badRunId,
        ),
      ).toThrow(/WORKFLOW_CAPABILITY_INPUT_INVALID/);
    }
    expect(() =>
      prepareHostModuleTransitionRequest(
        {
          transitionId: 'transition-1',
          moduleId: 'test.feature',
          version: '1.0.0',
          action: 'activate',
          reason: `bad${String.fromCharCode(0xd800)}`,
        },
        'run-1',
      ),
    ).toThrow(/WORKFLOW_CAPABILITY_INPUT_INVALID/);
    for (const invalid of [
      {
        transitionId: 'pending',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
      },
      {
        transitionId: 'a/b',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
      },
      {
        transitionId: 'transition-1',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
        reason: '',
      },
    ]) {
      expect(() => prepareHostModuleTransitionRequest(invalid, 'run-1')).toThrow(
        /WORKFLOW_CAPABILITY_INPUT_INVALID/,
      );
    }
  });

  it('rejects invalid tool timeout and expired deadline before consuming effect authority', async () => {
    const compiled = compileWorkflowSpec(hostModuleSpec());
    const runtime = createRuntime({
      runId: 'run-host-module-timeout',
      mode: 'execute',
      manifest: compiled.meta,
      args: {},
      permissions: {
        declared: compiled.meta.permissions ?? {},
        granted: compiled.meta.permissions ?? {},
        trustLevel: 'trusted',
      },
      hostModules: {
        inspectModule: async () => ({}),
        requestTransition: async () => ({}),
      },
    });
    await expect(
      runtime.tool!(
        'openslack.host_module.transition',
        {
          transitionId: 'transition-1',
          moduleId: 'test.feature',
          version: '1.0.0',
          action: 'activate',
        },
        { timeoutMs: 0 },
      ),
    ).rejects.toThrow(/WORKFLOW_CAPABILITY_TIMEOUT_INVALID/);
    const expired = createRuntime({
      runId: 'run-host-module-expired',
      mode: 'execute',
      manifest: compiled.meta,
      args: {},
      deadlineAtMs: Date.now() - 1,
      permissions: {
        declared: compiled.meta.permissions ?? {},
        granted: compiled.meta.permissions ?? {},
        trustLevel: 'trusted',
      },
      hostModules: {
        inspectModule: async () => ({}),
        requestTransition: async () => ({}),
      },
    });
    await expect(
      expired.tool!('openslack.host_module.transition', {
        transitionId: 'transition-1',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
      }),
    ).rejects.toThrow(/WORKFLOW_CAPABILITY_TIMEOUT/);
  });

  it('fails closed without effect authority and validates before confirmation', async () => {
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
    const confirm = vi.fn(async () => true);
    const invalidRuntime = createRuntime({
      runId: 'run-host-module-invalid',
      mode: 'execute',
      manifest: compiled.meta,
      args: {},
      permissions: {
        declared: compiled.meta.permissions ?? {},
        granted: compiled.meta.permissions ?? {},
        trustLevel: 'trusted',
      },
      hostModules,
      onConfirm: confirm,
    });
    await expect(
      invalidRuntime.tool!('openslack.host_module.transition', {
        transitionId: 'a/b',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
      }),
    ).rejects.toThrow(/WORKFLOW_CAPABILITY_INPUT_INVALID/);
    expect(confirm).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('executes inspect in dry-run and denies transition modes', async () => {
    const compiled = compileWorkflowSpec(hostModuleSpec());
    const hostModules: WorkflowHostModulePort = {
      inspectModule: async (input) => ({ moduleId: input.moduleId }),
      requestTransition: async () => {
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
    expect(
      await dryRuntime.tool!('openslack.host_module.inspect', { moduleId: 'test.feature' }),
    ).toEqual({ moduleId: 'test.feature' });
    await expect(
      dryRuntime.tool!('openslack.host_module.transition', {
        transitionId: 'transition-1',
        moduleId: 'test.feature',
        version: '1.0.0',
        action: 'activate',
      }),
    ).rejects.toThrow(/WORKFLOW_CAPABILITY_WRITE_DISABLED/);
  });
});
