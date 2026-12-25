import { createHash, randomUUID } from 'node:crypto';
import type { Pool, QueryResult, QueryResultRow } from 'pg';
import { canonicalJson } from './internal/canonical-json.js';
import {
  WORKFLOW_AUTHORING_PUBLISHED_SCHEMA,
  type PublishWorkflowAuthoringArtifactInput,
  type WorkflowAuthoringArtifactRepository,
  type WorkflowAuthoringPublishedArtifact,
} from './workflow-authoring-artifacts.js';
import {
  parseWorkflowAuthoringDraft,
  WORKFLOW_AUTHORING_DRAFT_SCHEMA,
  type CreateWorkflowAuthoringDraftInput,
  type UpdateWorkflowAuthoringDraftInput,
  type WorkflowAuthoringDraft,
  type WorkflowAuthoringRepository,
} from './workflow-authoring-store.js';

const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const DRAFT_PATTERN = /^draft-[a-z0-9-]{8,64}$/u;

/** Explicit schema step; deployments may apply it through their migration runner. */
export const WORKFLOW_AUTHORING_POSTGRES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workflow_authoring_drafts (
  scope_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision >= 1),
  spec JSONB NOT NULL,
  prompt TEXT,
  provenance JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (scope_id, draft_id),
  CHECK (scope_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'),
  CHECK (draft_id ~ '^draft-[a-z0-9-]{8,64}$')
);
CREATE TABLE IF NOT EXISTS workflow_authoring_published_definitions (
  scope_id TEXT NOT NULL CHECK (scope_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'),
  workflow_id TEXT NOT NULL CHECK (workflow_id ~ '^[a-z][a-z0-9-]{0,63}$'),
  version TEXT NOT NULL CHECK (version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+(-[a-zA-Z0-9.-]+)?$'),
  spec_digest TEXT NOT NULL CHECK (spec_digest ~ '^sha256:[0-9a-f]{64}$'),
  definition_lock_digest TEXT NOT NULL CHECK (definition_lock_digest ~ '^sha256:[0-9a-f]{64}$'),
  capability_catalog_digest TEXT NOT NULL CHECK (capability_catalog_digest ~ '^sha256:[0-9a-f]{64}$'),
  compiler_version TEXT NOT NULL CHECK (compiler_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  source_hash TEXT NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  spec_content TEXT NOT NULL CHECK (octet_length(spec_content) BETWEEN 2 AND 4194304),
  module_content TEXT NOT NULL CHECK (octet_length(module_content) BETWEEN 1 AND 8388608),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (scope_id, workflow_id)
)`;

export interface WorkflowAuthoringPostgresRepositoryOptions {
  /** pg Pool or compatible transaction-capable client. */
  readonly pool: Pick<Pool, 'query'>;
  /** Tenant/workspace isolation boundary bound by the server, never by a draftId. */
  readonly scopeId: string;
  readonly now?: () => Date;
}

interface DraftRow extends QueryResultRow {
  readonly draft_id: string;
  readonly revision: string;
  readonly spec: unknown;
  readonly prompt: string | null;
  readonly provenance: unknown;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface PublishedArtifactRow extends QueryResultRow {
  readonly workflow_id: string;
  readonly version: string;
  readonly spec_digest: string;
  readonly definition_lock_digest: string;
  readonly capability_catalog_digest: string;
  readonly compiler_version: string;
  readonly source_hash: string;
  readonly spec_content: string;
  readonly module_content: string;
  readonly created_at: Date | string;
}

const RETURNING =
  'draft_id, revision::text AS revision, spec, prompt, provenance, created_at, updated_at';
const ARTIFACT_COLUMNS =
  'workflow_id, version, spec_digest, definition_lock_digest, capability_catalog_digest, compiler_version, source_hash, spec_content, module_content, created_at';
const WORKFLOW_ID = /^[a-z][a-z0-9-]{0,63}$/u;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/u;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/u;
const SOURCE_HASH = /^[0-9a-f]{64}$/u;
const COMPILER_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MAX_SPEC_BYTES = 4 * 1024 * 1024;
const MAX_MODULE_BYTES = 8 * 1024 * 1024;

function timestamp(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('WORKFLOW_DRAFT_INVALID');
  return date.toISOString();
}

function draftFromRow(row: DraftRow): WorkflowAuthoringDraft {
  return parseWorkflowAuthoringDraft({
    schema: WORKFLOW_AUTHORING_DRAFT_SCHEMA,
    draftId: row.draft_id,
    revision: Number(row.revision),
    spec: row.spec,
    ...(row.prompt === null ? {} : { prompt: row.prompt }),
    provenance: row.provenance,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  });
}

function draftId(value: string): string {
  if (typeof value !== 'string' || !DRAFT_PATTERN.test(value)) {
    throw new Error('WORKFLOW_DRAFT_ID_INVALID');
  }
  return value;
}

function workflowId(value: string): string {
  if (typeof value !== 'string' || !WORKFLOW_ID.test(value)) {
    throw new Error('WORKFLOW_ARTIFACT_INVALID:workflowId');
  }
  return value;
}

function artifactFromRow(row: PublishedArtifactRow): WorkflowAuthoringPublishedArtifact {
  return Object.freeze({
    schema: WORKFLOW_AUTHORING_PUBLISHED_SCHEMA,
    workflowId: row.workflow_id,
    version: row.version,
    specDigest: row.spec_digest,
    definitionLockDigest: row.definition_lock_digest,
    capabilityCatalogDigest: row.capability_catalog_digest,
    compilerVersion: row.compiler_version,
    sourceHash: row.source_hash,
    specContent: row.spec_content,
    moduleContent: row.module_content,
    createdAt: timestamp(row.created_at),
  });
}

function validateArtifactInput(
  input: PublishWorkflowAuthoringArtifactInput,
): PublishWorkflowAuthoringArtifactInput {
  if (
    !input ||
    typeof input !== 'object' ||
    typeof input.workflowId !== 'string' ||
    !WORKFLOW_ID.test(input.workflowId) ||
    typeof input.version !== 'string' ||
    !VERSION.test(input.version) ||
    typeof input.specDigest !== 'string' ||
    !SHA256_DIGEST.test(input.specDigest) ||
    typeof input.definitionLockDigest !== 'string' ||
    !SHA256_DIGEST.test(input.definitionLockDigest) ||
    typeof input.capabilityCatalogDigest !== 'string' ||
    !SHA256_DIGEST.test(input.capabilityCatalogDigest) ||
    typeof input.compilerVersion !== 'string' ||
    !COMPILER_VERSION.test(input.compilerVersion) ||
    typeof input.sourceHash !== 'string' ||
    !SOURCE_HASH.test(input.sourceHash) ||
    typeof input.specContent !== 'string' ||
    typeof input.moduleContent !== 'string'
  ) {
    throw new Error('WORKFLOW_ARTIFACT_INVALID');
  }
  const specBytes = Buffer.byteLength(input.specContent, 'utf8');
  const moduleBytes = Buffer.byteLength(input.moduleContent, 'utf8');
  if (
    specBytes < 2 ||
    specBytes > MAX_SPEC_BYTES ||
    moduleBytes < 1 ||
    moduleBytes > MAX_MODULE_BYTES ||
    createHash('sha256').update(input.moduleContent, 'utf8').digest('hex') !== input.sourceHash
  ) {
    throw new Error('WORKFLOW_ARTIFACT_INVALID');
  }
  return input;
}

/**
 * Durable multi-workspace draft storage. Every operation is bound to the
 * constructor's server-side scopeId; optimistic concurrency is enforced by a
 * single UPDATE ... WHERE revision CAS, not a process-local lock map.
 */
export class WorkflowAuthoringPostgresRepository
  implements WorkflowAuthoringRepository, WorkflowAuthoringArtifactRepository
{
  readonly #pool: Pick<Pool, 'query'>;
  readonly #scopeId: string;
  readonly #now: () => Date;

  constructor(options: WorkflowAuthoringPostgresRepositoryOptions) {
    if (
      !options ||
      typeof options.pool?.query !== 'function' ||
      typeof options.scopeId !== 'string' ||
      !SCOPE_PATTERN.test(options.scopeId)
    ) {
      throw new Error('WORKFLOW_AUTHORING_POSTGRES_CONFIG_INVALID');
    }
    this.#pool = options.pool;
    this.#scopeId = options.scopeId;
    this.#now = options.now ?? (() => new Date());
  }

  async initialize(): Promise<void> {
    await this.#pool.query(WORKFLOW_AUTHORING_POSTGRES_SCHEMA_SQL);
  }

  async create(input: CreateWorkflowAuthoringDraftInput): Promise<WorkflowAuthoringDraft> {
    const spec = canonicalJson(input.spec, { maxDepth: 96 });
    const provenance = canonicalJson(input.provenance, { maxDepth: 96 });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const id = draftId(`draft-${randomUUID()}`);
      const timestampText = this.#now().toISOString();
      const result: QueryResult<DraftRow> = await this.#pool.query(
        `INSERT INTO workflow_authoring_drafts
          (scope_id, draft_id, revision, spec, prompt, provenance, created_at, updated_at)
         VALUES ($1, $2, 1, $3::jsonb, $4, $5::jsonb, $6::timestamptz, $6::timestamptz)
         ON CONFLICT (scope_id, draft_id) DO NOTHING
         RETURNING ${RETURNING}`,
        [
          this.#scopeId,
          id,
          spec,
          input.prompt === undefined ? null : input.prompt,
          provenance,
          timestampText,
        ],
      );
      if (result.rows.length === 1) return draftFromRow(result.rows[0]!);
    }
    throw new Error('WORKFLOW_DRAFT_ID_EXHAUSTED');
  }

  async get(draftIdValue: string): Promise<WorkflowAuthoringDraft> {
    const id = draftId(draftIdValue);
    const result: QueryResult<DraftRow> = await this.#pool.query(
      `SELECT ${RETURNING} FROM workflow_authoring_drafts WHERE scope_id = $1 AND draft_id = $2`,
      [this.#scopeId, id],
    );
    if (result.rows.length === 0) throw new Error('WORKFLOW_DRAFT_NOT_FOUND');
    return draftFromRow(result.rows[0]!);
  }

  async update(input: UpdateWorkflowAuthoringDraftInput): Promise<WorkflowAuthoringDraft> {
    const id = draftId(input.draftId);
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error('WORKFLOW_DRAFT_ID_INVALID');
    }
    const spec = canonicalJson(input.spec, { maxDepth: 96 });
    const timestampText = this.#now().toISOString();
    const result: QueryResult<DraftRow> = await this.#pool.query(
      `UPDATE workflow_authoring_drafts
       SET revision = revision + 1,
           spec = $3::jsonb,
           prompt = CASE WHEN $4::boolean THEN $5::text ELSE prompt END,
           updated_at = $6::timestamptz
       WHERE scope_id = $1 AND draft_id = $2 AND revision = $7::bigint
       RETURNING ${RETURNING}`,
      [
        this.#scopeId,
        id,
        spec,
        input.prompt !== undefined,
        input.prompt === undefined ? null : input.prompt,
        timestampText,
        String(input.expectedRevision),
      ],
    );
    if (result.rows.length === 1) return draftFromRow(result.rows[0]!);
    const current: QueryResult<{ readonly revision: string }> = await this.#pool.query(
      'SELECT revision::text AS revision FROM workflow_authoring_drafts WHERE scope_id = $1 AND draft_id = $2',
      [this.#scopeId, id],
    );
    if (current.rows.length === 0) throw new Error('WORKFLOW_DRAFT_NOT_FOUND');
    throw new Error(
      `WORKFLOW_DRAFT_REVISION_CONFLICT: expected ${input.expectedRevision}, current ${current.rows[0]!.revision}`,
    );
  }

  async publishArtifact(
    rawInput: PublishWorkflowAuthoringArtifactInput,
  ): Promise<WorkflowAuthoringPublishedArtifact> {
    const input = validateArtifactInput(rawInput);
    const createdAt = this.#now().toISOString();
    const inserted: QueryResult<PublishedArtifactRow> = await this.#pool.query(
      `INSERT INTO workflow_authoring_published_definitions
        (scope_id, workflow_id, version, spec_digest, definition_lock_digest,
         capability_catalog_digest, compiler_version, source_hash,
         spec_content, module_content, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)
       ON CONFLICT (scope_id, workflow_id) DO NOTHING
       RETURNING ${ARTIFACT_COLUMNS}`,
      [
        this.#scopeId,
        input.workflowId,
        input.version,
        input.specDigest,
        input.definitionLockDigest,
        input.capabilityCatalogDigest,
        input.compilerVersion,
        input.sourceHash,
        input.specContent,
        input.moduleContent,
        createdAt,
      ],
    );
    if (inserted.rows.length === 1) return artifactFromRow(inserted.rows[0]!);
    const existing = await this.getPublishedArtifact(input.workflowId);
    if (
      existing !== undefined &&
      existing.specContent === input.specContent &&
      existing.moduleContent === input.moduleContent
    ) {
      return existing;
    }
    throw new Error('WORKFLOW_PUBLISH_CONFLICT');
  }

  async getPublishedArtifact(
    workflowIdValue: string,
  ): Promise<WorkflowAuthoringPublishedArtifact | undefined> {
    const id = workflowId(workflowIdValue);
    const result: QueryResult<PublishedArtifactRow> = await this.#pool.query(
      `SELECT ${ARTIFACT_COLUMNS}
       FROM workflow_authoring_published_definitions
       WHERE scope_id = $1 AND workflow_id = $2`,
      [this.#scopeId, id],
    );
    return result.rows.length === 0 ? undefined : artifactFromRow(result.rows[0]!);
  }
}
