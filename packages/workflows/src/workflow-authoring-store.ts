import { realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { canonicalJson } from './internal/canonical-json.js';
import { WORKFLOW_AUTHORING_DRAFT_MAX_DEPTH } from '@openslack/core';
import {
  acquireOwnerJournalLock,
  ensureOwnerDirectory,
  productionJournalSecurity,
} from './workflow-control-shadow.js';

export const WORKFLOW_AUTHORING_DRAFT_SCHEMA = 'openslack.workflow_authoring_draft.v1' as const;

export interface WorkflowAuthoringProvenance {
  source: 'agent' | 'cli' | 'template';
  agentId?: string;
  runId?: string;
  templateId?: string;
  model?: string;
}

export interface WorkflowAuthoringDraft {
  schema: typeof WORKFLOW_AUTHORING_DRAFT_SCHEMA;
  draftId: string;
  revision: number;
  spec: unknown;
  prompt?: string;
  provenance: WorkflowAuthoringProvenance;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkflowAuthoringDraftInput {
  readonly spec: unknown;
  readonly prompt?: string;
  readonly provenance: WorkflowAuthoringProvenance;
}

export interface UpdateWorkflowAuthoringDraftInput {
  readonly draftId: string;
  readonly expectedRevision: number;
  readonly spec: unknown;
  readonly prompt?: string;
}

/** Storage boundary for local files and future tenant-scoped remote adapters. */
export interface WorkflowAuthoringRepository {
  create(input: CreateWorkflowAuthoringDraftInput): Promise<WorkflowAuthoringDraft>;
  get(draftId: string): Promise<WorkflowAuthoringDraft>;
  update(input: UpdateWorkflowAuthoringDraftInput): Promise<WorkflowAuthoringDraft>;
}

const DRAFT_ID_PATTERN = /^draft-[a-z0-9-]{8,64}$/;

function safeDraftId(draftId: string): string {
  if (!DRAFT_ID_PATTERN.test(draftId)) {
    throw new Error('WORKFLOW_DRAFT_ID_INVALID');
  }
  return draftId;
}

export function parseWorkflowAuthoringDraft(raw: unknown): WorkflowAuthoringDraft {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('WORKFLOW_DRAFT_INVALID');
  }
  const value = raw as Record<string, unknown>;
  if (
    value.schema !== WORKFLOW_AUTHORING_DRAFT_SCHEMA ||
    typeof value.draftId !== 'string' ||
    !DRAFT_ID_PATTERN.test(value.draftId) ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string' ||
    value.provenance === null ||
    typeof value.provenance !== 'object' ||
    Array.isArray(value.provenance)
  ) {
    throw new Error('WORKFLOW_DRAFT_INVALID');
  }
  return value as unknown as WorkflowAuthoringDraft;
}

/** Canonicalize an existing ancestor and append any not-yet-created suffix. */
export function canonicalWorkflowRootDir(rootDir: string): string {
  const absolute = resolve(rootDir);
  const missing: string[] = [];
  let cursor = absolute;
  for (;;) {
    try {
      const realAncestor = realpathSync.native(cursor);
      return missing.length === 0 ? realAncestor : join(realAncestor, ...missing.reverse());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return absolute;
      missing.push(relative(parent, cursor));
      cursor = parent;
    }
  }
}

/**
 * Local, owner-only workflow draft storage. Published workflow files are never
 * written here; publishing goes through WorkflowAuthoringService after
 * validation and deterministic compilation.
 */
export class WorkflowAuthoringStore implements WorkflowAuthoringRepository {
  readonly #rootDir: string;
  readonly #now: () => Date;
  readonly #generateDraftId: () => string;
  readonly #locks = new Map<string, Promise<void>>();
  readonly #security = productionJournalSecurity();

  constructor(options: { rootDir: string; now?: () => Date; generateDraftId?: () => string }) {
    this.#rootDir = canonicalWorkflowRootDir(options.rootDir);
    this.#now = options.now ?? (() => new Date());
    this.#generateDraftId = options.generateDraftId ?? randomUUID;
  }

  get draftsDir(): string {
    return join(this.#rootDir, '.openslack.local', 'workflows', 'authoring', 'drafts');
  }

  get #locksDir(): string {
    return join(this.#rootDir, '.openslack.local', 'workflows', 'authoring', 'locks');
  }

  #pathFor(draftId: string): string {
    return join(this.draftsDir, `${safeDraftId(draftId)}.json`);
  }

  async #withLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(path) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    this.#locks.set(path, queued);
    await previous;
    try {
      const locksDir = await ensureOwnerDirectory(this.#locksDir, this.#security);
      const release = await acquireOwnerJournalLock(
        locksDir,
        createHash('sha256').update(path, 'utf8').digest('hex'),
        this.#security,
      );
      try {
        return await operation();
      } finally {
        await release();
      }
    } finally {
      release();
      if (this.#locks.get(path) === queued) {
        this.#locks.delete(path);
      }
    }
  }

  async #write(path: string, draft: WorkflowAuthoringDraft): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const body = `${canonicalJson(draft, { maxDepth: WORKFLOW_AUTHORING_DRAFT_MAX_DEPTH })}\n`;
    try {
      await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async #writeExclusive(path: string, draft: WorkflowAuthoringDraft): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const body = `${canonicalJson(draft, { maxDepth: WORKFLOW_AUTHORING_DRAFT_MAX_DEPTH })}\n`;
    try {
      await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await link(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async create(input: CreateWorkflowAuthoringDraftInput): Promise<WorkflowAuthoringDraft> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const draftId = `draft-${this.#generateDraftId()}`;
      const path = this.#pathFor(draftId);
      const timestamp = this.#now().toISOString();
      const draft: WorkflowAuthoringDraft = {
        schema: WORKFLOW_AUTHORING_DRAFT_SCHEMA,
        draftId,
        revision: 1,
        spec: input.spec,
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        provenance: input.provenance,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      try {
        await this.#writeExclusive(path, draft);
        return draft;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
    }
    throw new Error('WORKFLOW_DRAFT_ID_EXHAUSTED');
  }

  async get(draftId: string): Promise<WorkflowAuthoringDraft> {
    const path = this.#pathFor(draftId);
    let content: string;
    try {
      content = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('WORKFLOW_DRAFT_NOT_FOUND');
      }
      throw error;
    }
    return parseWorkflowAuthoringDraft(JSON.parse(content));
  }

  async update(input: UpdateWorkflowAuthoringDraftInput): Promise<WorkflowAuthoringDraft> {
    const path = this.#pathFor(input.draftId);
    return this.#withLock(path, async () => {
      let current: WorkflowAuthoringDraft;
      try {
        current = parseWorkflowAuthoringDraft(JSON.parse(await readFile(path, 'utf8')));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('WORKFLOW_DRAFT_NOT_FOUND');
        }
        throw error;
      }
      if (current.revision !== input.expectedRevision) {
        throw new Error(
          `WORKFLOW_DRAFT_REVISION_CONFLICT: expected ${input.expectedRevision}, current ${current.revision}`,
        );
      }
      const next: WorkflowAuthoringDraft = {
        ...current,
        revision: current.revision + 1,
        spec: input.spec,
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        updatedAt: this.#now().toISOString(),
      };
      await this.#write(path, next);
      return next;
    });
  }
}
