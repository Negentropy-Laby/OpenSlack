import { createHash } from 'node:crypto';
import { canonicalJson } from './internal/canonical-json.js';
import type { JSONSchemaDefinition, WorkflowBudgetPolicy, WorkflowPermissions } from './types.js';

export const WORKFLOW_SPEC_SCHEMA = 'openslack.workflow_spec.v1' as const;
export const WORKFLOW_SPEC_COMPILER_VERSION = '1.0.0' as const;

export const WORKFLOW_SPEC_LIMITS = Object.freeze({
  maxNodes: 256,
  maxEdges: 512,
  maxPhases: 32,
  maxInputs: 64,
  maxGraphDepth: 2,
  maxLoopIterations: 64,
  maxConcurrency: 16,
  maxAttempts: 3,
  maxNodeOutputBytes: 256 * 1024,
  maxWorkflowOutputBytes: 1024 * 1024,
});

export type WorkflowSpecRisk = 'low' | 'medium' | 'high';

export type WorkflowSpecValue =
  | { kind: 'literal'; value: unknown }
  | { kind: 'input'; name: string; path?: string[] }
  | { kind: 'node'; nodeId: string; path?: string[] }
  | { kind: 'scope'; name: string; path?: string[] };

export type WorkflowSpecPromptPart = string | WorkflowSpecValue;

export type WorkflowSpecCondition =
  | { op: 'exists' | 'truthy'; value: WorkflowSpecValue }
  | {
      op: 'equals' | 'notEquals' | 'gt' | 'gte' | 'lt' | 'lte';
      left: WorkflowSpecValue;
      right: WorkflowSpecValue;
    };

export interface WorkflowSpecPhase {
  id: string;
  title: string;
  detail: string;
}

export interface WorkflowSpecInput {
  type: 'string' | 'number' | 'boolean';
  description?: string;
  default?: string | number | boolean;
  required?: boolean;
}

export interface WorkflowSpecGraph {
  nodes: WorkflowSpecNode[];
}

interface WorkflowSpecNodeBase {
  id: string;
  phase: string;
  description?: string;
  needs?: string[];
}

export interface WorkflowSpecAgentNode extends WorkflowSpecNodeBase {
  kind: 'agent';
  config: {
    prompt: WorkflowSpecPromptPart[];
    schema?: JSONSchemaDefinition;
    agentType?: string;
    model?: string;
    isolation?: 'none' | 'worktree';
    budget?: { tokens?: number; costUsd?: number };
    maxAttempts?: number;
  };
}

export interface WorkflowSpecToolNode extends WorkflowSpecNodeBase {
  kind: 'tool';
  config: {
    capability: string;
    input: Record<string, WorkflowSpecValue>;
    timeoutMs?: number;
    maxAttempts?: number;
  };
}

export interface WorkflowSpecAggregateNode extends WorkflowSpecNodeBase {
  kind: 'aggregate';
  config: {
    fields: Record<string, WorkflowSpecValue>;
  };
}

export interface WorkflowSpecParallelNode extends WorkflowSpecNodeBase {
  kind: 'parallel';
  config: {
    maxConcurrency?: number;
    branches: WorkflowSpecGraph[];
  };
}

export interface WorkflowSpecPipelineNode extends WorkflowSpecNodeBase {
  kind: 'pipeline';
  config: {
    over: WorkflowSpecValue;
    as: string;
    maxConcurrency?: number;
    body: WorkflowSpecGraph;
  };
}

export interface WorkflowSpecBranchNode extends WorkflowSpecNodeBase {
  kind: 'branch';
  config: {
    when: WorkflowSpecCondition;
    then: WorkflowSpecGraph;
    else?: WorkflowSpecGraph;
  };
}

export interface WorkflowSpecBoundedLoopNode extends WorkflowSpecNodeBase {
  kind: 'bounded_loop';
  config: {
    maxIterations: number;
    until: WorkflowSpecCondition;
    body: WorkflowSpecGraph;
  };
}

export interface WorkflowSpecCheckpointNode extends WorkflowSpecNodeBase {
  kind: 'checkpoint';
  config: {
    name: string;
    data?: Record<string, WorkflowSpecValue>;
  };
}

export interface WorkflowSpecSubworkflowNode extends WorkflowSpecNodeBase {
  kind: 'subworkflow';
  config: {
    workflowId: string;
    workflowVersion?: string;
    inputs: Record<string, WorkflowSpecValue>;
  };
}

export type WorkflowSpecNode =
  | WorkflowSpecAgentNode
  | WorkflowSpecToolNode
  | WorkflowSpecAggregateNode
  | WorkflowSpecParallelNode
  | WorkflowSpecPipelineNode
  | WorkflowSpecBranchNode
  | WorkflowSpecBoundedLoopNode
  | WorkflowSpecCheckpointNode
  | WorkflowSpecSubworkflowNode;

export interface WorkflowSpec {
  schema: typeof WORKFLOW_SPEC_SCHEMA;
  id: string;
  version: string;
  description: string;
  phases: WorkflowSpecPhase[];
  inputs: Record<string, WorkflowSpecInput>;
  outputSchema?: JSONSchemaDefinition;
  nodes: WorkflowSpecNode[];
  budgetPolicy?: WorkflowBudgetPolicy;
}

export interface WorkflowSpecDerivedPolicy {
  permissions: WorkflowPermissions;
  sideEffects: string[];
  risk: WorkflowSpecRisk;
  trustRequirement: 'untrusted' | 'trusted';
}

export interface WorkflowSpecDiagnostic {
  code: string;
  path: string;
  message: string;
}

export interface WorkflowSpecValidationResult {
  ok: boolean;
  diagnostics: WorkflowSpecDiagnostic[];
  spec?: WorkflowSpec;
  canonical?: string;
  specDigest?: string;
  derived?: WorkflowSpecDerivedPolicy;
}

export interface WorkflowSpecDigestParts {
  specDigest: string;
  compilerVersion: string;
  capabilityCatalogDigest: string;
}

export function hashWorkflowSpecCanonical(canonical: string): string {
  const digest = createHash('sha256')
    .update('openslack.workflow_spec.spec.v1\0', 'utf8')
    .update(canonical, 'utf8')
    .digest('hex');
  return `sha256:${digest}`;
}

export function canonicalWorkflowSpec(value: unknown): string {
  return canonicalJson(value, { maxDepth: 96 });
}

export function computeWorkflowSpecDigest(value: unknown): string {
  return hashWorkflowSpecCanonical(canonicalWorkflowSpec(value));
}

export function computeCapabilityCatalogDigest(descriptors: readonly unknown[]): string {
  const canonical = canonicalJson(descriptors, { maxDepth: 96 });
  const digest = createHash('sha256')
    .update('openslack.workflow_spec.capability_catalog.v1\0', 'utf8')
    .update(canonical, 'utf8')
    .digest('hex');
  return `sha256:${digest}`;
}

export function computeDefinitionLockDigest(parts: WorkflowSpecDigestParts): string {
  const canonical = canonicalJson(parts, { maxDepth: 8 });
  const digest = createHash('sha256')
    .update('openslack.workflow_spec.definition_lock.v1\0', 'utf8')
    .update(canonical, 'utf8')
    .digest('hex');
  return `sha256:${digest}`;
}

export function cloneWorkflowSpecValue<T>(value: T): T {
  return JSON.parse(canonicalJson(value, { maxDepth: 96 })) as T;
}
