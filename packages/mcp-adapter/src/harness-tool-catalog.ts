import { getOpenSlackToolCatalog } from './tool-catalog.js';
import type {
  OpenSlackReadToolName,
  OpenSlackMutationToolName,
  OpenSlackWorkflowAuthoringToolName,
} from './tool-catalog.js';

// A reviewed subset, deliberately independent of future additions to the host.
// Definitions and schemas still come from the host's canonical catalog.
const reads = Object.freeze([
  'openslack_get_executive_overview',
  'openslack_list_work_items',
  'openslack_get_work_room',
  'openslack_get_activity',
  'openslack_get_workflow_progress',
  'openslack_get_pr_readiness',
  'openslack_list_pending_approvals',
  'openslack_get_business_outcomes',
  'openslack_get_notification_status',
  'openslack_list_scenarios',
  'openslack_query_graph',
  'openslack_explain_graph',
] as const satisfies readonly OpenSlackReadToolName[]);
const mutations = Object.freeze([
  'openslack_preview_scenario',
  'openslack_preview_workflow',
  'openslack_confirm_plan',
  'openslack_cancel_plan',
] as const satisfies readonly OpenSlackMutationToolName[]);
const workflowAuthoring = Object.freeze([
  'openslack_list_workflow_capabilities',
  'openslack_list_workflow_templates',
  'openslack_create_workflow_draft',
  'openslack_get_workflow_draft',
  'openslack_update_workflow_draft',
  'openslack_validate_workflow_draft',
  'openslack_preview_workflow_draft',
  'openslack_dry_run_workflow_draft',
  'openslack_publish_workflow_draft',
] as const satisfies readonly OpenSlackWorkflowAuthoringToolName[]);

/** Host-owned metadata only; this leaf contains no transport or execution authority. */
export function getReviewedHarnessToolCatalog(mode: 'read-only' | 'task' | 'workflow-authoring') {
  const catalog = getOpenSlackToolCatalog({
    includeDemoReset: false,
    includeGovernedMutations: mode === 'task',
    includeWorkflowAuthoring: mode === 'workflow-authoring',
  });
  const names: readonly string[] =
    mode === 'task'
      ? [...reads, ...mutations]
      : mode === 'workflow-authoring'
        ? [...reads, ...workflowAuthoring]
        : reads;
  return Object.freeze(
    names.map((name) => {
      const selected = catalog.find((tool) => tool.name === name);
      if (!selected)
        throw new TypeError('Reviewed Harness tool is absent from the canonical catalog');
      return selected;
    }),
  );
}
