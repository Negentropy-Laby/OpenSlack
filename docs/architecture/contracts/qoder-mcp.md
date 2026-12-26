---
schema: openslack.document.v1
id: contract-qoder-mcp
status: In Review
authority: canonical
audience:
  - contributors
owner: architecture
updated: 2026-12-26
sources:
  - docs/reference/document-path-migration-v1.yaml
  - packages/operator/contracts/governed-plan-authority/v1/manifest.json
---

# Qoder MCP Contract

Status: implemented local contract. The default and explicit `read-only` CLI surfaces are the exact
12-tool `openslack.mcp_result.v2` server described in
[Qoder Work MCP integration](../integrations/qoder-mcp.md). Explicit `agent-bound` selects the production
agent-governed 16-tool composition. Explicit `human-attested` selects the production 17-tool
composition only after its independent local OS-subject and controlling-TTY self-test. An
explicitly injected local demo surface appends
only the bounded reset tool. This contract is not qualification evidence by itself. The
candidate-bound stock 12-tool Desktop result is recorded separately as `QODER_VERIFIED`; it does
not claim Scenario live qualification, a remote Connector, or production readiness.

## Composition Boundary

`apps/mcp` is a fourth frontend over the instance-scoped OpenSlack composition context. It calls
typed package APIs and receives explicitly injected projection and planning ports.

It must not:

- execute client-supplied CLI text, shell commands, module paths, or URLs;
- parse CLI stdout as an application API;
- enumerate the Operator `ActionRegistry` as an MCP tool catalog;
- accept approval, actor, capability, risk, or policy authority from tool input;
- turn Qoder connector permission into OpenSlack confirmation or GitHub review.

STDIO is the interview transport. It opens no listening socket and does not authenticate a Qoder
end user. The separate remote HTTPS service (`apps/mcp/src/http-service.ts` and the
`mcp-http` chart) requires mTLS with an optional matching OIDC assertion, fixed server-side
tenant/workspace/subject mapping, exact-tool scopes, persistent audit, and admission quotas. It
does not weaken this contract.

## Catalog Evolution

This section is the single source of truth for exact MCP tool names and catalog counts. Product,
Scenario Runtime, Skill, and security documents link here and must not independently add, rename,
or copy the catalog.

The foundation compatibility layer contains exactly nine read-only handlers:

```text
openslack_get_executive_overview
openslack_list_work_items
openslack_get_work_room
openslack_get_activity
openslack_get_workflow_progress
openslack_get_pr_readiness
openslack_list_pending_approvals
openslack_get_business_outcomes
openslack_get_notification_status
```

The current production catalog adds exactly:

```text
openslack_list_scenarios
openslack_query_graph
openslack_explain_graph
```

The resulting production read-only catalog is exactly 12 tools. `run.explain` extends
`openslack_get_workflow_progress`; business-language aliases in the Qoder Skill are not duplicate
registrations.

The implemented agent-governed profile appends:

```text
openslack_preview_scenario
openslack_preview_workflow
openslack_confirm_plan
openslack_cancel_plan
```

Scenario instantiation and workflow start are effects of a confirmed canonical plan. There is no
second direct execution tool. No MCP catalog exposes arbitrary commands, direct merge, GitHub
approval, policy writes, registry writes, or permission writes.

The separately human-attested profile appends:

```text
openslack_decide_workflow_approval
```

Its v2 store, per-decision human attestation, and durable audit projection are separate from legacy
Workflow run approvals. An agent-bound composition cannot advertise or invoke it.

`openslack_demo_reset` is present only with explicit `demoMode: true` and a nominal port created by
`createLocalDemoResetPort`. The factory binds one existing canonical
`.openslack.local/demo/<fixture>` child to the same workspace and rejects symlink/reparse or changed
directory identities. Its host callback receives only frozen `{ root, signal, deadlineAt }`
authority. Timeout is an ambiguous effect reported as `reconciliation_required`, never as proof of
no effect. Exact production counts are 12, 16, and 17; exact demo counts are 13, 17, and 18. The
separate explicit `workflow-authoring` profile exposes the unchanged 12 read tools plus 9 local
WorkflowSpec authoring tools (21 total) and never advertises governed mutation, workflow approval,
or demo reset. Default and explicit `read-only` are production-12; explicit `agent-bound` is
production-16; explicit `human-attested` is production-17.

## CLI profile selection

The CLI exposes `read-only`, `workflow-authoring`, `agent-bound`, and `human-attested`. Omitting
`--profile` is exactly equivalent to `--profile read-only`. Read-only rejects every
authority-binding argument.

`workflow-authoring` requires `--principal-ref` and composes only the read-only and local draft
authoring handlers. It rejects human attestation, workspace assertion, governed authority,
dispatcher, and worker-binding arguments. Drafts are local data and publishing never changes
workflow trust or approval state.

Agent-bound requires `--principal-ref`, which selects an existing active registry/runtime binding;
the CLI fixes the runtime provider to `cli` and never creates an identity. Optional
`--workspace-id` asserts equality with the canonical workspace ID and cannot replace it. The
production factory must finish principal, permission, catalog, audit, executor, and store
initialization before the MCP server is constructed. Failure exposes no partial or fallback
catalog, and diagnostics remain on stderr.

Human-attested requires the same agent binding plus `--human-principal`. That value is an equality
assertion against the current OS subject's local mapping, not an identity source. The mapping
persists only a one-way subject hash and human principal ID. Each decision opens only `/dev/tty`
or `CON`, displays the exact decision scope, and requires `APPROVE` or `REJECT`; MCP stdin/stdout
never carry the human response. Missing TTY, unsafe ownership/ACL, subject or mapping drift,
assertion mismatch, abort, or expiry fails the requested profile with no 16/12-tool fallback.

## Remote HTTPS profile

The remote `mcp-http` service can select only one action profile at startup:

- default: the exact 12-tool read-only profile;
- `OPENSLACK_MCP_AUTHORING_ENABLED=1`: the separate 21-tool workflow-authoring profile backed
  by PostgreSQL drafts;
- `OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF=<agent-id>` plus
  `OPENSLACK_MCP_GOVERNED_STATE_ROOT=<absolute-writable-directory>`: the exact 16-tool
  production agent-bound governed-mutation profile; adding the independent human channel below
  selects the exact 17-tool human-attested profile.

For the remote governed profile the authenticated mTLS/OIDC subject configured as
`OPENSLACK_MCP_SUBJECT` must equal the principal reference. The server composes the same
production `createOpenSlackAgentBoundMutationComposition()` from the read-only workspace
registry and a runtime identity whose provider is `webhook`, asserts the configured workspace
ID against canonical `openslack.yaml`, and rejects missing, inactive, mismatched, or
unauthorized principals before listening. The remote transport never accepts actor, principal,
workspace, permission, capability, or correlation authority from JSON-RPC input.

Mutable `.openslack.local` governed plans, Scenario instances, and governed audit events live
under the server-private state root rather than the read-only workspace mount. Exact-tool scopes
remain deny-by-default: the scope policy must explicitly grant the four governed mutation tool
names in addition to whatever read tools the client may call. Authoring and governed mutation
profiles are mutually exclusive, and startup failure exposes no partial or fallback catalog.
Authoring publication stores an untrusted immutable definition in PostgreSQL or the local
workspace as applicable; it does not dynamically register a tool, activate a runtime definition,
grant trust or make that definition executable. The trust admission, artifact loader and
version-activation gates required for execution are not part of this profile.

The remote governed profile optionally enables the independent per-decision human channel with
`OPENSLACK_MCP_HUMAN_PRINCIPAL_ID` and
`OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256`. The human principal must differ from the agent
principal, and the human client certificate fingerprint must differ from the agent certificate
fingerprint. Both certificates are chain-verified by the HTTPS server CA, but only the separately
configured human certificate can use `/human-attestations`; the agent certificate receives
`401 MCP_HTTP_HUMAN_UNAUTHENTICATED`. The human certificate must be held by the human approver
and never mounted into the agent workload. Agent OIDC or mTLS authentication by itself is never
human attestation.

With the human channel enabled, `openslack_decide_workflow_approval` is advertised as the 17th
tool. An agent call creates an opaque, bounded challenge for the exact run, approval, requested
decision, raw reason, reason hash, required capability, business correlation, approval expiry,
human principal, and workspace. The human independently reads `GET /human-attestations` or
`GET /human-attestations/{challengeId}` and confirms with
`POST /human-attestations/{challengeId}` carrying `{"confirmation":"APPROVE"}` or
`{"confirmation":"REJECT"}`. The confirmation word must match the decision requested by the
tool call; a wrong word returns `409` without issuing a binding. Correct confirmation issues one
nominal short-lived `HumanWorkflowEffectDecisionBinding` for the exact decision, which the
isolated v2 approval store commits by CAS. Expired, aborted, replayed, or wrong-subject attempts
fail without a binding. The human route exposes raw reason text only to that separately
authenticated human certificate; the agent MCP result contains only the bounded reason hash and
decision projection.

All three profiles may additionally opt into GS3-A differential observation with
`--graph-read-mirror-origin <origin>`. This option does not select a different catalog or backend:
the local TypeScript Graph calculation remains the returned authority, and only successful query
and explain results are mirrored to the Go service's fixed read routes. Loopback is the default;
private/link-local IP literals require explicit `--graph-read-mirror-network internal`. A network
mode without an origin, DNS/public/wildcard targets, credentials, non-HTTP schemes, and added URL
components are rejected during startup. Redirects, timeouts, oversized or non-canonical responses,
and parity differences are bounded observations. They cannot replace the TypeScript result or
cause per-request fallback. The Collaboration audit stores digests and closed difference codes
without the origin, raw input, result graph, target payload, or provenance contents. Omitting the
origin creates no mirror call or mirror audit. Audit append failure emits only the fixed
`OPENSLACK_GRAPH_READ_MIRROR_AUDIT_FAILED` stderr diagnostic and still cannot change the MCP result.
GS3-B additionally permits a default-off, process-immutable canary on all three unchanged profiles.
It requires backend, canonical workspace/tenant assertion, one to 16 scenario-instance IDs, positive
routing epoch, and bounded expiry. `go` also requires an exact origin and expected service build SHA;
`ts-local` is the only rollback backend and rejects all Go transport flags. Selected Go reads use
the fixed canary routes and return the Go projection only after strict canonical response, scope,
epoch/build, result-bound, cursor, snapshot-freshness, and durable redacted-audit validation. Stale
Go evidence preserves the `SOURCE_EVIDENCE_STALE` blocker. Any failure blocks the request without
opening the local snapshot. Unselected scenarios remain TypeScript-authoritative.
Rollback is an explicit higher-epoch `ts-local` policy, never an inferred per-request fallback.

The canary does not change the tool catalog, input schema, `openslack.mcp_result.v2`, Skill,
mutation authority, or approval boundaries.

GS3-C additionally permits one global, process-immutable Graph authority policy on all three exact
profiles. Supplying any authority flag requires backend, canonical workspace/tenant assertion,
positive routing epoch, and bounded expiry. `go` also requires the exact origin and service build;
`ts-local` is only a higher-epoch rollback and rejects Go transport flags. This mode selects every
scenario and is mutually exclusive with mirror and canary configuration. Go reads use dedicated
authority routes, v2 epoch-bound cursors, the same freshness gate, and required redacted audit. Any
failure blocks without opening the local snapshot. Tool names, inputs, `openslack.mcp_result.v2`,
12/16/17 counts, Skill, mutation, confirmation, effect-approval, and human-attestation boundaries
remain unchanged. Go-authority publication never dual-writes the TypeScript-local recovery store;
operators must rebuild and freshness-verify every active local scenario before activating a
higher-epoch rollback. Missing or stale rollback evidence remains blocked and is audited as such.

GS6 adds an independent, process-immutable governed-mutation policy for newly previewed plans. It
does not change tool names, inputs, `openslack.mcp_result.v2`, Skill behavior, or the exact
12/16/17 production counts. Read-only still exposes no mutation tools. Agent-bound and
human-attested continue using the same Operator compiler, confirmation capability and binding
validation, reviewed executor catalog, and audit projection.

The new-record policy selects `backend: go | ts-local`, a positive safe-integer `routingEpoch`, and
the matching `authority: governance-control | typescript`. A pre-GS6 plan with no persisted route
is permanently `ts-local / typescript`. Every new plan persists one immutable sidecar route before
durable acceptance. A `go / governance-control` plan is written and transitioned only through the
bounded Governance Control API; after a valid committed receipt, TypeScript never writes that plan
to `.openslack.local/operator/governed-plans`. Transport, timeout, invalid receipt, build drift,
scope drift, or unknown commit blocks and reconciles through the Go authority read without local
fallback or effect replay.

The CLI expresses that closed policy with `--governance-authority-backend`,
`--governance-authority-routing-epoch`, and `--governance-authority-tenant`. The bounded Go
transport is supplied as one all-or-none group:
`--governance-authority-origin`, `--governance-authority-build-sha`,
`--governance-authority-caller`, and `--governance-authority-expires-at`; optional
`--governance-authority-network internal` permits only the already-reviewed private/link-local IP
mode. DNS, public/wildcard origins, redirects, credentials, and added URL components remain
forbidden.

A higher epoch may select `ts-local` for new plans, but it does not reroute existing Go plans.
Origin, expected build, caller binding, and Go read/mutation transport remain configured while old
Go records drain. Governance rollback therefore differs from a transport-free per-request
fallback: TypeScript writes only newly routed local plans and never becomes a second writer for an
existing Go plan.

The Go host separately defaults new acceptance off. An operator must explicitly enable new records
for one active epoch; older allowlisted drain epochs permit read, receipt, transition, and audit
projection only. Rollback disables new acceptance while retaining the former Go epoch for drain.

GS6 transfers only durable governed-plan acceptance and state transitions for the explicit Go
route. TypeScript still compiles plans, validates token and current bindings, dispatches sealed
actions, and projects Collaboration audit. It does not merge OpenSlack confirmation with Workflow
effect approval, Qoder connector permission, or GitHub review. Local or hosted GS6 qualification
does not establish authenticated Desktop, `QODER_VERIFIED`, remote Connector/OAuth, live, release,
or production evidence.

The hosted GS6 single-writer qualification uses the production CLI command and agent-bound
composition over the official MCP SDK in-memory transport. It asserts the exact 16-tool catalog,
runs `openslack_preview_scenario` followed by `openslack_confirm_plan`, obtains terminal
`succeeded` state from the real Go authority route, and checks that no governed-plan record is ever
written to the TypeScript local authority store. Its closed receipt is cross-language integration
evidence only; it is not an authenticated Qoder Desktop session and cannot set `QODER_VERIFIED`.

Go-routed mutation recovery also remains outside the MCP surface. Each committed authority
revision owns one pending audit delivery, but each plan can have at most one pending delivery and
Go blocks its next transition until that current-head delivery is recorded. On restart, the host
enumerates only its bounded immutable route sidecars, strictly loads the current Go plan, and
point-reads
`GET /v1/governance/plans/{planId}/authority-events/{revision}:pending` with the four exact
governance binding headers. The closed response carries only pending status, the original authority
mutation operation, route, record hash, and scope/build identities; it carries no plan record,
state, audit event, confirmation capability, or new Qoder permission. Missing and already recorded
deliveries are both `404`, so recovery is bounded and idempotent without an unbounded Go list route.
No pending delivery can be hidden behind a later revision, so the current-revision point read is
complete without adding Qoder-visible authority.

## Result Versions

`openslack.mcp_result.v1` remains frozen as the internal compatibility contract for the nine
foundation handlers. Existing status values and field meanings must not change.

The current server switches every advertised tool atomically to `openslack.mcp_result.v2`:

```ts
interface OpenSlackMcpResultV2<T = unknown> {
  schema: 'openslack.mcp_result.v2';
  correlationId: string;
  status: 'completed' | 'preview' | 'needs_confirmation' | 'blocked' | 'failed';
  summary: string;
  authority: {
    mode: 'projection' | 'governed_mutation';
    sources: string[];
    observedAt: string;
  };
  data?: T;
  governance: {
    risk: 'none' | 'low' | 'medium' | 'high';
    approvalRequired: boolean;
    approvalKind?: 'openslack_confirm' | 'openslack_workflow_effect' | 'github_human_review';
    evidenceFacets?: Array<'workflow_trust'>;
    owner?: string;
    blocker?: string;
  };
  nextActions: Array<{
    id: string;
    label: string;
    tool?: string;
    arguments?: Record<string, unknown>;
    requiresConfirmation: boolean;
  }>;
  evidenceRefs: string[];
  planId?: string;
  planHash?: string;
  confirmationToken?: string;
  executionId?: string;
  approval?: {
    approvalId: string;
    kind: 'openslack_workflow_effect';
    expiresAt: string;
    risk: 'low' | 'medium' | 'high';
  };
  error?: { code: string; message: string };
}
```

The actionable `approval` object is intentionally limited to
`kind: 'openslack_workflow_effect'`. Plan confirmation uses the bound `planId`; GitHub human review
and its optional `Workflow-Trust` marker are evidence-only governance state and never receive an
MCP approval token. `evidenceFacets: ['workflow_trust']` is valid only with
`approvalKind: 'github_human_review'`; the facet is deduplicated, omitted when absent, and rejected
with every other approval kind.

Compatibility requirements:

- v1 fixtures for all nine foundation tools convert to v2 without changing business meaning;
- text content and structured content derive from the same sanitized value;
- v2 retains the v1 status vocabulary;
- GitHub human review appears only as governance evidence, never as an actionable approval token;
- one server process advertises one result version across its complete catalog;
- the transition is complete before `QODER_VERIFIED` is claimed.

## Actor Binding

The server generates `correlationId`; clients cannot choose a colliding identifier.

Read-only STDIO calls use a transport actor such as `system:qoder-mcp`. Mutation mode requires a
server-startup binding to one active OpenSlack registry/runtime principal and its permission
snapshot. The server rejects a missing, inactive, mismatched, or unauthorized principal.

An agent-bound principal can preview and confirm only actions granted to that agent. It cannot
decide a human-owned workflow effect. `openslack_decide_workflow_approval` is advertised only when
the composition root supplies an independently authenticated per-decision attestation port. Every
call must attest the exact run, approval, decision, reason hash, required capability, business
correlation, and approval expiry; an agent-only or transport-only composition omits the tool or
returns `blocked`. Qoder's permission prompt, explicit wording, and a client-supplied actor name
are not human attestation.

Tool arguments cannot supply or override:

- actor or GitHub identity;
- workspace root;
- capability grants;
- approval provenance;
- correlation ownership.

A future remote server maps an authenticated OAuth subject to an OpenSlack principal at the
composition boundary. It does not trust an actor string from JSON-RPC input.

## Canonical Plan and Confirmation

Preview input is intent, not executable steps. OpenSlack resolves the selected scenario, registered
workflows, reviewed adapters, target repository, current source versions, actor, capabilities,
risk, and effects into the only canonical `ActionPlan`.

A persisted pending plan binds:

```text
planId / planHash / actorId / workspaceId / correlationId
createdAt / expiresAt / state
canonical ActionPlan / effect manifest
source versions and current-head SHAs / permission snapshot
action catalog / executor binding / build nonce / process nonce
```

GS6 stores `backend / routingEpoch / authority` in a separate immutable authority sidecar so the
frozen `openslack.governed_plan.v1` bytes do not change. Missing sidecar is the legacy local route.

Confirmation performs a bounded strict read, verifies expiry and bindings, recomputes the plan
hash, revalidates the sealed registry, rereads source versions, resolves current permission
evidence, and atomically claims the plan for one execution. The raw confirmation capability is
returned only at the v2 result root; only its hash is persisted, and it never appears in
`nextActions`, audit events, or evidence. Replay, drift, actor mismatch, and partial-failure retry
fail closed. Reconciliation produces a fresh preview.

The isolated workflow-effect decision path uses one atomic pending-to-approved/rejected CAS.
Transport arguments cannot replace its principal, capability, workspace, or business correlation.
That CAS also persists a deterministic `auditProjection.status: pending` marker. A successful
Collaboration append advances the record to `recorded`; a failure leaves the terminal v2 decision
authoritative and retries only the projection using the same event ID.
The projection sink writes only through a composition-bound, identity-checked O_APPEND descriptor;
it does not reopen `events.jsonl` after an outer directory check.

OpenSlack plan confirmation, OpenSlack workflow-effect approval, Qoder connector permission, and
GitHub human review remain four independent decisions. They use the canonical
[Approval vocabulary](../../../memory_bank/t2_execution/approval-vocabulary.md): plan confirmation maps to **Approve
Plan**; workflow-effect approval maps to **Confirm Operation**, or **Confirm Merge** for a merge
effect; and GitHub human review maps to **GitHub Review Approval**. Connector permission is
authorization rather than approval. A `Workflow-Trust` marker is a current-head evidence facet of
the GitHub review decision, not a fifth decision.

## Bounds and Failure Semantics

Every tool uses a closed input schema with explicit text, item, timeout, evidence, and output-byte
limits. Unknown properties fail with `INVALID_TOOL_INPUT`.

Projection failures use stable codes:

```text
READ_PROJECTION_FAILED
READ_PROJECTION_TOO_LARGE
SOURCE_EVIDENCE_UNAVAILABLE
SOURCE_EVIDENCE_STALE
```

Governed mutation adds stable fail-closed codes for expired plans, hash drift, source drift,
permission drift, registry drift, actor mismatch, replay, and uncertain execution. Workflow
decisions distinguish durable-decision reconciliation from derived-audit-projection
reconciliation. Raw source prose, vendor responses, credentials, nested confirmation capabilities,
and secret-bearing paths never enter MCP output.

## Qualification Evidence

Local SDK/Inspector evidence proves only `LOCAL_PASS`. `QODER_VERIFIED` additionally records:

- Qoder Work build and operating system;
- connector configuration hash without credentials;
- exact `tools/list`;
- initialize and bounded call results for every tool in the selected exact profile;
- timestamps and OpenSlack commit;
- explicit blocked/unknown results for unavailable evidence.

The qualification artifact is evidence, not authority, and does not imply Scenario rehearsal,
Notification Delivery admission, or GitHub approval.

## Related Documents

- [Current Qoder MCP operation](../integrations/qoder-mcp.md)
- [Qoder product boundary](../../../design/cdd/workstreams/qoder-work/README.md)
- [Qoder trust boundary](../../security/qoder-trust-boundary.md)
- [Human approval](../../security/human-approval.md)
- [Approval vocabulary](../../../memory_bank/t2_execution/approval-vocabulary.md)
