import { describe, expect, it } from 'vitest';
import {
  OPENSLACK_READ_TOOL_NAMES,
  OPENSLACK_TOOL_CATALOG_COMPOSITION,
  OPENSLACK_WORKFLOW_APPROVAL_TOOL_NAMES,
  OPENSLACK_WORKFLOW_AUTHORING_COMPOSITION,
  OPENSLACK_WORKFLOW_AUTHORING_TOOL_NAMES,
  assertNominalOpenSlackToolCatalog,
  getOpenSlackToolCatalog,
  getOpenSlackWorkflowAuthoringToolDefinition,
  isOpenSlackWorkflowAuthoringToolName,
  validateToolInput,
} from '../index.js';

describe('workflow-authoring MCP catalog profile', () => {
  it('keeps existing profiles unchanged and adds a 21-tool authoring profile', () => {
    const readOnly = getOpenSlackToolCatalog({ includeDemoReset: false });
    const agentBound = getOpenSlackToolCatalog({
      includeDemoReset: false,
      includeGovernedMutations: true,
    });
    const humanAttested = getOpenSlackToolCatalog({
      includeDemoReset: false,
      includeGovernedMutations: true,
      includeWorkflowApproval: true,
    });
    const authoring = getOpenSlackToolCatalog({
      includeDemoReset: false,
      includeWorkflowAuthoring: true,
    });

    expect(readOnly).toHaveLength(OPENSLACK_TOOL_CATALOG_COMPOSITION.profiles.productionReadOnly);
    expect(agentBound).toHaveLength(OPENSLACK_TOOL_CATALOG_COMPOSITION.profiles.agentBound);
    expect(humanAttested).toHaveLength(OPENSLACK_TOOL_CATALOG_COMPOSITION.profiles.humanAttested);
    expect(authoring).toHaveLength(OPENSLACK_WORKFLOW_AUTHORING_COMPOSITION.profileTotal);
    expect(OPENSLACK_WORKFLOW_AUTHORING_TOOL_NAMES).toHaveLength(
      OPENSLACK_WORKFLOW_AUTHORING_COMPOSITION.authoringTools,
    );
    expect(authoring.map((tool) => tool.name)).toEqual([
      ...OPENSLACK_READ_TOOL_NAMES,
      ...OPENSLACK_WORKFLOW_AUTHORING_TOOL_NAMES,
    ]);
    expect(authoring.map((tool) => tool.name)).not.toContain(
      OPENSLACK_WORKFLOW_APPROVAL_TOOL_NAMES[0],
    );
    expect(() => assertNominalOpenSlackToolCatalog(authoring)).not.toThrow();
    expect(
      OPENSLACK_WORKFLOW_AUTHORING_TOOL_NAMES.every(isOpenSlackWorkflowAuthoringToolName),
    ).toBe(true);
  });

  it('rejects mixing authoring with demo or governed mutation catalogs', () => {
    expect(() =>
      getOpenSlackToolCatalog({
        includeDemoReset: true,
        includeWorkflowAuthoring: true,
      }),
    ).toThrow(/cannot be combined/u);
    expect(() =>
      getOpenSlackToolCatalog({
        includeDemoReset: false,
        includeGovernedMutations: true,
        includeWorkflowAuthoring: true,
      }),
    ).toThrow(/cannot be combined/u);
  });

  it('accepts a bounded nested WorkflowSpec for draft updates', () => {
    const definition = getOpenSlackWorkflowAuthoringToolDefinition(
      'openslack_update_workflow_draft',
    );
    expect(definition).toBeDefined();
    const spec = {
      schema: 'openslack.workflow_spec.v1',
      id: 'nested-test',
      version: '0.1.0',
      description: 'nested input',
      phases: [{ id: 'main', title: 'Main', detail: 'Main.' }],
      inputs: {},
      nodes: [
        {
          id: 'loop',
          kind: 'bounded_loop',
          phase: 'main',
          config: {
            maxIterations: 2,
            until: { op: 'truthy', value: { kind: 'scope', name: 'last' } },
            body: {
              nodes: [
                {
                  id: 'body',
                  kind: 'aggregate',
                  phase: 'main',
                  config: { fields: { value: { kind: 'literal', value: true } } },
                },
              ],
            },
          },
        },
      ],
    };
    const validated = validateToolInput(definition!, {
      draftId: 'draft-12345678',
      expectedRevision: 1,
      spec,
    });
    expect(validated.draftId).toBe('draft-12345678');
  });
});
