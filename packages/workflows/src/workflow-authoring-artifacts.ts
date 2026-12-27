export const WORKFLOW_AUTHORING_PUBLISHED_SCHEMA =
  'openslack.workflow_authoring_published.v1' as const;

export interface WorkflowAuthoringPublishedArtifact {
  readonly schema: typeof WORKFLOW_AUTHORING_PUBLISHED_SCHEMA;
  readonly workflowId: string;
  readonly version: string;
  readonly specDigest: string;
  readonly definitionLockDigest: string;
  readonly capabilityCatalogDigest: string;
  readonly compilerVersion: string;
  readonly sourceHash: string;
  readonly specContent: string;
  readonly moduleContent: string;
  readonly createdAt: string;
}

export interface PublishWorkflowAuthoringArtifactInput {
  readonly workflowId: string;
  readonly version: string;
  readonly specDigest: string;
  readonly definitionLockDigest: string;
  readonly capabilityCatalogDigest: string;
  readonly compilerVersion: string;
  readonly sourceHash: string;
  readonly specContent: string;
  readonly moduleContent: string;
}

/** Durable artifact boundary for remote authoring; records are immutable once published. */
export interface WorkflowAuthoringArtifactRepository {
  publishArtifact(
    input: PublishWorkflowAuthoringArtifactInput,
  ): Promise<WorkflowAuthoringPublishedArtifact>;
  getPublishedArtifact(workflowId: string): Promise<WorkflowAuthoringPublishedArtifact | undefined>;
}
