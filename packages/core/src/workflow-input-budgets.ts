/** Shared structural budgets so MCP input cloning never rejects a spec the WorkflowSpec validator accepts. */
export const WORKFLOW_AUTHORING_INPUT_BUDGET = Object.freeze({
  maxDepth: 160,
  maxNodes: 131_072,
  maxObjectKeys: 4_096,
  maxArrayItems: 4_096,
  maxKeyLength: 160,
});

export const WORKFLOW_OUTPUT_SCHEMA_BUDGET = Object.freeze({
  maxBytes: 64 * 1024,
  maxDepth: 32,
  maxNodes: 4_096,
});

export const WORKFLOW_SPEC_MAX_SOURCE_BYTES = 4 * 1024 * 1024;

export const WORKFLOW_SPEC_MAX_CANONICAL_DEPTH = 96;
export const WORKFLOW_AUTHORING_DRAFT_MAX_DEPTH = 160;
export const WORKFLOW_SPEC_MAX_POLICY_TOKENS = 131_072;
