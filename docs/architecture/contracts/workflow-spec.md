---
schema: openslack.document.v1
id: contract-workflow-spec
status: In Review
authority: canonical
audience:
  - contributors
  - reviewers
owner: architecture
updated: 2026-12-26
sources:
  - packages/workflows/contracts/workflow-spec/v1/workflow-spec.v1.schema.json
  - packages/workflows/contracts/workflow-spec/v1/manifest.json
  - packages/workflows/src/workflow-spec.ts
---

# WorkflowSpec v1 Contract

Status, authoring surface: implemented for typed agent-authored workflows. The compiler produces
a deterministic, self-contained workflow `.mjs` module, and the runtime interpreter exposes it
through `ctx.runSpec` and `ctx.previewSpec`. This change does not provide a trusted artifact
loader, qualify published definitions for runner-v2, sealed-worker, budget or effect execution,
change the Go Workflow Control protocol, or grant execution trust.

## Authority Boundary

`WorkflowSpec` is typed data, not source code. An authoring agent may create, revise, validate,
preview, dry-run, and publish a draft through explicit MCP or CLI tools. It cannot add JavaScript
expressions, module imports, shell commands, arbitrary HTTP requests, or caller-supplied
permissions. Permissions, side effects, risk, and trust requirement are derived from the closed
capability registry. Publishing writes an untrusted project definition; it never grants trust,
approval, or execution authority.

The registered capability set contains six read-only capabilities and one governed host-module
transition capability:

- `repo.read`
- `repo.search`
- `repo.diff`
- `openslack.prms.classify`
- `openslack.task.preview`
- `openslack.host_module.inspect`
- `openslack.host_module.transition` (effectful; trusted execute mode only, with host-module
  approval and workflow effect authorization)

Generic write capabilities, automatic trust, draft execution in preview mode, and direct agent
execution of a draft remain absent. `openslack.host_module.transition` only accepts a trusted
module catalog identity and cannot provide a path, URL, source code, or config.

## Document Shape

Every spec has `schema: openslack.workflow_spec.v1`, a kebab-case `id`, semantic `version`,
human `description`, ordered `phases`, typed `inputs`, a top-level node graph, and optional
`outputSchema` and `budgetPolicy`. Caller-supplied permission, effect, risk, and trust fields are
unknown fields and are rejected.

Author-provided `outputSchema` values are bounded and evaluated off the event loop with a hard
deadline. The schema JSON is limited to 64 KiB, depth 32, 4096 nodes, and `pattern` length 256;
pattern checks reject strings over 16 KiB instead of running an unbounded regular expression.
Agent node `budget` objects must contain `tokens`; `costUsd` alone is rejected rather than
silently ignored. Subworkflow `workflowVersion` pinning is rejected in v1 until the executor can
resolve and verify an exact version.

Graphs contain one or more nodes and must have exactly one terminal sink. A node has a globally
unique `id`, a `phase`, optional `needs`, and kind-specific `config`. Dependencies form a DAG, may
not cross backward in phase order, and limit total nodes to 256 and edges to 512. Nested graph
depth is limited to two.

The closed node-kind set is:

| Kind           | Purpose                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| `agent`        | Call an existing bounded agent runtime with prompt, optional schema, model, isolation, budget, and attempts. |
| `tool`         | Invoke one registered capability with schema-validated inputs.                                               |
| `aggregate`    | Build a bounded object from value references.                                                                |
| `parallel`     | Execute a bounded set of branch graphs concurrently.                                                         |
| `pipeline`     | Map a bounded body graph over an array with scoped item and index values.                                    |
| `branch`       | Choose `then` or optional `else` from an explicit condition.                                                 |
| `bounded_loop` | Execute a body graph at most 64 times with explicit `last` and `iteration` scope and an `until` condition.   |
| `checkpoint`   | Persist a bounded JSON data artifact through the runtime checkpoint API.                                     |
| `subworkflow`  | Call another workflow by id and input map through the existing nested-workflow policy.                       |

## Value References and Conditions

Values are never arbitrary expressions. A `ValueRef` is one of:

- `literal` with a JSON value;
- `input` with a declared input name and optional string path;
- `node` with an upstream visible node id and optional string path;
- `scope` with an available scope name and optional string path.

Paths are bounded to eight segments. Node references are restricted to transitive upstream
dependencies in the same graph; scopes are only exposed by the enclosing pipeline or bounded loop.

Conditions use `exists`, `truthy`, `equals`, `notEquals`, `gt`, `gte`, `lt`, or `lte`.
There is no `eval`, template interpolation, function call, or user-supplied predicate source.
Equality compares JSON structure independent of object key order and preserves array order.
Pipeline `as` names cannot be the reserved numeric name `index`. Maps reject the field name
`__proto__` and are constructed with safe own properties.

## Compilation and Definition Lock

The compiler canonicalizes JSON, computes a domain-separated SHA-256 spec digest, capability
catalog digest, and definition lock digest, and emits a pure-literal module:

```js
export const meta = {
  /* ordinary WorkflowMeta plus workflowSpec metadata */
};
const spec = {
  /* canonical WorkflowSpec */
};
export async function preview(ctx, args) {
  return ctx.previewSpec(spec, args);
}
export async function run(ctx, args) {
  return ctx.runSpec(spec, args);
}
```

The generated module contains no imports, eval, dynamic function construction, process access, or
network primitives. It must pass the same self-contained-source policy as other sealed workflows.
`meta.workflowSpec` embeds the spec digest, compiler version, capability catalog digest, and
definition lock digest so existing source hashes, manifest hashes, descriptors, and runner routes
bind the compiled artifact. The runtime interprets the canonical spec through existing
`ctx.agent`, `ctx.tool`, `ctx.parallel`, `ctx.pipeline`, checkpoint, and nested-workflow APIs.

Changing compiler behavior or the registered capability catalog changes the definition lock and
requires a fresh draft validation/publication. Published module drift is reported by the
definition catalog.

## Limits

| Limit                  | Value                          |
| ---------------------- | ------------------------------ |
| Nodes                  | 256                            |
| Edges                  | 512                            |
| Phases                 | 32                             |
| Inputs                 | 64                             |
| Nested graph depth     | 2                              |
| Loop iterations        | 64                             |
| Concurrency            | 16                             |
| Attempts               | 3                              |
| Node output            | 256 KiB                        |
| Workflow output        | 1 MiB                          |
| Output schema JSON     | 64 KiB                         |
| Output schema depth    | 32                             |
| Output schema nodes    | 4096                           |
| Output pattern         | 256 chars / 16 KiB test string |
| Authoring call timeout | 330 s default (5 s–1 h)        |
| Human approval timeout | 300 s default (5 s–1 h)        |

## Local Authoring Store and Profile

Drafts live under `.openslack.local/workflows/authoring/drafts/<draftId>.json` with owner-only
permissions, canonical JSON, atomic replacement, and optimistic revision checks. Published
definitions live under `.openslack/workflows/<workflowId>.spec.json` with the adjacent sealed
`.mjs`; conflicting publication never overwrites an existing definition. Local draft updates
and publication hold cross-process owner-only journal locks; publication uses no-replace hard
links and rolls back only files it created. Identical concurrent publication is idempotent.

Remote MCP deployments bind the same authoring profile to a tenant/workspace-scoped PostgreSQL
repository. Drafts use optimistic revision CAS in `workflow_authoring_drafts`; published
definitions are immutable records in `workflow_authoring_published_definitions` keyed by server
scope and workflow ID, containing the compiled JSON, sealed module, digests, and compiler version.
Repeating identical publication is idempotent and different content for an existing workflow ID
returns `WORKFLOW_PUBLISH_CONFLICT` without overwriting. PostgreSQL publication returns logical
`workflow-artifact://published/<workflowId>/<version>/...` locators with `storage: "postgres"`;
it never writes to the read-only workspace mount. Publication remains untrusted and requires the
separate trust and effect gates before execution.

The MCP profile `workflow-authoring` is explicit and bound to an agent principal. It exposes the
unchanged 12 read-only tools plus nine authoring tools:

- `openslack_list_workflow_capabilities`
- `openslack_list_workflow_templates`
- `openslack_create_workflow_draft`
- `openslack_get_workflow_draft`
- `openslack_update_workflow_draft`
- `openslack_validate_workflow_draft`
- `openslack_preview_workflow_draft`
- `openslack_dry_run_workflow_draft`
- `openslack_publish_workflow_draft`

The existing `read-only` 12, `agent-bound` 16, and `human-attested` 17 tool profiles remain
unchanged. Authoring tools cannot execute a published workflow, approve an effect, modify trust,
merge a pull request, invoke shell commands, fetch arbitrary URLs, or mutate GitHub.

## Implementation Status and Deferred Gates

This section records the implemented boundary of this change separately from the future gates
required to make a published definition executable. Deferred items are not authority, promises
of automatic rollout, or evidence that a runtime consumer exists.

| Surface                                                      | Current status                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WorkflowSpec v1 validation, canonicalization and compilation | Implemented: closed typed node graph, capability-bound validation, deterministic self-contained `.mjs`, runtime interpreter through `ctx.runSpec` / `ctx.previewSpec`, and local dry-run with read-only capabilities.                                                                                                                                                           |
| MCP authoring and local publication                          | Implemented: explicit `workflow-authoring` profile with 12 read tools plus 9 authoring tools; private drafts, optimistic revisions, local sealed publication, and catalog drift checks. Publication cannot alter MCP tools, trust, approval or execution authority.                                                                                                             |
| Remote authoring and PostgreSQL publication                  | Implemented: explicit HTTPS authoring profile, server-bound scope, durable drafts and immutable published definitions keyed by scope and workflow ID, idempotent identical publication, and `WORKFLOW_PUBLISH_CONFLICT` for different content. The tables are created by repository initialization; a versioned deployment migration and upgrade rollout are not supplied here. |
| Independent trust admission                                  | Not implemented: no authority grants trust to published authored definitions. The existing name-keyed trust store is not an exact-byte admission record for this path. Authoring and publication cannot grant trust.                                                                                                                                                            |
| Published-artifact runtime loader                            | Not implemented: no runner or worker resolves `workflow-artifact://published/...` into executable code. A future consumer must fetch the exact immutable artifact, recheck digests, catalog and compiler versions, and require a current trust grant before use.                                                                                                                |
| Multi-version activation and withdrawal                      | Not implemented: PostgreSQL allows one immutable definition per scope and workflow ID. Versioned storage, an explicitly approved active version, atomic activation, rollback, expiry and revocation are deferred.                                                                                                                                                               |
| Runtime registry and hot replacement                         | Not implemented: publication does not register, activate, replace or reload a workflow in a running process. MCP tool lists and bound profiles remain fixed at server startup; scenario or workflow changes that require a new binding are not hot-swapped by this contract.                                                                                                    |
| Write and external-effect capabilities                       | Not implemented in this authoring slice: the registered capability catalog is read-only. Future write or external effects require separately registered bounded capabilities and the existing distinct effect-approval authority; Workflow trust cannot substitute for them.                                                                                                    |
| Authoring plus governed execution in one HTTP process        | Not implemented: the remote server selects one profile at startup, and authoring and governed-mutation profiles are mutually exclusive. An end-to-end flow needs separate identities and bindings or a future reviewed composition.                                                                                                                                             |
| Approval product surface                                     | Not implemented: there is no authoring UI or reviewer API for inspecting, approving, rejecting, expiring or revoking an exact published definition. A future trust grant needs its own independent authority and durable evidence.                                                                                                                                              |
| Production qualification                                     | Not established by local contract tests: real PostgreSQL deployment, OIDC/JWKS and certificate rotation, multi-replica behavior, sealed-worker delivery and live-effect qualification remain separate gates.                                                                                                                                                                    |

## Diagnostics

Validation returns stable codes and JSON paths. Examples include unknown fields, missing or
duplicate ids, cycles, non-monotonic phase references, non-sink graphs, unknown capabilities,
dependency-invisible node references, unavailable scope names, invalid loop/attempt/concurrency
limits, and invalid capability input or output schemas. Dry-run maps runtime and schema failures
into explicit diagnostics and never reports success when any error remains.
