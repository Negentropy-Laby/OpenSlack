import { createHash } from 'node:crypto';
import type { WorkflowMeta } from './types.js';
import {
  WORKFLOW_SPEC_COMPILER_VERSION,
  computeDefinitionLockDigest,
  type WorkflowSpec,
  type WorkflowSpecDiagnostic,
} from './workflow-spec.js';
import { workflowCapabilityCatalogDigest } from './workflow-capability.js';
import { validateWorkflowSpec } from './workflow-spec-validator.js';
import { assertWorkflowRunnerSourceIsSelfContained } from './workflow-runner-source-policy.js';
import { buildWorkflowSpecMeta, renderWorkflowSpecSource } from './workflow-spec-source.js';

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
  const meta = buildWorkflowSpecMeta(
    spec,
    validation.derived,
    validation.specDigest,
    WORKFLOW_SPEC_COMPILER_VERSION,
    capabilityCatalogDigest,
    definitionLockDigest,
  );
  const source = renderWorkflowSpecSource(spec, meta);
  try {
    assertWorkflowRunnerSourceIsSelfContained(new TextEncoder().encode(source));
  } catch (error) {
    const tokenLimit = error instanceof Error && error.message.includes('token limit');
    throw new WorkflowSpecCompileError([
      tokenLimit
        ? {
            code: 'WORKFLOW_SPEC_SOURCE_TOO_MANY_TOKENS',
            path: '$',
            message: 'compiled workflow source exceeds the runner policy token limit',
          }
        : {
            code: 'WORKFLOW_SPEC_SOURCE_TOO_LARGE',
            path: '$',
            message: 'compiled workflow source exceeds the 4 MiB runner policy byte limit',
          },
    ]);
  }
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
