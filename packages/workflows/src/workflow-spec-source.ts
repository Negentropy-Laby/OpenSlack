import { ALWAYS_FORBIDDEN } from './manifest-validator.js';
import type { WorkflowMeta } from './types.js';
import type { WorkflowSpec, WorkflowSpecDerivedPolicy } from './workflow-spec.js';

function jsonSourceLiteral(value: unknown, pretty = false): string {
  return JSON.stringify(value, null, pretty ? 2 : undefined)
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

export function buildWorkflowSpecMeta(
  spec: WorkflowSpec,
  derived: WorkflowSpecDerivedPolicy,
  specDigest: string,
  compilerVersion: string,
  capabilityCatalogDigest: string,
  definitionLockDigest: string,
): WorkflowMeta {
  return {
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
    permissions: derived.permissions,
    sideEffects: [...derived.sideEffects],
    forbidden: [...ALWAYS_FORBIDDEN],
    risk: derived.risk,
    ...(spec.budgetPolicy ? { budgetPolicy: spec.budgetPolicy } : {}),
    workflowSpec: {
      schema: 'openslack.workflow_spec.compiled.v1',
      specDigest,
      compilerVersion,
      capabilityCatalogDigest,
      definitionLockDigest,
    },
  };
}

/** The single deterministic rendering shared by authoring validation and compilation. */
export function renderWorkflowSpecSource(spec: WorkflowSpec, meta: WorkflowMeta): string {
  return [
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
}
