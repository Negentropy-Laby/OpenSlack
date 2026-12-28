import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { ValidateFunction } from 'ajv';
import { parse as parseYaml, parseDocument } from 'yaml';

import { verifyTaskClaimC0 } from './task-claim-c0.js';
import type { TaskClaimC0Report } from './task-claim-c0.js';

const SCHEMA_ROOT = 'docs/reference/schemas/documentation';
const MIGRATION_MANIFEST = 'docs/reference/document-path-migration-v1.yaml';
const CONTROL_PLANE = 'memory_bank/control-plane.json';
const PROJECT_STATE = `${CONTROL_PLANE}#/portfolio`;
const RELEASE_STATE = `${CONTROL_PLANE}#/release`;
const WORK_ASSIGNMENTS = `${CONTROL_PLANE}#/assignments`;
const DOCUMENT_MAP = `${CONTROL_PLANE}#/authorities`;

const PRODUCT_MODULES = new Set([
  'self-evolution',
  'github-task-loop',
  'operator',
  'pr-review-merge',
  'collaboration',
]);

const WORKSTREAMS = new Set([
  'notification-delivery',
  'plugin-platform',
  'agent-runtime-and-aby',
  'workflow-runtime',
  'organization-graph',
  'scenario-runtime',
  'mcp-clients',
  'negentropy-integration',
  'profile-sync',
  'tui-productization',
]);

const NOTIFICATION_DELIVERY_COMPONENTS = new Set([
  'notification-store',
  'vendor-registry',
  'caller-access',
  'delivery',
  'operations-control',
  'reliability-observability',
]);

const REQUIRED_CONSOLIDATION_SOURCES = new Set([
  'memory_bank/document_map.yaml',
  'memory_bank/t0_core/project_state.yaml',
  'memory_bank/t0_core/release_state.yaml',
  'memory_bank/t1_axioms/module_support_map.yaml',
  'memory_bank/t2_execution/work_assignments.yaml',
  'services/notification-delivery/memory_bank/t0_core/active_context.md',
  'services/notification-delivery/memory_bank/t0_core/amendment_log.md',
  'services/notification-delivery/memory_bank/t0_core/basic_law_index.md',
  'services/notification-delivery/memory_bank/t0_core/current_state.md',
  'services/notification-delivery/memory_bank/t1_axioms/architecture_context.md',
  'services/notification-delivery/memory_bank/t1_axioms/behavior_context.md',
  'services/notification-delivery/memory_bank/t1_axioms/knowledge_graph.md',
  'services/notification-delivery/memory_bank/t1_axioms/module_support_map.yaml',
  'services/notification-delivery/memory_bank/t1_axioms/qa_context.md',
  'services/notification-delivery/memory_bank/t1_axioms/system_patterns.md',
  'services/notification-delivery/memory_bank/t1_axioms/tech_context.md',
  'services/notification-delivery/memory_bank/t1_axioms/ux_accessibility_context.md',
  'services/notification-delivery/memory_bank/t2_execution/workflow_contract.md',
  'services/notification-delivery/memory_bank/t3_archive/amendments/amendment-v1.0-2026-07-18.md',
  'services/notification-delivery/memory_bank/t3_archive/gate-archive.md',
  'services/notification-delivery/memory_bank/t3_archive/reviews/implementation-review-archive.md',
  'services/notification-delivery/memory_bank/t3_archive/reviews/review-index.md',
]);

const ASSIGNMENT_STATUSES = new Set([
  'planned',
  'ready',
  'claimed',
  'running',
  'review',
  'blocked',
  'reconciliation_required',
  'done',
  'cancelled',
]);

const EXECUTING_ASSIGNMENT_STATUSES = new Set(['claimed', 'running', 'review', 'done']);
const HUMAN_APPROVAL_GATE_ID = 'human_approval';

const TEXT_SCAN_EXCLUDED_NAMES = new Set([
  '.aby',
  '.claude',
  '.git',
  '.worktrees',
  'coverage',
  'dist',
  'node_modules',
]);

// These repository subtrees have their own authority or contain local-only
// evidence. The root migration scan must not reinterpret their path history.
const TEXT_SCAN_EXCLUDED_PATHS = new Set(['.openslack.local', 'services/notification-delivery']);

type GeneratedTarget =
  | 'memory_bank/t0_core/current_state.md'
  | 'memory_bank/t0_core/release_state.md'
  | 'memory_bank/t2_execution/current_roadmap.md'
  | 'production/project-roadmap.md';

const schemaValidatorCache = new Map<string, ValidateFunction>();
const ajvCache = new Map<string, Ajv2020>();

type JsonObject = Record<string, unknown>;

export interface MigrationEntry {
  id: string;
  old_path: string;
  new_path: string;
  document_id: string;
  migration_type: 'retained' | 'moved' | 'archived' | 'replaced' | 'generated';
}

interface MigrationManifest {
  schema: string;
  phase: 'planning' | 'migrated';
  baseline_document_count: number;
  entries: MigrationEntry[];
  reference_exceptions?: string[];
}

interface DocumentRecord {
  id: string;
  path: string;
  status: 'active' | 'generated' | 'index' | 'archived';
}

interface DocumentMap {
  schema: string;
  authorities: Array<{
    fact: string;
    canonical: string;
    projections?: string[];
    indexes?: string[];
    archives?: string[];
  }>;
  documents: DocumentRecord[];
}

interface ConsolidationRecord {
  source: string;
  targets: string[];
  disposition: 'merged' | 'moved';
}

interface ControlPlane extends JsonObject {
  schema: 'openslack.control_plane.v1';
  authorities: DocumentMap['authorities'];
  documents: DocumentRecord[];
  portfolio: JsonObject;
  release: JsonObject;
  assignments: JsonObject;
  support: JsonObject;
  migrations: {
    memoryBankConsolidation: {
      schema: 'openslack.memory_bank_consolidation.v1';
      updated: string;
      sources: ConsolidationRecord[];
    };
  };
}

export interface VerificationResult {
  schemas: number;
  documents: number;
  generated: number;
  taskClaimC0?: TaskClaimC0Report;
}

function asObject(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as JsonObject;
}

function readYaml(root: string, repositoryPath: string): unknown {
  return parseYaml(readFileSync(join(root, repositoryPath), 'utf8')) as unknown;
}

function readJson(root: string, repositoryPath: string): unknown {
  const text = readFileSync(join(root, repositoryPath), 'utf8');
  const value = JSON.parse(text) as unknown;
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length > 0) {
    throw new Error(
      `${repositoryPath} contains duplicate or invalid JSON keys: ${document.errors
        .map((error) => error.message)
        .join('; ')}`,
    );
  }
  return value;
}

function schemaPaths(root: string): string[] {
  const directory = join(root, SCHEMA_ROOT);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.schema.json'))
    .sort()
    .map((name) => `${SCHEMA_ROOT}/${name}`);
}

function createAjv(): Ajv2020 {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  return ajv;
}

function loadSchema(root: string, file: string): JsonObject {
  return asObject(JSON.parse(readFileSync(join(root, file), 'utf8')) as unknown, file);
}

function compileSchema(root: string, file: string): ValidateFunction {
  const absolutePath = resolve(root, file);
  const cached = schemaValidatorCache.get(absolutePath);
  if (cached) return cached;
  const rootKey = resolve(root);
  let ajv = ajvCache.get(rootKey);
  if (!ajv) {
    ajv = createAjv();
    for (const schemaPath of schemaPaths(root)) {
      ajv.addSchema(loadSchema(root, schemaPath));
    }
    ajvCache.set(rootKey, ajv);
  }
  const schema = loadSchema(root, file);
  const schemaId = String(schema.$id ?? '');
  const validate = (schemaId && ajv.getSchema(schemaId)) || ajv.compile(schema);
  schemaValidatorCache.set(absolutePath, validate);
  return validate;
}

function validateWithSchema(root: string, data: unknown, schemaFile: string, label: string): void {
  const validate = compileSchema(root, `${SCHEMA_ROOT}/${schemaFile}`);
  if (!validate(data)) {
    const details = (validate.errors ?? [])
      .map((error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`)
      .join('; ');
    throw new Error(`${label} does not match ${schemaFile}: ${details}`);
  }
}

function splitRepositoryReference(
  value: string,
  label: string,
): { repositoryPath: string; pointer: string | null } {
  const hash = value.indexOf('#');
  const repositoryPath = hash === -1 ? value : value.slice(0, hash);
  const pointer = hash === -1 ? null : value.slice(hash + 1);
  validateRepositoryPath(repositoryPath, label);
  if (
    pointer !== null &&
    (!pointer.startsWith('/') || pointer.includes('..') || /~(?![01])/u.test(pointer))
  ) {
    throw new Error(`${label} has an invalid JSON Pointer: ${value}`);
  }
  return { repositoryPath, pointer };
}

function resolveJsonPointer(value: unknown, pointer: string, label: string): unknown {
  let current = value;
  for (const encoded of pointer.slice(1).split('/')) {
    const key = encoded.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) {
      throw new Error(`${label} does not resolve: #${pointer}`);
    }
    current = (current as JsonObject)[key];
  }
  return current;
}

export function validateRepositoryPath(value: string, label = 'path'): void {
  if (
    !value ||
    isAbsolute(value) ||
    /^[A-Za-z]:/u.test(value) ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new Error(`${label} must be a non-empty repository-relative POSIX path.`);
  }
  const normalized = posix.normalize(value);
  if (normalized !== value || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`${label} escapes or is not normalized: ${value}`);
  }
}

function validateOrdinaryRepositoryFile(
  root: string,
  repositoryPath: string,
  label: string,
  allowMissingFile = false,
): void {
  validateRepositoryPath(repositoryPath, label);
  const parts = repositoryPath.split('/');
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!);
    const isTarget = index === parts.length - 1;
    if (!existsSync(current)) {
      if (isTarget && allowMissingFile) return;
      throw new Error(`${label} is missing: ${repositoryPath}`);
    }
    const stats = lstatSync(current);
    if (stats.isSymbolicLink()) {
      throw new Error(`${label} must not traverse a symbolic link: ${repositoryPath}`);
    }
    if (isTarget ? !stats.isFile() : !stats.isDirectory()) {
      throw new Error(
        `${label} must resolve through ordinary directories to a regular file: ${repositoryPath}`,
      );
    }
  }
}

function ensureUnique(values: string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new Error(`Duplicate ${label}: ${value}`);
    seen.add(value);
  }
}

export function validateDocumentMetadata(metadata: unknown): void {
  const value = asObject(metadata, 'document metadata');
  const required = [
    'schema',
    'id',
    'status',
    'authority',
    'audience',
    'owner',
    'updated',
    'sources',
  ];
  for (const key of required) {
    if (!(key in value)) throw new Error(`Document metadata is missing ${key}.`);
  }
  if (value.schema !== 'openslack.document.v1') {
    throw new Error('Document metadata schema must be openslack.document.v1.');
  }
  if (typeof value.owner !== 'string' || value.owner.trim() === '') {
    throw new Error('Document metadata owner must be a non-empty string.');
  }
  if (!Array.isArray(value.sources)) throw new Error('Document metadata sources must be an array.');
}

/**
 * Validate frontmatter provenance for a registered active/index document.
 * Archived and generated registrations are intentionally validated by their
 * own historical/regeneration contracts instead.
 */
export function validateDocumentSources(
  root: string,
  metadata: unknown,
  label: string,
  controlPlane?: unknown,
): void {
  const value = asObject(metadata, label);
  if (!Array.isArray(value.sources)) {
    throw new Error(`${label} sources must be an array.`);
  }
  for (const [index, raw] of value.sources.entries()) {
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new Error(`${label} sources[${index}] must be a non-empty repository-relative path.`);
    }
    const sourceLabel = `${label} sources[${index}]`;
    const { repositoryPath, pointer } = splitRepositoryReference(raw, sourceLabel);
    validateOrdinaryRepositoryFile(root, repositoryPath, sourceLabel);
    if (pointer !== null) {
      if (!repositoryPath.endsWith('.json')) {
        throw new Error(`${sourceLabel} uses a JSON Pointer with a non-JSON file: ${raw}`);
      }
      const parsed =
        repositoryPath === CONTROL_PLANE && controlPlane !== undefined
          ? controlPlane
          : readJson(root, repositoryPath);
      resolveJsonPointer(parsed, pointer, sourceLabel);
    }
  }
}

export function validateProjectStateObject(value: unknown): void {
  const state = asObject(value, 'project state');
  if (state.schema !== 'openslack.project_state.v1') {
    throw new Error('Project state schema must be openslack.project_state.v1.');
  }
  const modules = state.modules;
  if (!Array.isArray(modules)) throw new Error('Project state modules must be an array.');
  ensureUnique(
    modules.map((entry) => String(asObject(entry, 'module').id)),
    'project module id',
  );
  for (const raw of modules) {
    const module = asObject(raw, 'module');
    const id = String(module.id);
    if (!PRODUCT_MODULES.has(id)) throw new Error(`Unknown project module: ${id}`);
    requirePromotionEvidence(module, `module ${id}`);
  }
  const workstreams = state.workstreams;
  if (!Array.isArray(workstreams)) throw new Error('Project state workstreams must be an array.');
  ensureUnique(
    workstreams.map((entry) => String(asObject(entry, 'workstream').id)),
    'workstream id',
  );
  for (const raw of workstreams) {
    const workstream = asObject(raw, 'workstream');
    const id = String(workstream.id);
    if (!WORKSTREAMS.has(id)) throw new Error(`Unknown workstream: ${id}`);
    requirePromotionEvidence(workstream, `workstream ${id}`);
  }
}

function requirePromotionEvidence(value: JsonObject, label: string): void {
  const maturity = String(value.maturity ?? '');
  const evidence = Array.isArray(value.evidence) ? value.evidence : [];
  if (['live_verified', 'production_ready'].includes(maturity) && evidence.length === 0) {
    throw new Error(`${label} cannot be promoted to ${maturity} without evidence.`);
  }
}

export function validateWorkAssignmentsObject(value: unknown): void {
  const assignments = asObject(value, 'work assignments');
  if (assignments.schema !== 'openslack.work_assignments.v1') {
    throw new Error('Work assignments schema must be openslack.work_assignments.v1.');
  }
  const items = assignments.assignments;
  if (!Array.isArray(items)) throw new Error('Work assignments assignments must be an array.');
  ensureUnique(
    items.map((entry) => String(asObject(entry, 'assignment').id)),
    'assignment id',
  );
  for (const raw of items) {
    const item = asObject(raw, 'assignment');
    if (!ASSIGNMENT_STATUSES.has(String(item.status))) {
      throw new Error(`Invalid work assignment status: ${String(item.status)}`);
    }
    if (
      !PRODUCT_MODULES.has(String(item.module_or_workstream)) &&
      !WORKSTREAMS.has(String(item.module_or_workstream))
    ) {
      throw new Error(
        `Assignment ${String(item.id)} has unknown module_or_workstream: ${String(item.module_or_workstream)}`,
      );
    }
    if (typeof item.planned_owner !== 'string' || item.planned_owner.trim() === '') {
      throw new Error(`Assignment ${String(item.id)} must declare planned_owner or unassigned.`);
    }
    if (EXECUTING_ASSIGNMENT_STATUSES.has(String(item.status))) {
      const execution = asObject(
        item.execution,
        `assignment ${String(item.id)} execution authority`,
      );
      if (typeof execution.agent_id !== 'string' || execution.agent_id.trim() === '') {
        throw new Error(
          `Assignment ${String(item.id)} with status ${String(item.status)} requires execution.agent_id.`,
        );
      }
      if (typeof execution.claim_ref !== 'string' || execution.claim_ref.trim() === '') {
        throw new Error(
          `Assignment ${String(item.id)} with status ${String(item.status)} requires execution.claim_ref.`,
        );
      }
    }
    if (item.github_issue !== null && item.github_issue !== undefined) {
      const issue = asObject(item.github_issue, `assignment ${String(item.id)} github_issue`);
      if (
        !Number.isInteger(issue.number) ||
        Number(issue.number) < 1 ||
        typeof issue.url !== 'string' ||
        !/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/[1-9]\d*$/.test(issue.url)
      ) {
        throw new Error(`Assignment ${String(item.id)} has an invalid GitHub Issue.`);
      }
    }
    if (item.pull_request !== null && item.pull_request !== undefined) {
      const pullRequest = asObject(item.pull_request, `assignment ${String(item.id)} pull_request`);
      if (
        !Number.isInteger(pullRequest.number) ||
        Number(pullRequest.number) < 1 ||
        typeof pullRequest.url !== 'string' ||
        !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/[1-9]\d*$/.test(pullRequest.url)
      ) {
        throw new Error(`Assignment ${String(item.id)} has an invalid pull request.`);
      }
    }
  }
}

export function validateReleaseStateObject(value: unknown): void {
  const release = asObject(value, 'release state');
  if (release.schema !== 'openslack.release_state.v1') {
    throw new Error('Release state schema must be openslack.release_state.v1.');
  }
  const gates = release.gates;
  if (!Array.isArray(gates)) throw new Error('Release state gates must be an array.');
  ensureUnique(
    gates.map((entry) => String(asObject(entry, 'release gate').id)),
    'release gate id',
  );
  for (const raw of gates) {
    const gate = asObject(raw, 'release gate');
    const evidence = Array.isArray(gate.evidence) ? gate.evidence : [];
    if (gate.status === 'passed' && evidence.length === 0) {
      throw new Error(`Release gate ${String(gate.id)} cannot pass without evidence.`);
    }
  }
  if (release.human_approval === 'approved') {
    const approvalGate = gates
      .map((entry) => asObject(entry, 'release gate'))
      .find((gate) => gate.id === HUMAN_APPROVAL_GATE_ID);
    if (
      !approvalGate ||
      approvalGate.status !== 'passed' ||
      !Array.isArray(approvalGate.evidence) ||
      approvalGate.evidence.length === 0
    ) {
      throw new Error(
        'Approved human approval requires a passed human_approval gate with evidence.',
      );
    }
  }
}

function parseFrontmatter(markdown: string, path: string): JsonObject {
  if (!markdown.startsWith('---\n')) throw new Error(`${path} is missing YAML frontmatter.`);
  const end = markdown.indexOf('\n---\n', 4);
  if (end === -1) throw new Error(`${path} has unterminated YAML frontmatter.`);
  return asObject(parseYaml(markdown.slice(4, end)), `${path} frontmatter`);
}

function validateDocumentMap(root: string, value: unknown, controlPlane: ControlPlane): number {
  validateWithSchema(root, value, 'document-map.schema.json', DOCUMENT_MAP);
  const map = value as DocumentMap;
  ensureUnique(
    map.authorities.map((entry) => entry.fact),
    'authority fact',
  );
  ensureUnique(
    map.authorities.map((entry) => entry.canonical),
    'canonical authority path',
  );
  ensureUnique(
    map.documents.map((entry) => entry.id),
    'document id',
  );
  ensureUnique(
    map.documents.map((entry) => entry.path),
    'active document path',
  );
  const registered = new Set(map.documents.map((document) => document.path));
  for (const authority of map.authorities) {
    const { repositoryPath, pointer } = splitRepositoryReference(
      authority.canonical,
      `authority ${authority.fact}`,
    );
    validateOrdinaryRepositoryFile(root, repositoryPath, `authority ${authority.fact}`);
    if (pointer !== null) {
      if (!repositoryPath.endsWith('.json')) {
        throw new Error(
          `Authority ${authority.fact} uses a JSON Pointer with a non-JSON file: ${authority.canonical}`,
        );
      }
      resolveJsonPointer(
        repositoryPath === CONTROL_PLANE ? controlPlane : readJson(root, repositoryPath),
        pointer,
        `authority ${authority.fact}`,
      );
    }
    for (const field of ['projections', 'indexes', 'archives'] as const) {
      for (const path of authority[field] ?? []) {
        validateOrdinaryRepositoryFile(
          root,
          path,
          `authority ${authority.fact} ${field.slice(0, -1)}`,
        );
        if (!registered.has(path)) {
          throw new Error(
            `Authority ${authority.fact} ${field.slice(0, -1)} is not a registered document: ${path}`,
          );
        }
      }
    }
  }
  let active = 0;
  for (const document of map.documents) {
    validateRepositoryPath(document.path, `document ${document.id}`);
    const fullPath = join(root, document.path);
    validateOrdinaryRepositoryFile(root, document.path, `registered document ${document.id}`);
    if (document.status === 'active' || document.status === 'index') {
      const content = readFileSync(fullPath, 'utf8');
      const metadata = parseFrontmatter(content, document.path);
      validateWithSchema(root, metadata, 'document-metadata.schema.json', document.path);
      validateDocumentMetadata(metadata);
      validateDocumentSources(root, metadata, document.path, controlPlane);
      if (metadata.id !== document.id) {
        throw new Error(`${document.path} frontmatter id does not match ${DOCUMENT_MAP}.`);
      }
      if (hasTemplatePlaceholder(content)) {
        throw new Error(`Active document contains a template placeholder: ${document.path}`);
      }
      active += 1;
    }
  }
  for (const path of collectGovernedMarkdown(root)) {
    if (!registered.has(path)) {
      throw new Error(`Governed Markdown document is not registered in ${DOCUMENT_MAP}: ${path}`);
    }
  }
  return active;
}

function hasTemplatePlaceholder(content: string): boolean {
  // Active documents intentionally reject uppercase authoring sentinels and
  // every mustache interpolation. Lowercase prose such as "todo" is ordinary
  // content; literal mustache examples belong in archived evidence or must be
  // rewritten so they cannot be mistaken for an unresolved template value.
  return (
    /\[(?:CHOOSE|SPECIFY|TODO)[^\]]*\]/u.test(content) ||
    /(?:^|\s)(?:TBD|TODO|PLACEHOLDER)(?:\s|:|$)/mu.test(content) ||
    /\{\{[^}\n]+\}\}/u.test(content)
  );
}

function collectGovernedMarkdown(root: string): string[] {
  const results: string[] = [];
  const visit = (repositoryPath: string): void => {
    const fullPath = join(root, repositoryPath);
    const rootStats = lstatSync(fullPath);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      throw new Error(
        `Governed documentation root must be an ordinary directory: ${repositoryPath}`,
      );
    }
    for (const name of readdirSync(fullPath).sort()) {
      const child = `${repositoryPath}/${name}`;
      const stats = lstatSync(join(root, child));
      if (stats.isSymbolicLink()) {
        throw new Error(`Governed documentation path is a symbolic link: ${child}`);
      }
      if (stats.isDirectory()) visit(child);
      else if (name.endsWith('.md')) results.push(child);
    }
  };
  for (const repositoryPath of ['design', 'docs', 'memory_bank', 'production']) {
    if (existsSync(join(root, repositoryPath))) visit(repositoryPath);
  }
  return results;
}

function validateModuleTelemetryBoundary(root: string): void {
  const path = join(root, '.openslack/modules.yaml');
  if (!existsSync(path)) return;
  const value = readYaml(root, '.openslack/modules.yaml');
  const forbidden = new Set([
    'portfolio_stage',
    'planned_owner',
    'release_approval',
    'task_status',
    'human_approval',
  ]);
  const visit = (input: unknown): void => {
    if (Array.isArray(input)) {
      for (const item of input) visit(item);
      return;
    }
    if (!input || typeof input !== 'object') return;
    for (const [key, item] of Object.entries(input as JsonObject)) {
      if (forbidden.has(key)) {
        throw new Error(`.openslack/modules.yaml cannot own project-governance field ${key}.`);
      }
      visit(item);
    }
  };
  visit(value);
}

function validateMemoryBankTopology(root: string): void {
  if (existsSync(join(root, 'standards'))) {
    throw new Error(
      'The legacy root standards path is forbidden; executable standards belong in memory_bank/t2_execution.',
    );
  }

  const memoryBanks: string[] = [];
  const excluded = new Set([
    '.aby',
    '.git',
    '.openslack.local',
    '.worktrees',
    'coverage',
    'dist',
    'node_modules',
  ]);
  const visitDirectories = (repositoryPath = ''): void => {
    const fullPath = join(root, repositoryPath);
    for (const name of readdirSync(fullPath).sort()) {
      if (excluded.has(name)) continue;
      const child = repositoryPath ? `${repositoryPath}/${name}` : name;
      const stats = lstatSync(join(root, child));
      if (name === 'memory_bank') {
        if (stats.isSymbolicLink()) {
          throw new Error(`Memory Bank directory must not be a symbolic link: ${child}`);
        }
        if (stats.isDirectory()) memoryBanks.push(child);
      }
      if (stats.isSymbolicLink() || !stats.isDirectory()) continue;
      visitDirectories(child);
    }
  };
  visitDirectories();
  if (memoryBanks.length !== 1 || memoryBanks[0] !== 'memory_bank') {
    throw new Error(
      `The repository must contain exactly one root memory_bank directory; found: ${memoryBanks.join(', ') || 'none'}.`,
    );
  }

  const yamlFiles: string[] = [];
  const visitMemoryBank = (repositoryPath: string): void => {
    for (const name of readdirSync(join(root, repositoryPath)).sort()) {
      const child = `${repositoryPath}/${name}`;
      const stats = lstatSync(join(root, child));
      if (stats.isSymbolicLink()) {
        throw new Error(`Memory Bank path is a symbolic link: ${child}`);
      }
      if (stats.isDirectory()) {
        if (name === 'workstreams' || name === 'workstream_laws') {
          throw new Error(`Workstream-specific Memory Bank nesting is forbidden: ${child}`);
        }
        visitMemoryBank(child);
      } else if (/\.ya?ml$/i.test(name)) yamlFiles.push(child);
    }
  };
  visitMemoryBank('memory_bank');
  if (yamlFiles.length > 0) {
    throw new Error(`YAML is forbidden inside memory_bank: ${yamlFiles.join(', ')}`);
  }
}

function validateSupportMap(root: string, value: unknown): void {
  const support = asObject(value, 'control plane support map');
  if (support.schema !== 'openslack.support_map.v1') {
    throw new Error('Control plane support schema must be openslack.support_map.v1.');
  }
  const productModules = asObject(support.productModules, 'product support modules');
  const productModuleIds = Object.keys(productModules);
  ensureUnique(productModuleIds, 'product support module');
  if (
    productModuleIds.length !== PRODUCT_MODULES.size ||
    [...PRODUCT_MODULES].some((id) => !(id in productModules))
  ) {
    throw new Error('Product support map must contain exactly the five product modules.');
  }
  for (const [id, raw] of Object.entries(productModules)) {
    if (!PRODUCT_MODULES.has(id)) throw new Error(`Unknown product support module: ${id}`);
    const item = asObject(raw, `product support module ${id}`);
    for (const field of ['cdd', 'architecture', 'telemetry']) {
      const path = String(item[field] ?? '');
      validateOrdinaryRepositoryFile(root, path, `product support module ${id} ${field}`);
    }
  }
  const serviceComponents = asObject(
    support.notificationDelivery,
    'notification delivery support components',
  );
  const serviceComponentIds = Object.keys(serviceComponents);
  if (
    serviceComponentIds.length !== NOTIFICATION_DELIVERY_COMPONENTS.size ||
    [...NOTIFICATION_DELIVERY_COMPONENTS].some((id) => !(id in serviceComponents))
  ) {
    throw new Error(
      'Notification Delivery support map must contain exactly its six logical components.',
    );
  }
  const lawIndexPath = 'memory_bank/t0_core/basic_law_index.md';
  validateOrdinaryRepositoryFile(root, lawIndexPath, 'Notification Delivery law index');
  const lawIndex = readFileSync(join(root, lawIndexPath), 'utf8');
  for (const [id, raw] of Object.entries(serviceComponents)) {
    const item = asObject(raw, `notification delivery support component ${id}`);
    const laws = item.laws;
    if (!Array.isArray(laws)) {
      throw new Error(`Notification Delivery support ${id} laws must be an array.`);
    }
    for (const rawLaw of laws) {
      const law = String(rawLaw);
      if (!lawIndex.includes(`${law} —`)) {
        throw new Error(`Notification Delivery support ${id} references an unknown law: ${law}`);
      }
    }
    for (const field of ['cdds', 'adrs', 'evidence']) {
      const paths = item[field];
      if (!Array.isArray(paths)) {
        throw new Error(`Notification Delivery support ${id} ${field} must be an array.`);
      }
      for (const rawPath of paths) {
        const path = String(rawPath);
        validateOrdinaryRepositoryFile(root, path, `notification delivery support ${id} ${field}`);
      }
    }
  }
}

function validateConsolidation(root: string, controlPlane: ControlPlane): void {
  const consolidation = controlPlane.migrations.memoryBankConsolidation;
  const sourceIds = consolidation.sources.map((entry) => entry.source);
  ensureUnique(sourceIds, 'Memory Bank consolidation source');
  const missingSources = [...REQUIRED_CONSOLIDATION_SOURCES].filter(
    (source) => !sourceIds.includes(source),
  );
  if (missingSources.length > 0) {
    throw new Error(
      `Memory Bank consolidation provenance is incomplete: ${missingSources.join(', ')}`,
    );
  }
  for (const entry of consolidation.sources) {
    validateRepositoryPath(entry.source, 'Memory Bank consolidation source');
    if (existsSync(join(root, entry.source))) {
      throw new Error(`Consolidated Memory Bank source still exists: ${entry.source}`);
    }
    for (const target of entry.targets) {
      const { repositoryPath, pointer } = splitRepositoryReference(
        target,
        `Memory Bank consolidation target for ${entry.source}`,
      );
      validateOrdinaryRepositoryFile(
        root,
        repositoryPath,
        `Memory Bank consolidation target for ${entry.source}`,
      );
      if (pointer !== null) {
        if (!repositoryPath.endsWith('.json')) {
          throw new Error(
            `Memory Bank consolidation target uses a JSON Pointer with a non-JSON file: ${target}`,
          );
        }
        resolveJsonPointer(
          repositoryPath === CONTROL_PLANE ? controlPlane : readJson(root, repositoryPath),
          pointer,
          `Memory Bank consolidation target for ${entry.source}`,
        );
      }
    }
  }
}

function loadCanonical(root: string): {
  controlPlane: ControlPlane;
  project: JsonObject;
  release: JsonObject;
  assignments: JsonObject;
} | null {
  if (!existsSync(join(root, CONTROL_PLANE))) return null;
  const controlPlane = asObject(readJson(root, CONTROL_PLANE), CONTROL_PLANE) as ControlPlane;
  validateWithSchema(root, controlPlane, 'control-plane.schema.json', CONTROL_PLANE);
  const project = asObject(controlPlane.portfolio, PROJECT_STATE);
  const release = asObject(controlPlane.release, RELEASE_STATE);
  const assignments = asObject(controlPlane.assignments, WORK_ASSIGNMENTS);
  validateWithSchema(root, project, 'project-state.schema.json', PROJECT_STATE);
  validateWithSchema(root, release, 'release-state.schema.json', RELEASE_STATE);
  validateWithSchema(root, assignments, 'work-assignments.schema.json', WORK_ASSIGNMENTS);
  validateProjectStateObject(project);
  validateReleaseStateObject(release);
  validateWorkAssignmentsObject(assignments);
  validateSupportMap(root, controlPlane.support);
  validateConsolidation(root, controlPlane);
  return { controlPlane, project, release, assignments };
}

function markdownMetadata(id: string, owner: string, source: string, updated: string): string {
  return `---\nschema: openslack.document.v1\nid: ${id}\nstatus: Generated\nauthority: projection\naudience:\n  - contributors\nowner: ${owner}\nupdated: ${updated}\nsources:\n  - ${source}\ngenerated: true\n---\n\n`;
}

function renderProjectState(project: JsonObject): string {
  const modules = project.modules as JsonObject[];
  const workstreams = project.workstreams as JsonObject[];
  const updated = String(project.updated);
  const rows = modules
    .map(
      (module) =>
        `| ${String(module.name)} | ${String(module.stage)} | ${String(module.maturity)} | ${formatList(module.blockers)} |`,
    )
    .join('\n');
  const workstreamRows = workstreams
    .map(
      (stream) =>
        `| ${String(stream.name)} | ${String(stream.stage)} | ${String(stream.maturity)} | ${formatList(stream.blockers)} |`,
    )
    .join('\n');
  return `${markdownMetadata('state-current', 'project-governance', PROJECT_STATE, updated)}# Current Project State\n\n> Generated by \`bun run docs:generate\`. Do not edit this projection directly.\n\n- Portfolio status: **${String(project.portfolio_status)}**\n- Release train: **${String(project.release_train)}**\n- Last verified: **${String(project.last_verified)}**\n\n## Product Modules\n\n<!-- prettier-ignore -->\n| Module | Stage | Maturity | Blockers |\n| --- | --- | --- | --- |\n${rows}\n\n## Workstreams\n\n<!-- prettier-ignore -->\n| Workstream | Stage | Maturity | Blockers |\n| --- | --- | --- | --- |\n${workstreamRows}\n`;
}

function formatList(value: unknown): string {
  return Array.isArray(value) && value.length > 0 ? value.map(String).join('<br>') : 'None';
}

function renderReleaseState(release: JsonObject): string {
  const gates = release.gates as JsonObject[];
  const updated = String(release.updated);
  const rows = gates
    .map(
      (gate) =>
        `| ${String(gate.id)} | ${String(gate.status)} | ${formatList(gate.evidence)} | ${String(gate.notes ?? '')} |`,
    )
    .join('\n');
  return `${markdownMetadata('release-current', 'release-governance', RELEASE_STATE, updated)}# Current Release State\n\n> Generated by \`bun run docs:generate\`. Release gates are independent claims.\n\n- Train: **${String(release.train)}**\n- Overall status: **${String(release.status)}**\n- Human approval: **${String(release.human_approval)}**\n\n<!-- prettier-ignore -->\n| Gate | Status | Evidence | Notes |\n| --- | --- | --- | --- |\n${rows}\n`;
}

function renderRoadmap(
  project: JsonObject,
  assignments: JsonObject,
  memoryMirror: boolean,
): string {
  const updated = String(assignments.updated);
  const items = assignments.assignments as JsonObject[];
  const rows = items
    .map(
      (item) =>
        `| ${String(item.id)} | ${String(item.title)} | ${String(item.status)} | ${String(item.planned_owner)} | ${String(item.module_or_workstream)} | ${formatList(item.blockers)} |`,
    )
    .join('\n');
  const mirror = memoryMirror
    ? '> Governance memory mirror. Team-facing projection: `production/project-roadmap.md`.\n\n'
    : `> Team-facing projection. Governance source: \`${WORK_ASSIGNMENTS}\`.\n\n`;
  return `${markdownMetadata(memoryMirror ? 'roadmap-memory-current' : 'roadmap-production-current', 'project-governance', WORK_ASSIGNMENTS, updated)}# OpenSlack Project Roadmap\n\n${mirror}- Portfolio status: **${String(project.portfolio_status)}**\n- Release train: **${String(project.release_train)}**\n- Generated from structured assignments: **${items.length} items**\n\n<!-- prettier-ignore -->\n| Work item | Title | Status | Planned owner | Scope | Blockers |\n| --- | --- | --- | --- | --- | --- |\n${rows}\n`;
}

export function renderGeneratedDocuments(
  project: JsonObject,
  release: JsonObject,
  assignments: JsonObject,
): Record<GeneratedTarget, string> {
  return {
    'memory_bank/t0_core/current_state.md': renderProjectState(project),
    'memory_bank/t0_core/release_state.md': renderReleaseState(release),
    'memory_bank/t2_execution/current_roadmap.md': renderRoadmap(project, assignments, true),
    'production/project-roadmap.md': renderRoadmap(project, assignments, false),
  };
}

export function generateDocumentation(root: string): string[] {
  validateMemoryBankTopology(root);
  const canonical = loadCanonical(root);
  if (!canonical) {
    throw new Error(`Canonical governance control plane is missing: ${CONTROL_PLANE}.`);
  }
  const rendered = renderGeneratedDocuments(
    canonical.project,
    canonical.release,
    canonical.assignments,
  );
  const entries = Object.entries(rendered).sort(([left], [right]) => left.localeCompare(right));
  const stagingDirectory = mkdtempSync(join(root, '.docs-generate-'));
  const originals = new Map<string, string | null>();
  const staged = new Map<string, string>();
  try {
    for (const [index, [repositoryPath, content]] of entries.entries()) {
      validateOrdinaryRepositoryFile(
        root,
        repositoryPath,
        `generated projection ${repositoryPath}`,
        true,
      );
      const fullPath = join(root, repositoryPath);
      originals.set(repositoryPath, existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : null);
      const stagedPath = join(
        stagingDirectory,
        `${String(index).padStart(2, '0')}-${basename(repositoryPath)}`,
      );
      writeFileSync(stagedPath, content, 'utf8');
      staged.set(repositoryPath, stagedPath);
    }

    const replaced: string[] = [];
    try {
      for (const [repositoryPath] of entries) {
        renameSync(staged.get(repositoryPath)!, join(root, repositoryPath));
        replaced.push(repositoryPath);
      }
    } catch (error) {
      for (const repositoryPath of replaced.reverse()) {
        const fullPath = join(root, repositoryPath);
        const original = originals.get(repositoryPath);
        if (original === null) {
          if (existsSync(fullPath)) unlinkSync(fullPath);
        } else if (original !== undefined) {
          writeFileSync(fullPath, original, 'utf8');
        }
      }
      throw error;
    }
  } finally {
    rmSync(stagingDirectory, { recursive: true, force: true });
  }
  return entries.map(([repositoryPath]) => repositoryPath);
}

function verifyGenerated(
  root: string,
  canonical: NonNullable<ReturnType<typeof loadCanonical>>,
): number {
  const expected = renderGeneratedDocuments(
    canonical.project,
    canonical.release,
    canonical.assignments,
  );
  for (const [repositoryPath, content] of Object.entries(expected)) {
    validateOrdinaryRepositoryFile(root, repositoryPath, `generated projection ${repositoryPath}`);
    const fullPath = join(root, repositoryPath);
    if (readFileSync(fullPath, 'utf8') !== content) {
      throw new Error(
        `Generated projection is stale or hand-edited: ${repositoryPath}. Run bun run docs:generate.`,
      );
    }
  }
  return Object.keys(expected).length;
}

function collectMarkdownFiles(root: string, records: DocumentRecord[]): string[] {
  return records
    .filter((record) => ['active', 'index', 'generated'].includes(record.status))
    .map((record) => record.path)
    .filter((path) => path.endsWith('.md') && existsSync(join(root, path)));
}

function githubSlug(heading: string): string {
  return heading
    .replace(/\s+#+\s*$/u, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function markdownHeadingSlugs(markdown: string): string[] {
  const counts = new Map<string, number>();
  return markdown
    .split(/\r?\n/)
    .filter((line) => /^#{1,6}\s+/.test(line))
    .map((line) => githubSlug(line.replace(/^#{1,6}\s+/, '')))
    .filter(Boolean)
    .map((slug) => {
      const count = counts.get(slug) ?? 0;
      counts.set(slug, count + 1);
      return count === 0 ? slug : `${slug}-${count}`;
    });
}

function markdownLinkDestination(rawTarget: string): string {
  const value = rawTarget.trim();
  if (value.startsWith('<')) {
    const end = value.indexOf('>');
    return end === -1 ? value : value.slice(1, end);
  }
  return value.match(/^(?:\\.|[^\s])+/u)?.[0] ?? '';
}

function validateLinks(root: string, files: string[]): void {
  const errors: string[] = [];
  for (const repositoryPath of files) {
    const content = readFileSync(join(root, repositoryPath), 'utf8');
    const linkPattern = /(?<!!)\[[^\]]*]\(([^)]+)\)/g;
    for (const match of content.matchAll(linkPattern)) {
      const rawTarget = markdownLinkDestination(match[1] ?? '');
      // Inline regular expressions such as `[a-z](?:...)` resemble Markdown
      // links to this deliberately small parser; `?:` identifies that
      // non-capturing-group form rather than a repository path.
      if (!rawTarget || rawTarget.startsWith('?:') || /^(?:https?:|mailto:)/.test(rawTarget)) {
        continue;
      }
      const [targetPath, anchor] = rawTarget.split('#', 2);
      let decoded: string;
      try {
        decoded = decodeURIComponent(targetPath ?? '');
      } catch {
        errors.push(`Malformed Markdown link in ${repositoryPath}: ${rawTarget}`);
        continue;
      }
      const resolvedPath = decoded
        ? posix.normalize(posix.join(posix.dirname(repositoryPath), decoded))
        : repositoryPath;
      try {
        validateRepositoryPath(resolvedPath, `link in ${repositoryPath}`);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        continue;
      }
      const fullTarget = join(root, resolvedPath);
      if (!existsSync(fullTarget)) {
        errors.push(`Broken Markdown link in ${repositoryPath}: ${rawTarget}`);
        continue;
      }
      if (anchor && resolvedPath.endsWith('.md')) {
        const headings = markdownHeadingSlugs(readFileSync(fullTarget, 'utf8'));
        let decodedAnchor: string;
        try {
          decodedAnchor = decodeURIComponent(anchor).toLowerCase();
        } catch {
          errors.push(`Malformed Markdown link in ${repositoryPath}: ${rawTarget}`);
          continue;
        }
        if (!headings.includes(decodedAnchor)) {
          errors.push(`Broken Markdown anchor in ${repositoryPath}: ${rawTarget}`);
        }
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(`Markdown link validation failed:\n${errors.slice(0, 100).join('\n')}`);
  }
}

function walkTextFiles(root: string, current = ''): string[] {
  const full = join(root, current);
  const result: string[] = [];
  for (const name of readdirSync(full).sort()) {
    if (TEXT_SCAN_EXCLUDED_NAMES.has(name)) continue;
    const child = current ? `${current}/${name}` : name;
    if (
      [...TEXT_SCAN_EXCLUDED_PATHS].some(
        (excludedPath) => child === excludedPath || child.startsWith(`${excludedPath}/`),
      )
    ) {
      continue;
    }
    const stats = lstatSync(join(root, child));
    if (stats.isSymbolicLink()) {
      throw new Error(`Documentation text scan encountered a symbolic link: ${child}`);
    }
    if (stats.isDirectory()) result.push(...walkTextFiles(root, child));
    else if (
      /\.(?:md|ya?ml|json|jsonc|ts|tsx|js|mjs|cjs|sh|ps1)$/.test(name) ||
      ['AGENTS.md', 'CLAUDE.md', 'README.md', 'CHANGELOG.md'].includes(name)
    ) {
      result.push(child);
    }
  }
  return result;
}

function containsLegacyPathReference(content: string, repositoryPath: string): boolean {
  const escaped = repositoryPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pathCharacter = '\\p{L}\\p{N}._/-';
  const trailingBoundary = `(?=$|[^${pathCharacter}]|\\.+(?=$|[^${pathCharacter}]))`;
  return new RegExp(`(?:^|[^${pathCharacter}])${escaped}${trailingBoundary}`, 'imu').test(content);
}

function migrationManifest(root: string): MigrationManifest {
  const value = readYaml(root, MIGRATION_MANIFEST);
  validateWithSchema(root, value, 'document-path-migration.schema.json', MIGRATION_MANIFEST);
  return value as MigrationManifest;
}

export function verifyMigration(root: string): { phase: string; entries: number } {
  const manifest = migrationManifest(root);
  if (manifest.entries.length !== manifest.baseline_document_count) {
    throw new Error(
      `Migration manifest has ${manifest.entries.length} entries; expected ${manifest.baseline_document_count}.`,
    );
  }
  ensureUnique(
    manifest.entries.map((entry) => entry.id),
    'migration entry id',
  );
  ensureUnique(
    manifest.entries.map((entry) => entry.old_path),
    'migration old path',
  );
  ensureUnique(
    manifest.entries.map((entry) => entry.document_id),
    'migration document id',
  );
  for (const entry of manifest.entries) {
    validateRepositoryPath(entry.old_path, `migration ${entry.id} old_path`);
    validateRepositoryPath(entry.new_path, `migration ${entry.id} new_path`);
    if (manifest.phase === 'planning') {
      if (!existsSync(join(root, entry.old_path))) {
        throw new Error(`Planning source is missing: ${entry.old_path}`);
      }
    } else {
      if (!existsSync(join(root, entry.new_path))) {
        throw new Error(`Migrated target is missing: ${entry.new_path}`);
      }
      if (entry.old_path !== entry.new_path && existsSync(join(root, entry.old_path))) {
        throw new Error(`Legacy migration source still exists: ${entry.old_path}`);
      }
    }
  }
  if (manifest.phase === 'migrated') {
    const exceptions = new Set([MIGRATION_MANIFEST, ...(manifest.reference_exceptions ?? [])]);
    const movedOldPaths = manifest.entries
      .filter((entry) => entry.old_path !== entry.new_path)
      .map((entry) => entry.old_path);
    for (const file of walkTextFiles(root)) {
      if (exceptions.has(file)) continue;
      const content = readFileSync(join(root, file), 'utf8');
      const legacy = movedOldPaths.find((path) => containsLegacyPathReference(content, path));
      if (legacy) throw new Error(`Legacy path reference ${legacy} remains in ${file}.`);
    }
  }
  return { phase: manifest.phase, entries: manifest.entries.length };
}

export function verifyDocumentation(root: string): VerificationResult {
  const schemas = schemaPaths(root);
  for (const schema of schemas) compileSchema(root, schema);
  verifyMigration(root);
  validateMemoryBankTopology(root);
  validateModuleTelemetryBoundary(root);
  const canonical = loadCanonical(root);
  if (!canonical) {
    throw new Error(`Canonical governance control plane is missing: ${CONTROL_PLANE}.`);
  }
  const map: DocumentMap = {
    schema: 'openslack.document_map.v1',
    authorities: canonical.controlPlane.authorities,
    documents: canonical.controlPlane.documents,
  };
  const documents = validateDocumentMap(root, map, canonical.controlPlane);
  validateLinks(root, collectMarkdownFiles(root, map.documents));
  const generated = verifyGenerated(root, canonical);
  const taskClaimC0 = map.documents.some(
    (document) => document.id === 'architecture-task-claim-v2-c0' && document.status === 'active',
  )
    ? verifyTaskClaimC0(root)
    : undefined;
  return { schemas: schemas.length, documents, generated, ...(taskClaimC0 ? { taskClaimC0 } : {}) };
}

export function repositoryPathFromAbsolute(root: string, absolutePath: string): string {
  const value = relative(root, resolve(absolutePath)).split(sep).join('/');
  validateRepositoryPath(value);
  return value;
}
