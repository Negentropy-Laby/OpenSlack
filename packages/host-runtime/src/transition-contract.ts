import type { HostModuleDescriptor } from './module-catalog.js';
import type { RuntimeModuleState } from './runtime.js';
import { codePointLength, validMultilineText, validSingleLineText } from './validation.js';

export const HOST_MODULE_TRANSITION_REQUEST_SCHEMA =
  'openslack.host_module_transition_request.v1' as const;
export const HOST_MODULE_TRANSITION_RECEIPT_SCHEMA =
  'openslack.host_module_transition_receipt.v1' as const;
export const HOST_MODULE_DESIRED_STATE_SCHEMA = 'openslack.host_module_desired_state.v1' as const;

const TRANSITION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const MODULE_ID_PATTERN = /^[a-z][a-zA-Z0-9]*(?:[.:-][a-zA-Z0-9]+)*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SAFE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,95}$/;

export type HostModuleTransitionAction = 'activate' | 'replace' | 'deactivate';
export type HostModuleTransitionOutcome =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'applied'
  | 'failed'
  | 'reconciliation_required';

export interface HostModuleTransitionRequest {
  readonly schema?: typeof HOST_MODULE_TRANSITION_REQUEST_SCHEMA;
  readonly transitionId: string;
  readonly moduleId: string;
  readonly version: string;
  readonly action: HostModuleTransitionAction;
  readonly workflowRunId?: string;
  readonly workflowStepId?: string;
  readonly reason?: string;
}

export interface HostModuleTransitionReceipt {
  readonly schema: typeof HOST_MODULE_TRANSITION_RECEIPT_SCHEMA;
  readonly transitionId: string;
  readonly moduleId: string;
  readonly version: string;
  readonly action: HostModuleTransitionAction;
  readonly outcome: HostModuleTransitionOutcome;
  readonly generation?: number;
  readonly observedState?: RuntimeModuleState;
  readonly errorCode?: string;
  readonly approvalRef?: string;
  readonly workflowRunId?: string;
  readonly workflowStepId?: string;
  readonly reason?: string;
  readonly appliedAt?: string;
}

export interface HostModuleDesiredRecord {
  readonly version: string;
  readonly state: 'active' | 'inactive';
  readonly transitionId: string;
  readonly updatedAt: string;
  readonly generation?: number;
}

export interface HostModuleDesiredState {
  readonly schema: typeof HOST_MODULE_DESIRED_STATE_SCHEMA;
  readonly records: Readonly<Record<string, HostModuleDesiredRecord>>;
}

export interface HostModuleApprovalDecision {
  readonly approved: boolean;
  readonly approvalRef?: string;
  readonly reasonCode?: string;
}

export interface HostModuleApprovalPort {
  authorize(
    request: HostModuleTransitionRequest,
    context: { readonly descriptor: HostModuleDescriptor; readonly signal?: AbortSignal },
  ): Promise<HostModuleApprovalDecision>;
}

export interface HostModuleAuditEvent {
  readonly type: 'host_module.transition';
  readonly transitionId: string;
  readonly moduleId: string;
  readonly version: string;
  readonly action: HostModuleTransitionAction;
  readonly outcome: HostModuleTransitionOutcome;
  readonly errorCode?: string;
  readonly generation?: number;
  readonly workflowRunId?: string;
  readonly workflowStepId?: string;
  readonly observedAt: string;
}

export interface HostModuleAuditPort {
  record(event: HostModuleAuditEvent): void | Promise<void>;
}

export class HostModuleError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'HostModuleError';
    this.code = code;
  }
}

function boundedString(value: unknown, max: number): value is string {
  return validSingleLineText(value, max) && value.length > 0;
}

function optionalBoundedString(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (!validSingleLineText(value, max) || value.length === 0) {
    throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
  }
  return value;
}

function optionalReason(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!validMultilineText(value, 500) || codePointLength(value) === 0) {
    throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
  }
  return value;
}

function validTransitionId(value: unknown): value is string {
  return boundedString(value, 160) && value !== 'pending' && TRANSITION_ID_PATTERN.test(value);
}

function validVersion(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 80 &&
    VERSION_PATTERN.test(value)
  );
}

export function normalizeTransitionRequest(input: unknown): HostModuleTransitionRequest {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
  }
  const raw = input as Record<string, unknown>;
  const allowed = new Set([
    'schema',
    'transitionId',
    'moduleId',
    'version',
    'action',
    'workflowRunId',
    'workflowStepId',
    'reason',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
  }
  if (raw.schema !== undefined && raw.schema !== HOST_MODULE_TRANSITION_REQUEST_SCHEMA) {
    throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
  }
  if (
    !validTransitionId(raw.transitionId) ||
    typeof raw.moduleId !== 'string' ||
    !MODULE_ID_PATTERN.test(raw.moduleId) ||
    raw.moduleId.length > 96 ||
    !validVersion(raw.version) ||
    (raw.action !== 'activate' && raw.action !== 'replace' && raw.action !== 'deactivate')
  ) {
    throw new HostModuleError('HOST_MODULE_REQUEST_INVALID');
  }
  return Object.freeze({
    schema: HOST_MODULE_TRANSITION_REQUEST_SCHEMA,
    transitionId: raw.transitionId,
    moduleId: raw.moduleId,
    version: raw.version,
    action: raw.action,
    ...(optionalBoundedString(raw.workflowRunId, 160) !== undefined
      ? { workflowRunId: raw.workflowRunId as string }
      : {}),
    ...(optionalBoundedString(raw.workflowStepId, 160) !== undefined
      ? { workflowStepId: raw.workflowStepId as string }
      : {}),
    ...(optionalReason(raw.reason) !== undefined ? { reason: raw.reason as string } : {}),
  });
}

export function safeHostModuleCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && SAFE_CODE_PATTERN.test(value) ? value : fallback;
}

export function validateReceipt(value: unknown): HostModuleTransitionReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HostModuleError('HOST_MODULE_STATE_INVALID');
  }
  const raw = value as Record<string, unknown>;
  if (
    raw.schema !== HOST_MODULE_TRANSITION_RECEIPT_SCHEMA ||
    !validTransitionId(raw.transitionId) ||
    typeof raw.moduleId !== 'string' ||
    !MODULE_ID_PATTERN.test(raw.moduleId) ||
    !validVersion(raw.version) ||
    typeof raw.action !== 'string' ||
    !['activate', 'replace', 'deactivate'].includes(raw.action) ||
    typeof raw.outcome !== 'string' ||
    !['pending', 'approved', 'rejected', 'applied', 'failed', 'reconciliation_required'].includes(
      raw.outcome,
    )
  ) {
    throw new HostModuleError('HOST_MODULE_STATE_INVALID');
  }
  for (const field of ['workflowRunId', 'workflowStepId'] as const) {
    if (raw[field] !== undefined && !boundedString(raw[field], 160)) {
      throw new HostModuleError('HOST_MODULE_STATE_INVALID');
    }
  }
  if (raw.reason !== undefined && !validMultilineText(raw.reason, 500)) {
    throw new HostModuleError('HOST_MODULE_STATE_INVALID');
  }
  if (
    raw.approvalRef !== undefined &&
    (typeof raw.approvalRef !== 'string' || !boundedString(raw.approvalRef, 160))
  ) {
    throw new HostModuleError('HOST_MODULE_STATE_INVALID');
  }
  if (
    raw.generation !== undefined &&
    (typeof raw.generation !== 'number' ||
      !Number.isSafeInteger(raw.generation) ||
      raw.generation < 0)
  ) {
    throw new HostModuleError('HOST_MODULE_STATE_INVALID');
  }
  return Object.freeze(raw as unknown as HostModuleTransitionReceipt);
}

export function validateDesiredState(value: unknown): HostModuleDesiredState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HostModuleError('HOST_MODULE_STATE_INVALID');
  }
  const raw = value as Record<string, unknown>;
  if (
    raw.schema !== HOST_MODULE_DESIRED_STATE_SCHEMA ||
    typeof raw.records !== 'object' ||
    raw.records === null ||
    Array.isArray(raw.records)
  ) {
    throw new HostModuleError('HOST_MODULE_STATE_INVALID');
  }
  const records: Record<string, HostModuleDesiredRecord> = Object.create(null) as Record<
    string,
    HostModuleDesiredRecord
  >;
  for (const [moduleId, record] of Object.entries(raw.records as Record<string, unknown>)) {
    if (
      !MODULE_ID_PATTERN.test(moduleId) ||
      typeof record !== 'object' ||
      record === null ||
      Array.isArray(record)
    ) {
      throw new HostModuleError('HOST_MODULE_STATE_INVALID');
    }
    const valueRecord = record as Record<string, unknown>;
    if (
      !validVersion(valueRecord.version) ||
      (valueRecord.state !== 'active' && valueRecord.state !== 'inactive') ||
      !validTransitionId(valueRecord.transitionId) ||
      !boundedString(valueRecord.updatedAt, 64) ||
      (valueRecord.generation !== undefined &&
        (typeof valueRecord.generation !== 'number' ||
          !Number.isSafeInteger(valueRecord.generation) ||
          valueRecord.generation < 0))
    ) {
      throw new HostModuleError('HOST_MODULE_STATE_INVALID');
    }
    records[moduleId] = {
      version: valueRecord.version,
      state: valueRecord.state,
      transitionId: valueRecord.transitionId,
      updatedAt: valueRecord.updatedAt,
      ...(valueRecord.generation !== undefined ? { generation: valueRecord.generation } : {}),
    };
  }
  return Object.freeze({
    schema: HOST_MODULE_DESIRED_STATE_SCHEMA,
    records: Object.freeze(records),
  });
}

export function createReceipt(
  request: HostModuleTransitionRequest,
  outcome: HostModuleTransitionOutcome,
  fields: {
    generation?: number;
    observedState?: RuntimeModuleState;
    errorCode?: string;
    approvalRef?: string;
    appliedAt?: string;
  } = {},
): HostModuleTransitionReceipt {
  return Object.freeze({
    schema: HOST_MODULE_TRANSITION_RECEIPT_SCHEMA,
    transitionId: request.transitionId,
    moduleId: request.moduleId,
    version: request.version,
    action: request.action,
    outcome,
    ...(fields.generation !== undefined ? { generation: fields.generation } : {}),
    ...(fields.observedState !== undefined ? { observedState: fields.observedState } : {}),
    ...(fields.errorCode !== undefined
      ? { errorCode: safeHostModuleCode(fields.errorCode, 'HOST_MODULE_TRANSITION_FAILED') }
      : {}),
    ...(fields.approvalRef !== undefined ? { approvalRef: fields.approvalRef } : {}),
    ...(request.workflowRunId ? { workflowRunId: request.workflowRunId } : {}),
    ...(request.workflowStepId ? { workflowStepId: request.workflowStepId } : {}),
    ...(fields.appliedAt ? { appliedAt: fields.appliedAt } : {}),
    ...(request.reason ? { reason: request.reason } : {}),
  });
}

export function sameTransition(
  request: HostModuleTransitionRequest,
  receipt: HostModuleTransitionReceipt,
): boolean {
  return (
    receipt.transitionId === request.transitionId &&
    receipt.moduleId === request.moduleId &&
    receipt.version === request.version &&
    receipt.action === request.action &&
    receipt.workflowRunId === request.workflowRunId &&
    receipt.workflowStepId === request.workflowStepId &&
    receipt.reason === request.reason
  );
}
