import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadWorkflow } from './loader.js';
import { executeDryRun } from './execute.js';
import {
  WORKFLOW_SPEC_COMPILER_VERSION,
  computeDefinitionLockDigest,
  type WorkflowSpec,
  type WorkflowSpecDiagnostic,
  type WorkflowSpecPhase,
} from './workflow-spec.js';
import {
  listWorkflowCapabilityDescriptors,
  workflowCapabilityCatalogDigest,
  type WorkflowCapabilityDescriptor,
} from './workflow-capability.js';
import { compileWorkflowSpec } from './workflow-spec-compiler.js';
import { validateWorkflowSpec } from './workflow-spec-validator.js';
import { previewWorkflowSpec } from './workflow-spec-executor.js';
import { getWorkflowCatalogEntry, listWorkflowCatalog } from './workflow-catalog.js';
import { getWorkflowPattern } from './pattern-registry.js';
import {
  WorkflowAuthoringStore,
  canonicalWorkflowRootDir,
  type WorkflowAuthoringRepository,
  type WorkflowAuthoringDraft,
  type WorkflowAuthoringProvenance,
} from './workflow-authoring-store.js';
import type {
  WorkflowAuthoringArtifactRepository,
  WorkflowAuthoringPublishedArtifact,
} from './workflow-authoring-artifacts.js';
import {
  acquireOwnerJournalLock,
  ensureOwnerDirectory,
  productionJournalSecurity,
} from './workflow-control-shadow.js';

export interface WorkflowAuthoringValidationReport {
  draftId: string;
  revision: number;
  ok: boolean;
  diagnostics: readonly WorkflowSpecDiagnostic[];
  specDigest?: string;
  capabilityCatalogDigest: string;
  compilerVersion: string;
  definitionLockDigest?: string;
  derived?: {
    permissions: Record<string, string[]>;
    sideEffects: string[];
    risk: 'low' | 'medium' | 'high';
    trustRequirement: 'untrusted' | 'trusted';
  };
}

export interface WorkflowAuthoringPreviewReport {
  draftId: string;
  revision: number;
  ok: boolean;
  diagnostics: readonly WorkflowSpecDiagnostic[];
  preview?: Record<string, unknown>;
}

export interface WorkflowAuthoringDryRunReport {
  draftId: string;
  revision: number;
  ok: boolean;
  diagnostics: readonly WorkflowSpecDiagnostic[];
  result?: unknown;
}

export interface PublishedWorkflowDefinition {
  workflowId: string;
  version: string;
  specDigest: string;
  definitionLockDigest: string;
  capabilityCatalogDigest: string;
  compilerVersion: string;
  specPath: string;
  modulePath: string;
  sourceHash: string;
  /** Present on durable remote publications; omitted for the legacy local filesystem path. */
  storage?: 'postgres';
  createdAt?: string;
}

export interface WorkflowAuthoringServiceOptions {
  rootDir: string;
  now?: () => Date;
  /** Remote/PostgreSQL adapters can replace the local file default. */
  repository?: WorkflowAuthoringRepository;
  /** Writable scratch root for dry-run modules; defaults inside rootDir. */
  scratchDir?: string;
  /** Immutable artifact sink; inferred from repository when it implements the artifact contract. */
  artifactRepository?: WorkflowAuthoringArtifactRepository;
}

function slug(value: string): string {
  const result = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '')
    .slice(0, 40);
  return result || 'phase';
}

async function createOwnedTemporaryFile(basePath: string, content: string): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${basePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    let handle;
    try {
      handle = await open(candidate, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      await handle.close();
      return candidate;
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(candidate, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  throw new Error('WORKFLOW_PUBLISH_TEMPORARY_NAME_EXHAUSTED');
}

async function removeOwnedFinal(
  path: string,
  owned: Readonly<{ readonly dev: bigint; readonly ino: bigint }>,
): Promise<void> {
  try {
    const current = await lstat(path, { bigint: true });
    if (
      current.isFile() &&
      !current.isSymbolicLink() &&
      current.dev === owned.dev &&
      current.ino === owned.ino
    ) {
      await rm(path, { force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function phaseId(index: number, title: string): string {
  return `phase-${index + 1}-${slug(title)}`.slice(0, 63);
}

function defaultSpec(prompt: string | undefined, workflowId: string): WorkflowSpec {
  return {
    schema: 'openslack.workflow_spec.v1',
    id: workflowId,
    version: '0.1.0',
    description: (prompt?.trim() || 'Agent-authored workflow draft').slice(0, 2000),
    phases: [
      {
        id: 'phase-1-main',
        title: 'Main',
        detail: 'Initial draft phase prepared for agent authoring.',
      },
    ],
    inputs: {
      objective: {
        type: 'string',
        description: 'Task objective supplied to this workflow.',
        default: prompt ?? '',
      },
    },
    nodes: [
      {
        id: 'output',
        kind: 'aggregate',
        phase: 'phase-1-main',
        config: { fields: { objective: { kind: 'input', name: 'objective' } } },
      },
    ],
  };
}

function templateSpec(
  templateId: string,
  prompt: string | undefined,
  workflowId: string,
): WorkflowSpec {
  const catalogEntry = getWorkflowCatalogEntry(templateId);
  const pattern = getWorkflowPattern(catalogEntry?.pattern ?? templateId);
  if (!pattern) throw new Error(`WORKFLOW_TEMPLATE_UNKNOWN: ${templateId}`);
  const phases: WorkflowSpecPhase[] = pattern.phases.map((phase, index) => ({
    id: phaseId(index, phase.title),
    title: phase.title,
    detail: phase.detail,
  }));
  const objective = prompt?.trim() || catalogEntry?.prompt || pattern.description;
  const nodes = phases.map((phase, index) => ({
    id: `step-${index + 1}`,
    kind: 'agent' as const,
    phase: phase.id,
    ...(index > 0 ? { needs: [`step-${index}`] } : {}),
    description: phase.detail,
    config: {
      prompt: [
        `${pattern.name} — ${phase.title}: ${phase.detail}\nObjective: `,
        { kind: 'input' as const, name: 'objective' },
      ],
      maxAttempts: 1,
    },
  }));
  return {
    schema: 'openslack.workflow_spec.v1',
    id: workflowId,
    version: '0.1.0',
    description: `${pattern.name} template seed for: ${objective}`.slice(0, 2000),
    phases,
    inputs: {
      objective: {
        type: 'string',
        description: 'Task objective supplied to each phase.',
        default: objective,
      },
    },
    nodes,
  };
}

function resolveInputs(
  spec: WorkflowSpec,
  input: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [name, definition] of Object.entries(spec.inputs)) {
    const provided = input && Object.hasOwn(input, name) ? input[name] : undefined;
    const value = provided !== undefined ? provided : definition.default;
    if (value === undefined) {
      if (definition.required === true) throw new Error(`WORKFLOW_INPUT_REQUIRED: ${name}`);
      continue;
    }
    if (typeof value !== definition.type) {
      throw new Error(`WORKFLOW_INPUT_TYPE: ${name} must be ${definition.type}`);
    }
    result[name] = value;
  }
  if (input) {
    for (const key of Object.keys(input)) {
      if (!Object.hasOwn(spec.inputs, key)) throw new Error(`WORKFLOW_INPUT_UNKNOWN: ${key}`);
    }
  }
  return result;
}

export class WorkflowAuthoringService {
  readonly #rootDir: string;
  readonly #scratchDir: string;
  readonly #store: WorkflowAuthoringRepository;
  readonly #artifactRepository: WorkflowAuthoringArtifactRepository | undefined;
  readonly #capabilityCatalogDigest: string;
  readonly #security = productionJournalSecurity();

  constructor(options: WorkflowAuthoringServiceOptions) {
    this.#rootDir = canonicalWorkflowRootDir(options.rootDir);
    this.#store =
      options.repository ??
      new WorkflowAuthoringStore({ rootDir: this.#rootDir, now: options.now });
    this.#scratchDir = canonicalWorkflowRootDir(
      options.scratchDir ??
        join(this.#rootDir, '.openslack.local', 'workflows', 'authoring', 'tmp'),
    );
    const repositoryArtifacts =
      options.repository !== undefined &&
      'publishArtifact' in options.repository &&
      typeof options.repository.publishArtifact === 'function' &&
      'getPublishedArtifact' in options.repository &&
      typeof options.repository.getPublishedArtifact === 'function'
        ? (options.repository as WorkflowAuthoringRepository & WorkflowAuthoringArtifactRepository)
        : undefined;
    this.#artifactRepository = options.artifactRepository ?? repositoryArtifacts;
    this.#capabilityCatalogDigest = workflowCapabilityCatalogDigest();
  }

  capabilities(): {
    capabilityCatalogDigest: string;
    capabilities: readonly WorkflowCapabilityDescriptor[];
  } {
    return {
      capabilityCatalogDigest: this.#capabilityCatalogDigest,
      capabilities: listWorkflowCapabilityDescriptors(),
    };
  }

  templates(): {
    templates: readonly {
      id: string;
      name: string;
      description: string;
      pattern: string;
      risk: 'low' | 'medium' | 'high';
    }[];
  } {
    return {
      templates: listWorkflowCatalog().map((entry) => ({
        id: entry.id,
        name: entry.name,
        description: entry.description,
        pattern: entry.pattern,
        risk: entry.risk,
      })),
    };
  }

  async createDraft(input: {
    prompt?: string;
    templateId?: string;
    spec?: unknown;
    provenance?: WorkflowAuthoringProvenance;
  }): Promise<WorkflowAuthoringDraft> {
    const workflowId = `draft-${randomBytes(4).toString('hex')}`;
    const spec =
      input.spec !== undefined
        ? input.spec
        : input.templateId
          ? templateSpec(input.templateId, input.prompt, workflowId)
          : defaultSpec(input.prompt, workflowId);
    return this.#store.create({
      spec,
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
      provenance: {
        source: input.provenance?.source ?? 'agent',
        ...(input.provenance?.agentId ? { agentId: input.provenance.agentId } : {}),
        ...(input.provenance?.runId ? { runId: input.provenance.runId } : {}),
        ...(input.provenance?.model ? { model: input.provenance.model } : {}),
        ...(input.templateId ? { templateId: input.templateId } : {}),
      },
    });
  }

  async getDraft(draftId: string): Promise<WorkflowAuthoringDraft> {
    return this.#store.get(draftId);
  }

  async updateDraft(input: {
    draftId: string;
    expectedRevision: number;
    spec: unknown;
    prompt?: string;
  }): Promise<{ draft: WorkflowAuthoringDraft; validation: WorkflowAuthoringValidationReport }> {
    const draft = await this.#store.update(input);
    return { draft, validation: this.#validateDraftRecord(draft) };
  }

  async validateDraft(draftId: string): Promise<WorkflowAuthoringValidationReport> {
    return this.#validateDraftRecord(await this.#store.get(draftId));
  }

  #validateDraftRecord(draft: WorkflowAuthoringDraft): WorkflowAuthoringValidationReport {
    const validation = validateWorkflowSpec(draft.spec);
    const base = {
      draftId: draft.draftId,
      revision: draft.revision,
      ok: validation.ok,
      diagnostics: validation.diagnostics,
      capabilityCatalogDigest: this.#capabilityCatalogDigest,
      compilerVersion: WORKFLOW_SPEC_COMPILER_VERSION,
    };
    if (!validation.ok || !validation.specDigest || !validation.derived) return base;
    return {
      ...base,
      specDigest: validation.specDigest,
      definitionLockDigest: computeDefinitionLockDigest({
        specDigest: validation.specDigest,
        compilerVersion: WORKFLOW_SPEC_COMPILER_VERSION,
        capabilityCatalogDigest: this.#capabilityCatalogDigest,
      }),
      derived: {
        permissions: validation.derived.permissions as Record<string, string[]>,
        sideEffects: validation.derived.sideEffects,
        risk: validation.derived.risk,
        trustRequirement: validation.derived.trustRequirement,
      },
    };
  }

  async previewDraft(draftId: string): Promise<WorkflowAuthoringPreviewReport> {
    const draft = await this.#store.get(draftId);
    const validation = validateWorkflowSpec(draft.spec);
    if (!validation.ok || !validation.spec) {
      return {
        draftId: draft.draftId,
        revision: draft.revision,
        ok: false,
        diagnostics: validation.diagnostics,
      };
    }
    return {
      draftId: draft.draftId,
      revision: draft.revision,
      ok: true,
      diagnostics: validation.diagnostics,
      preview: previewWorkflowSpec(validation.spec) as unknown as Record<string, unknown>,
    };
  }

  async dryRunDraft(
    draftId: string,
    inputs?: Record<string, unknown>,
    options: { readonly signal?: AbortSignal; readonly deadlineAt?: string } = {},
  ): Promise<WorkflowAuthoringDryRunReport> {
    const draft = await this.#store.get(draftId);
    if (options.deadlineAt !== undefined) {
      const deadlineAtMs = Date.parse(options.deadlineAt);
      if (!Number.isFinite(deadlineAtMs)) {
        throw new Error('WORKFLOW_AUTHORING_DEADLINE_INVALID');
      }
    }
    const validation = validateWorkflowSpec(draft.spec);
    if (!validation.ok || !validation.spec) {
      return {
        draftId: draft.draftId,
        revision: draft.revision,
        ok: false,
        diagnostics: validation.diagnostics,
      };
    }
    const compiled = compileWorkflowSpec(validation.spec, {
      capabilityCatalogDigest: this.#capabilityCatalogDigest,
    });
    const args = resolveInputs(compiled.spec, inputs);
    await mkdir(this.#scratchDir, { recursive: true, mode: 0o700 });
    const tempDir = await mkdtemp(join(this.#scratchDir, 'dry-run-'));
    const tempFile = join(tempDir, 'workflow.mjs');
    try {
      if (options.signal?.aborted) throw new Error('WORKFLOW_AUTHORING_ABORTED');
      await writeFile(tempFile, compiled.source, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      const loaded = await loadWorkflow(tempFile);
      if (options.signal?.aborted) throw new Error('WORKFLOW_AUTHORING_ABORTED');
      const result = await executeDryRun(loaded, {
        manifest: loaded.meta,
        args,
        rootDir: this.#rootDir,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.deadlineAt === undefined
          ? {}
          : { deadlineAtMs: Date.parse(options.deadlineAt) }),
      });
      if (options.signal?.aborted) throw new Error('WORKFLOW_AUTHORING_ABORTED');
      return {
        draftId: draft.draftId,
        revision: draft.revision,
        ok: result.errors.length === 0,
        diagnostics: result.errors.map((message) => ({
          code: 'WORKFLOW_DRY_RUN_ERROR',
          path: '$',
          message,
        })),
        result,
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async publishDraft(input: {
    draftId: string;
    expectedRevision: number;
  }): Promise<PublishedWorkflowDefinition> {
    const draft = await this.#store.get(input.draftId);
    if (draft.revision !== input.expectedRevision) {
      throw new Error(
        `WORKFLOW_DRAFT_REVISION_CONFLICT: expected ${input.expectedRevision}, current ${draft.revision}`,
      );
    }
    const compiled = compileWorkflowSpec(draft.spec, {
      capabilityCatalogDigest: this.#capabilityCatalogDigest,
    });
    const specContent = `${JSON.stringify(compiled.spec, null, 2)}\n`;
    if (this.#artifactRepository !== undefined) {
      const artifact: WorkflowAuthoringPublishedArtifact =
        await this.#artifactRepository.publishArtifact({
          workflowId: compiled.meta.name,
          version: compiled.meta.version ?? compiled.spec.version,
          specDigest: compiled.specDigest,
          definitionLockDigest: compiled.definitionLockDigest,
          capabilityCatalogDigest: compiled.capabilityCatalogDigest,
          compilerVersion: compiled.compilerVersion,
          sourceHash: compiled.sourceHash,
          specContent,
          moduleContent: compiled.source,
        });
      const base = `workflow-artifact://published/${artifact.workflowId}/${artifact.version}`;
      return {
        workflowId: artifact.workflowId,
        version: artifact.version,
        specDigest: artifact.specDigest,
        definitionLockDigest: artifact.definitionLockDigest,
        capabilityCatalogDigest: artifact.capabilityCatalogDigest,
        compilerVersion: artifact.compilerVersion,
        specPath: `${base}/spec.json`,
        modulePath: `${base}/module.mjs`,
        sourceHash: artifact.sourceHash,
        storage: 'postgres',
        createdAt: artifact.createdAt,
      };
    }
    const workflowsDir = join(this.#rootDir, '.openslack', 'workflows');
    const specPath = join(workflowsDir, `${compiled.meta.name}.spec.json`);
    const modulePath = join(workflowsDir, `${compiled.meta.name}.mjs`);
    const publishLocksDir = join(this.#rootDir, '.openslack.local', 'workflows', 'publish-locks');
    const locksDir = await ensureOwnerDirectory(publishLocksDir, this.#security);
    const release = await acquireOwnerJournalLock(
      locksDir,
      createHash('sha256').update(`workflow-publish\0${compiled.meta.name}`, 'utf8').digest('hex'),
      this.#security,
    );
    try {
      await mkdir(workflowsDir, { recursive: true });
      const existing = await Promise.all([
        readFile(specPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        }),
        readFile(modulePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        }),
      ]);
      const [existingSpec, existingModule] = existing;
      if (existingSpec !== undefined || existingModule !== undefined) {
        if (existingSpec === specContent && existingModule === compiled.source) {
          // Exact idempotent publication already exists.
        } else {
          throw new Error('WORKFLOW_PUBLISH_CONFLICT');
        }
      } else {
        let specTemp: string | undefined;
        let moduleTemp: string | undefined;
        let specTempStat: { readonly dev: bigint; readonly ino: bigint } | undefined;
        let moduleTempStat: { readonly dev: bigint; readonly ino: bigint } | undefined;
        let linkedSpec = false;
        let linkedModule = false;
        try {
          specTemp = await createOwnedTemporaryFile(specPath, specContent);
          moduleTemp = await createOwnedTemporaryFile(modulePath, compiled.source);
          [specTempStat, moduleTempStat] = await Promise.all([
            stat(specTemp, { bigint: true }),
            stat(moduleTemp, { bigint: true }),
          ]);
          try {
            await link(specTemp, specPath);
            linkedSpec = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
              throw new Error('WORKFLOW_PUBLISH_CONFLICT');
            }
            throw error;
          }
          try {
            await link(moduleTemp, modulePath);
            linkedModule = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
              const [finalSpec, finalModule] = await Promise.all([
                readFile(specPath, 'utf8').catch(() => undefined),
                readFile(modulePath, 'utf8').catch(() => undefined),
              ]);
              if (finalSpec === specContent && finalModule === compiled.source) {
                linkedSpec = false;
                return this.#publishedResult(compiled);
              }
              throw new Error('WORKFLOW_PUBLISH_CONFLICT');
            }
            throw error;
          }
        } catch (error) {
          if (linkedSpec && specTempStat) await removeOwnedFinal(specPath, specTempStat);
          if (linkedModule && moduleTempStat) await removeOwnedFinal(modulePath, moduleTempStat);
          throw error;
        } finally {
          await Promise.all([
            specTemp === undefined ? Promise.resolve() : rm(specTemp, { force: true }),
            moduleTemp === undefined ? Promise.resolve() : rm(moduleTemp, { force: true }),
          ]);
        }
      }
    } finally {
      await release();
    }
    return this.#publishedResult(compiled);
  }

  #publishedResult(compiled: ReturnType<typeof compileWorkflowSpec>): PublishedWorkflowDefinition {
    return {
      workflowId: compiled.meta.name,
      version: compiled.meta.version ?? compiled.spec.version,
      specDigest: compiled.specDigest,
      definitionLockDigest: compiled.definitionLockDigest,
      capabilityCatalogDigest: compiled.capabilityCatalogDigest,
      compilerVersion: compiled.compilerVersion,
      specPath: `.openslack/workflows/${compiled.meta.name}.spec.json`,
      modulePath: `.openslack/workflows/${compiled.meta.name}.mjs`,
      sourceHash: compiled.sourceHash,
    };
  }
}
