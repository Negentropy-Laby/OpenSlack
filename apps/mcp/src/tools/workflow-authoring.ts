import {
  createOpenSlackMcpResult,
  type OpenSlackMcpResult,
  type OpenSlackWorkflowAuthoringToolName,
} from '@openslack/mcp-adapter';
import { WorkflowAuthoringService } from '@openslack/workflows';
import type { OpenSlackMcpContext } from '../context.js';

function stringField(input: Readonly<Record<string, unknown>>, name: string): string {
  const value = input[name];
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string.`);
  return value;
}

function optionalStringField(
  input: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = input[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string.`);
  return value;
}

function integerField(input: Readonly<Record<string, unknown>>, name: string): number {
  const value = input[name];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return value;
}

function objectField(
  input: Readonly<Record<string, unknown>>,
  name: string,
): Record<string, unknown> {
  const value = input[name];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function optionalObjectField(
  input: Readonly<Record<string, unknown>>,
  name: string,
): Record<string, unknown> | undefined {
  const value = input[name];
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object.`);
  }
  return value as Record<string, unknown>;
}

export async function callWorkflowAuthoringTool(
  context: OpenSlackMcpContext,
  name: OpenSlackWorkflowAuthoringToolName,
  input: Readonly<Record<string, unknown>>,
  invocation?: { readonly signal: AbortSignal; readonly deadlineAt: string },
): Promise<OpenSlackMcpResult> {
  const principal = context.workflowAuthoringPrincipal;
  if (!principal) throw new Error('WORKFLOW_AUTHORING_PROFILE_REQUIRED');
  const service = new WorkflowAuthoringService({
    rootDir: context.workspaceRoot,
    ...(context.workflowAuthoringRepository === undefined
      ? {}
      : { repository: context.workflowAuthoringRepository }),
    ...(context.workflowAuthoringScratchDir === undefined
      ? {}
      : { scratchDir: context.workflowAuthoringScratchDir }),
  });

  if (name === 'openslack_list_workflow_capabilities') {
    return createOpenSlackMcpResult({
      status: 'completed',
      summary: 'WorkflowSpec read-only capabilities are ready.',
      data: service.capabilities() as unknown as Record<string, unknown>,
    });
  }
  if (name === 'openslack_list_workflow_templates') {
    return createOpenSlackMcpResult({
      status: 'completed',
      summary: 'WorkflowSpec template seeds are ready.',
      data: service.templates() as unknown as Record<string, unknown>,
    });
  }
  if (name === 'openslack_create_workflow_draft') {
    const prompt = optionalStringField(input, 'prompt');
    const templateId = optionalStringField(input, 'templateId');
    const spec = optionalObjectField(input, 'spec');
    const draft = await service.createDraft({
      ...(prompt !== undefined ? { prompt } : {}),
      ...(templateId !== undefined ? { templateId } : {}),
      ...(spec !== undefined ? { spec } : {}),
      provenance: { source: 'agent', agentId: principal },
    });
    return createOpenSlackMcpResult({
      status: 'completed',
      summary: `WorkflowSpec draft ${draft.draftId} created at revision ${draft.revision}.`,
      data: draft as unknown as Record<string, unknown>,
      evidenceRefs: [`workflow-draft:${draft.draftId}@${draft.revision}`],
    });
  }
  if (name === 'openslack_get_workflow_draft') {
    const draft = await service.getDraft(stringField(input, 'draftId'));
    return createOpenSlackMcpResult({
      status: 'completed',
      summary: `WorkflowSpec draft ${draft.draftId} revision ${draft.revision} is ready.`,
      data: draft as unknown as Record<string, unknown>,
      evidenceRefs: [`workflow-draft:${draft.draftId}@${draft.revision}`],
    });
  }
  if (name === 'openslack_update_workflow_draft') {
    const result = await service.updateDraft({
      draftId: stringField(input, 'draftId'),
      expectedRevision: integerField(input, 'expectedRevision'),
      spec: objectField(input, 'spec'),
      ...(optionalStringField(input, 'prompt') !== undefined
        ? { prompt: optionalStringField(input, 'prompt')! }
        : {}),
    });
    return createOpenSlackMcpResult({
      status: result.validation.ok ? 'completed' : 'blocked',
      summary: result.validation.ok
        ? `WorkflowSpec draft ${result.draft.draftId} updated to revision ${result.draft.revision}.`
        : 'WorkflowSpec draft updated but validation found blocking diagnostics.',
      data: result as unknown as Record<string, unknown>,
      ...(result.validation.ok
        ? {}
        : {
            governance: { blocker: 'WORKFLOW_SPEC_VALIDATION_REQUIRED' },
            error: {
              code: 'WORKFLOW_SPEC_INVALID',
              message: result.validation.diagnostics[0]?.message ?? 'WorkflowSpec is invalid.',
            },
          }),
      evidenceRefs: [`workflow-draft:${result.draft.draftId}@${result.draft.revision}`],
    });
  }
  if (name === 'openslack_validate_workflow_draft') {
    const report = await service.validateDraft(stringField(input, 'draftId'));
    return createOpenSlackMcpResult({
      status: report.ok ? 'completed' : 'blocked',
      summary: report.ok
        ? `WorkflowSpec draft revision ${report.revision} is valid.`
        : 'WorkflowSpec draft has blocking diagnostics.',
      data: report as unknown as Record<string, unknown>,
      ...(report.ok
        ? {}
        : {
            governance: { blocker: 'WORKFLOW_SPEC_VALIDATION_REQUIRED' },
            error: {
              code: 'WORKFLOW_SPEC_INVALID',
              message: report.diagnostics[0]?.message ?? 'WorkflowSpec is invalid.',
            },
          }),
    });
  }
  if (name === 'openslack_preview_workflow_draft') {
    const report = await service.previewDraft(stringField(input, 'draftId'));
    return createOpenSlackMcpResult({
      status: report.ok ? 'preview' : 'blocked',
      summary: report.ok
        ? `WorkflowSpec draft revision ${report.revision} preview is ready.`
        : 'WorkflowSpec draft preview is blocked by validation diagnostics.',
      data: report as unknown as Record<string, unknown>,
      ...(report.ok ? {} : { governance: { blocker: 'WORKFLOW_SPEC_VALIDATION_REQUIRED' } }),
    });
  }
  if (name === 'openslack_dry_run_workflow_draft') {
    const report = await service.dryRunDraft(
      stringField(input, 'draftId'),
      optionalObjectField(input, 'inputs'),
      invocation ?? {},
    );
    return createOpenSlackMcpResult({
      status: report.ok ? 'completed' : 'failed',
      summary: report.ok
        ? `WorkflowSpec draft revision ${report.revision} dry-run completed.`
        : 'WorkflowSpec draft dry-run did not complete.',
      data: report as unknown as Record<string, unknown>,
      ...(report.ok
        ? {}
        : {
            governance: { blocker: 'WORKFLOW_DRY_RUN_FAILED' },
            error: {
              code: 'WORKFLOW_DRY_RUN_FAILED',
              message: report.diagnostics[0]?.message ?? 'WorkflowSpec dry-run failed.',
            },
          }),
    });
  }
  if (name === 'openslack_publish_workflow_draft') {
    const published = await service.publishDraft({
      draftId: stringField(input, 'draftId'),
      expectedRevision: integerField(input, 'expectedRevision'),
    });
    return createOpenSlackMcpResult({
      status: 'completed',
      summary: `WorkflowSpec ${published.workflowId} published as untrusted; explicit trust and effect gates still apply.`,
      data: published as unknown as Record<string, unknown>,
      governance: {
        risk: 'medium',
        approvalRequired: true,
        approvalKind: 'workflow_trust',
      },
      evidenceRefs: [`workflow-definition:${published.workflowId}@${published.version}`],
    });
  }
  throw new Error('WORKFLOW_AUTHORING_TOOL_UNKNOWN');
}
