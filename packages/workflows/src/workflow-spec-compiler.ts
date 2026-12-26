import { createHash } from 'node:crypto';
import type { WorkflowMeta } from './types.js';
import { ALWAYS_FORBIDDEN } from './manifest-validator.js';
import {
  WORKFLOW_SPEC_COMPILER_VERSION,
  computeDefinitionLockDigest,
  type WorkflowSpec,
  type WorkflowSpecDiagnostic,
} from './workflow-spec.js';
import { workflowCapabilityCatalogDigest } from './workflow-capability.js';
import { validateWorkflowSpec } from './workflow-spec-validator.js';
import { assertWorkflowRunnerSourceIsSelfContained } from './workflow-runner-source-policy.js';

export interface CompileWorkflowSpecOptions {
  readonly capabilityCatalogDigest?: string;
}

export interface CompiledWorkflowSpec {
  readonly spec: WorkflowSpec;
  readonly source: string;
  readonly meta: WorkflowMeta;
  readonly specDigest: string;
  readonly capabilityCatalogDigest: string;
  readonly compilerVersion: string;
  readonly definitionLockDigest: string;
  readonly sourceHash: string;
}

export class WorkflowSpecCompileError extends Error {
  readonly code = 'WORKFLOW_SPEC_COMPILE_FAILED' as const;
  readonly diagnostics: readonly WorkflowSpecDiagnostic[];

  constructor(diagnostics: readonly WorkflowSpecDiagnostic[]) {
    super(
      `WorkflowSpec compilation failed: ${diagnostics
        .slice(0, 5)
        .map((entry) => `${entry.code} at ${entry.path}: ${entry.message}`)
        .join('; ')}`,
    );
    this.name = 'WorkflowSpecCompileError';
    this.diagnostics = Object.freeze([...diagnostics]);
  }
}

function sourceHashOf(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex');
}

function jsonSourceLiteral(value: unknown, pretty = false): string {
  return JSON.stringify(value, null, pretty ? 2 : undefined)
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

export function compileWorkflowSpec(
  rawSpec: unknown,
  options: CompileWorkflowSpecOptions = {},
): CompiledWorkflowSpec {
  const validation = validateWorkflowSpec(rawSpec);
  if (!validation.ok || !validation.spec || !validation.specDigest || !validation.derived) {
    throw new WorkflowSpecCompileError(validation.diagnostics);
  }
  const spec = validation.spec;
  const capabilityCatalogDigest =
    options.capabilityCatalogDigest ?? workflowCapabilityCatalogDigest();
  const definitionLockDigest = computeDefinitionLockDigest({
    specDigest: validation.specDigest,
    compilerVersion: WORKFLOW_SPEC_COMPILER_VERSION,
    capabilityCatalogDigest,
  });
  const meta: WorkflowMeta = {
    name: spec.id,
    version: spec.version,
    description: spec.description,
    phases: spec.phases.map((phase) => ({ title: phase.title, detail: phase.detail })),
    inputs: Object.fromEntries(
      Object.entries(spec.inputs).map(([name, input]) => [
        name,
        {
          type: input.type,
          description: input.description ?? '',
          ...(input.default !== undefined ? { default: input.default } : {}),
          ...(input.required === true ? { required: true } : {}),
        },
      ]),
    ),
    permissions: validation.derived.permissions,
    sideEffects: [...validation.derived.sideEffects],
    forbidden: [...ALWAYS_FORBIDDEN],
    risk: validation.derived.risk,
    ...(spec.budgetPolicy ? { budgetPolicy: spec.budgetPolicy } : {}),
    workflowSpec: {
      schema: 'openslack.workflow_spec.compiled.v1',
      specDigest: validation.specDigest,
      compilerVersion: WORKFLOW_SPEC_COMPILER_VERSION,
      capabilityCatalogDigest,
      definitionLockDigest,
    },
  };
  const source = [
    '// Deterministic OpenSlack WorkflowSpec v1 artifact.',
    `export const meta = ${jsonSourceLiteral(meta, true)};`,
    '',
    `const spec = ${jsonSourceLiteral(spec, true)};`,
    '',
    'export async function preview(ctx, args) {',
    "  if (typeof ctx.previewSpec !== 'function') throw new Error('WORKFLOW_SPEC_RUNTIME_UNAVAILABLE');",
    '  return ctx.previewSpec(spec, args);',
    '}',
    '',
    'export async function run(ctx, args) {',
    "  if (typeof ctx.runSpec !== 'function') throw new Error('WORKFLOW_SPEC_RUNTIME_UNAVAILABLE');",
    '  return ctx.runSpec(spec, args);',
    '}',
    '',
  ].join('\n');
  assertWorkflowRunnerSourceIsSelfContained(new TextEncoder().encode(source));
  return {
    spec,
    source,
    meta,
    specDigest: validation.specDigest,
    capabilityCatalogDigest,
    compilerVersion: WORKFLOW_SPEC_COMPILER_VERSION,
    definitionLockDigest,
    sourceHash: sourceHashOf(source),
  };
}
