// @openslack/core — Task state machine, claim broker, risk engine, router
export { ClaimBroker, FileClaimBroker } from './claim-broker.js';
export type { Lease, ClaimRequest, ClaimResult } from './claim-broker.js';
export { inferWorkflowPatternId } from './workflow-pattern-inference.js';
export {
  WORKFLOW_IDENTITY,
  WORKFLOW_IDENTITY_DOMAINS,
  WORKFLOW_IDENTITY_PROVENANCES,
  isWorkflowIdentityDigest,
  isWorkflowIdentityDomain,
  isExecutableWorkflowIdentityDomain,
  isWorkflowIdentityProvenance,
} from './workflow-identity-evidence.js';
export type {
  WorkflowIdentityDomain,
  WorkflowIdentityEvidence,
  WorkflowIdentityProvenance,
} from './workflow-identity-evidence.js';
export type { WorkflowPatternId } from './workflow-pattern-inference.js';

export {
  normalizeProcessEnvironment,
  executableCandidates,
  bashCandidates,
  probeBash,
  createProcessResolver,
} from './process-discovery.js';

export { decodeStrictJSON } from './strict-json.js';
export {
  readStableDescriptor,
  digestStableDescriptor,
  capturePortableDirectoryChain,
  stableFileIdentity,
  StableDescriptorError,
} from './stable-descriptor.js';
export {
  parseTaskLinkMarker,
  issueClaimRef,
  isReservedCleanupBranch,
  isValidCleanupBranch,
  isFullGitObjectId,
  type TaskLinkMetadata,
  type TaskLinkResult,
} from './task-link.js';
export { validateGitHubNetwork, githubProxyBypassed } from './github-network.js';
export {
  WORKFLOW_AUTHORING_INPUT_BUDGET,
  WORKFLOW_OUTPUT_SCHEMA_BUDGET,
  WORKFLOW_SPEC_MAX_SOURCE_BYTES,
  WORKFLOW_SPEC_MAX_CANONICAL_DEPTH,
  WORKFLOW_AUTHORING_DRAFT_MAX_DEPTH,
  WORKFLOW_SPEC_MAX_POLICY_TOKENS,
} from './workflow-input-budgets.js';
