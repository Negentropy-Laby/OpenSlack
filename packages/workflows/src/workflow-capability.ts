import {
  RepositoryToolExecutor,
  ToolGuard,
  type AgentPermissionProfile,
  type RunRecorder,
} from '@openslack/agent-runtime';
import type { ExecutionMode, JSONSchemaDefinition, WorkflowPermissions } from './types.js';
import { computeCapabilityCatalogDigest, type WorkflowSpecRisk } from './workflow-spec.js';
import { firstJsonSchemaIssue, validateJsonSchemaSubset } from './workflow-json-schema.js';

export type WorkflowCapabilityBinding =
  | 'repo.read'
  | 'repo.search'
  | 'repo.diff'
  | 'openslack.prms.classify'
  | 'openslack.task.preview'
  | 'openslack.host_module.inspect'
  | 'openslack.host_module.transition';

export interface WorkflowCapabilityDefinition {
  id: string;
  description: string;
  inputSchema: JSONSchemaDefinition;
  outputSchema: JSONSchemaDefinition;
  permissions: WorkflowPermissions;
  effects: string[];
  risk: WorkflowSpecRisk;
  readOnly: boolean;
  supportsDryRun: boolean;
  idempotency: 'not_applicable' | 'required' | 'optional';
  timeoutMs: number;
  maxOutputBytes: number;
  binding: WorkflowCapabilityBinding;
}

export type WorkflowCapabilityDescriptor = Omit<WorkflowCapabilityDefinition, 'binding'>;

const REPOSITORY_OUTPUT_SCHEMA: JSONSchemaDefinition = {
  type: 'object',
  additionalProperties: true,
  required: ['ok', 'data'],
  properties: {
    ok: { const: true },
    data: { type: 'object' },
    truncated: { type: 'boolean' },
  },
};

const WORKFLOW_CAPABILITY_DEFINITIONS: readonly WorkflowCapabilityDefinition[] = Object.freeze([
  {
    id: 'repo.read',
    description: 'Read a bounded UTF-8 text file inside the workspace root.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } },
    },
    outputSchema: REPOSITORY_OUTPUT_SCHEMA,
    permissions: { filesystem: ['read'] },
    effects: [],
    risk: 'low',
    readOnly: true,
    supportsDryRun: true,
    idempotency: 'not_applicable',
    timeoutMs: 30_000,
    maxOutputBytes: 256 * 1024,
    binding: 'repo.read',
  },
  {
    id: 'repo.search',
    description: 'Search bounded text files inside the workspace root for a literal string.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500 },
        path: { type: 'string', minLength: 1, maxLength: 4096 },
      },
    },
    outputSchema: REPOSITORY_OUTPUT_SCHEMA,
    permissions: { filesystem: ['read'] },
    effects: [],
    risk: 'low',
    readOnly: true,
    supportsDryRun: true,
    idempotency: 'not_applicable',
    timeoutMs: 30_000,
    maxOutputBytes: 256 * 1024,
    binding: 'repo.search',
  },
  {
    id: 'repo.diff',
    description: 'Read a bounded git diff from the workspace.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } },
    },
    outputSchema: REPOSITORY_OUTPUT_SCHEMA,
    permissions: { filesystem: ['read'], git: ['read'] },
    effects: [],
    risk: 'low',
    readOnly: true,
    supportsDryRun: true,
    idempotency: 'not_applicable',
    timeoutMs: 30_000,
    maxOutputBytes: 256 * 1024,
    binding: 'repo.diff',
  },
  {
    id: 'openslack.prms.classify',
    description: 'Classify file paths into Green, Yellow, and Red risk zones.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['paths'],
      properties: {
        paths: {
          type: 'array',
          maxItems: 1000,
          items: { type: 'string', minLength: 1, maxLength: 4096 },
        },
      },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['green', 'yellow', 'red'],
      properties: {
        green: { type: 'array', items: { type: 'string' } },
        yellow: { type: 'array', items: { type: 'string' } },
        red: { type: 'array', items: { type: 'string' } },
      },
    },
    permissions: { openslack: ['prms:classify'] },
    effects: [],
    risk: 'low',
    readOnly: true,
    supportsDryRun: true,
    idempotency: 'not_applicable',
    timeoutMs: 10_000,
    maxOutputBytes: 128 * 1024,
    binding: 'openslack.prms.classify',
  },
  {
    id: 'openslack.task.preview',
    description: 'Create a pure preview of a task issue payload without creating GitHub state.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['issueData'],
      properties: { issueData: { type: 'object' } },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['preview', 'data'],
      properties: { preview: { const: true }, data: { type: 'object' } },
    },
    permissions: { openslack: ['task:preview'] },
    effects: [],
    risk: 'low',
    readOnly: true,
    supportsDryRun: true,
    idempotency: 'not_applicable',
    timeoutMs: 10_000,
    maxOutputBytes: 128 * 1024,
    binding: 'openslack.task.preview',
  },
  {
    id: 'openslack.host_module.inspect',
    description: 'Inspect the trusted host module catalog, active state, and desired state.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['moduleId'],
      properties: {
        moduleId: { type: 'string', minLength: 1, maxLength: 96 },
        version: { type: 'string', minLength: 1, maxLength: 80 },
      },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['moduleId'],
      properties: { moduleId: { type: 'string' } },
    },
    permissions: { openslack: ['host_module:inspect'] },
    effects: [],
    risk: 'low',
    readOnly: true,
    supportsDryRun: true,
    idempotency: 'not_applicable',
    timeoutMs: 5_000,
    maxOutputBytes: 64 * 1024,
    binding: 'openslack.host_module.inspect',
  },
  {
    id: 'openslack.host_module.transition',
    description:
      'Request one governed trusted host-module transition (activate, replace, or deactivate) by catalog identity.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['transitionId', 'moduleId', 'version', 'action'],
      properties: {
        transitionId: {
          type: 'string',
          minLength: 1,
          maxLength: 160,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$',
        },
        moduleId: {
          type: 'string',
          minLength: 1,
          maxLength: 96,
          pattern: '^[a-z][a-zA-Z0-9]*(?:[.:-][a-zA-Z0-9]+)*$',
        },
        version: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          pattern: '^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$',
        },
        action: { type: 'string', enum: ['activate', 'replace', 'deactivate'] },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
      },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['schema', 'transitionId', 'moduleId', 'version', 'action', 'outcome'],
      properties: {
        schema: { const: 'openslack.host_module_transition_receipt.v1' },
        transitionId: { type: 'string' },
        moduleId: { type: 'string' },
        version: { type: 'string' },
        action: { enum: ['activate', 'replace', 'deactivate'] },
        outcome: {
          enum: ['pending', 'approved', 'rejected', 'applied', 'failed', 'reconciliation_required'],
        },
      },
    },
    permissions: { openslack: ['host_module:transition'] },
    effects: ['openslack.host_module.transition'],
    risk: 'medium',
    readOnly: false,
    supportsDryRun: false,
    idempotency: 'required',
    timeoutMs: 120_000,
    maxOutputBytes: 64 * 1024,
    binding: 'openslack.host_module.transition',
  },
] as WorkflowCapabilityDefinition[]);

const BY_ID = new Map(
  WORKFLOW_CAPABILITY_DEFINITIONS.map((definition) => [definition.id, definition]),
);

export function listWorkflowCapabilityDefinitions(): readonly WorkflowCapabilityDefinition[] {
  return WORKFLOW_CAPABILITY_DEFINITIONS;
}

export function getWorkflowCapabilityDefinition(
  id: string,
): WorkflowCapabilityDefinition | undefined {
  return BY_ID.get(id);
}

export function listWorkflowCapabilityDescriptors(): readonly WorkflowCapabilityDescriptor[] {
  return WORKFLOW_CAPABILITY_DEFINITIONS.map(({ binding: _binding, ...descriptor }) => descriptor);
}

export function workflowCapabilityCatalogDigest(): string {
  return computeCapabilityCatalogDigest(listWorkflowCapabilityDescriptors());
}

export interface WorkflowCapabilityHost {
  readonly rootDir: string;
  readonly runId: string;
  readonly mode: ExecutionMode;
  readonly signal?: AbortSignal;
  readonly prmsClassify: (paths: string[]) => Promise<unknown>;
  readonly taskPreview: (issueData: unknown) => Promise<unknown>;
  readonly hostModuleInspect?: (
    input: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<unknown>;
}

export interface WorkflowHostModulePort {
  inspectModule(
    input: { readonly moduleId: string; readonly version?: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<unknown>;
  requestTransition(
    request: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly executionTimeoutMs?: number },
  ): Promise<unknown>;
}

export interface PreparedHostModuleTransitionRequest {
  readonly transitionId: string;
  readonly moduleId: string;
  readonly version: string;
  readonly action: 'activate' | 'replace' | 'deactivate';
  readonly reason?: string;
  readonly workflowRunId: string;
}

const HOST_MODULE_TRANSITION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const HOST_MODULE_ID = /^[a-z][a-zA-Z0-9]*(?:[.:-][a-zA-Z0-9]+)*$/u;
const HOST_MODULE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const HOST_MODULE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function validReason(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    [...value].length <= 500 &&
    !hasLoneSurrogate(value) &&
    !HOST_MODULE_CONTROL.test(value)
  );
}

function validSingleLine(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !hasLoneSurrogate(value) &&
    [...value].length <= maximum &&
    !SINGLE_LINE_CONTROL.test(value)
  );
}

export function prepareHostModuleTransitionRequest(
  input: unknown,
  runId: string,
): PreparedHostModuleTransitionRequest {
  const definition = getWorkflowCapabilityDefinition('openslack.host_module.transition');
  if (!definition) throw new Error('WORKFLOW_CAPABILITY_UNKNOWN: openslack.host_module.transition');
  const issue = firstJsonSchemaIssue(definition.inputSchema, input, 'input');
  if (issue) {
    throw new Error(`WORKFLOW_CAPABILITY_INPUT_INVALID: ${definition.id}: ${issue}`);
  }
  const raw = input as Record<string, unknown>;
  if (
    typeof raw.transitionId !== 'string' ||
    raw.transitionId === 'pending' ||
    !HOST_MODULE_TRANSITION_ID.test(raw.transitionId) ||
    typeof raw.moduleId !== 'string' ||
    !HOST_MODULE_ID.test(raw.moduleId) ||
    typeof raw.version !== 'string' ||
    raw.version.length > 80 ||
    !HOST_MODULE_VERSION.test(raw.version) ||
    (raw.action !== 'activate' && raw.action !== 'replace' && raw.action !== 'deactivate') ||
    !validSingleLine(runId, 160) ||
    (raw.reason !== undefined && !validReason(raw.reason))
  ) {
    throw new Error(`WORKFLOW_CAPABILITY_INPUT_INVALID: ${definition.id}: input is invalid`);
  }
  return Object.freeze({
    transitionId: raw.transitionId,
    moduleId: raw.moduleId,
    version: raw.version,
    action: raw.action,
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    workflowRunId: runId,
  });
}

export function validateWorkflowCapabilityResult(capabilityId: string, result: unknown): unknown {
  const definition = getWorkflowCapabilityDefinition(capabilityId);
  if (!definition) throw new Error(`WORKFLOW_CAPABILITY_UNKNOWN: ${capabilityId}`);
  const outputIssues = validateJsonSchemaSubset(definition.outputSchema, result, 'output');
  if (outputIssues.length > 0) {
    throw new Error(
      `WORKFLOW_CAPABILITY_OUTPUT_INVALID: ${definition.id}: ${outputIssues[0]!.path}: ${outputIssues[0]!.message}`,
    );
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(result ?? null), 'utf8');
  if (serializedBytes > definition.maxOutputBytes) {
    throw new Error(`WORKFLOW_CAPABILITY_OUTPUT_TOO_LARGE: ${definition.id}`);
  }
  return result;
}

function noopRecorder(): RunRecorder {
  const unsupported = (): never => {
    throw new Error('Workflow capability repository recorder only supports tool evidence.');
  };
  return {
    start: unsupported,
    reject: unsupported,
    progress: () => undefined,
    toolCall: () => undefined,
    toolResult: () => undefined,
    chargeUsage: unsupported,
    complete: unsupported,
    fail: unsupported,
    cancel: unsupported,
  };
}

export function createRepositoryCapabilityExecutor(
  rootDir: string,
  runId: string,
): RepositoryToolExecutor {
  const profile: AgentPermissionProfile = {
    allowedTools: ['repo.read', 'repo.search', 'repo.diff'],
    deniedTools: ['repo.apply_patch'],
    permissionMode: 'strict',
    canApprovePR: false,
    canMerge: false,
    canReadSecrets: false,
    canBypassRulesets: false,
    acceptEdits: false,
    isReadOnly: true,
  };
  const recorder = noopRecorder();
  const guard = new ToolGuard(profile, recorder, runId);
  return new RepositoryToolExecutor({
    rootPath: rootDir,
    toolGuard: guard,
    recorder,
    runId,
    maxReadBytes: 64 * 1024,
    maxSearchFiles: 500,
    maxSearchMatches: 100,
    maxSearchDirectories: 500,
    maxDiffBytes: 128 * 1024,
  });
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  return new Promise<T>((resolve, reject) => {
    const fail = (error: Error) => {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      reject(error);
    };
    const abort = () => fail(new Error(`WORKFLOW_CAPABILITY_ABORTED: ${label}`));
    if (signal?.aborted) {
      abort();
      return;
    }
    onAbort = abort;
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => fail(new Error(`WORKFLOW_CAPABILITY_TIMEOUT: ${label}`)), timeoutMs);
    promise.then(
      (value) => {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => fail(error instanceof Error ? error : new Error(String(error))),
    );
  });
}

export interface WorkflowCapabilityInvocation {
  readonly capabilityId: string;
  readonly input: unknown;
  readonly timeoutMs?: number;
  readonly repositoryExecutor?: RepositoryToolExecutor;
}

export async function invokeWorkflowCapability(
  invocation: WorkflowCapabilityInvocation,
  host: WorkflowCapabilityHost,
): Promise<unknown> {
  const definition = getWorkflowCapabilityDefinition(invocation.capabilityId);
  if (!definition) {
    throw new Error(`WORKFLOW_CAPABILITY_UNKNOWN: ${invocation.capabilityId}`);
  }
  if (host.mode === 'validate' || host.mode === 'preview') {
    throw new Error(
      `WORKFLOW_CAPABILITY_MODE_DENIED: ${definition.id} is not executable in ${host.mode} mode`,
    );
  }
  if (host.mode === 'dry-run' && !definition.supportsDryRun) {
    throw new Error(`WORKFLOW_CAPABILITY_DRY_RUN_DENIED: ${definition.id}`);
  }
  if (!definition.readOnly || definition.effects.length > 0) {
    throw new Error(`WORKFLOW_CAPABILITY_WRITE_DISABLED: ${definition.id}`);
  }
  const inputError = firstJsonSchemaIssue(definition.inputSchema, invocation.input, 'input');
  if (inputError) {
    throw new Error(`WORKFLOW_CAPABILITY_INPUT_INVALID: ${definition.id}: ${inputError}`);
  }
  const timeoutMs = Math.min(definition.timeoutMs, invocation.timeoutMs ?? definition.timeoutMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`WORKFLOW_CAPABILITY_TIMEOUT_INVALID: ${definition.id}`);
  }
  let result: unknown;
  switch (definition.binding) {
    case 'repo.read':
    case 'repo.search':
    case 'repo.diff': {
      const executor = invocation.repositoryExecutor;
      if (!executor) {
        throw new Error(`WORKFLOW_CAPABILITY_REPOSITORY_UNAVAILABLE: ${definition.id}`);
      }
      const deadlineAt = Date.now() + timeoutMs;
      result = await withTimeout(
        executor.execute(definition.binding, invocation.input, {
          signal: host.signal,
          deadlineAt,
          maxResultBytes: definition.maxOutputBytes,
        }),
        timeoutMs,
        host.signal,
        definition.id,
      );
      break;
    }
    case 'openslack.prms.classify': {
      const input = invocation.input as { paths: string[] };
      result = await withTimeout(
        host.prmsClassify(input.paths),
        timeoutMs,
        host.signal,
        definition.id,
      );
      break;
    }
    case 'openslack.task.preview': {
      const input = invocation.input as { issueData: unknown };
      result = await withTimeout(
        host.taskPreview(input.issueData),
        timeoutMs,
        host.signal,
        definition.id,
      );
      break;
    }
    case 'openslack.host_module.inspect': {
      if (!host.hostModuleInspect) {
        throw new Error(`WORKFLOW_CAPABILITY_HOST_MODULE_UNAVAILABLE: ${definition.id}`);
      }
      result = await withTimeout(
        host.hostModuleInspect(invocation.input as Record<string, unknown>, {
          ...(host.signal ? { signal: host.signal } : {}),
        }),
        timeoutMs,
        host.signal,
        definition.id,
      );
      break;
    }
  }
  return validateWorkflowCapabilityResult(definition.id, result);
}
