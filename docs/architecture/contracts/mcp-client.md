---
schema: openslack.document.v1
id: contract-mcp-client
status: In Review
authority: canonical
audience:
  - contributors
  - reviewers
owner: architecture
updated: 2026-12-26
sources:
  - packages/mcp-adapter/src/tool-catalog.ts
  - packages/mcp-adapter/src/result-contract.ts
  - packages/mcp-adapter/src/mcp-result.v2.schema.json
---

# OpenSlack MCP Client Contract

OpenSlack is a server for standard Model Context Protocol clients. The protocol and tool
metadata live in `@openslack/mcp-adapter`; no client product is privileged or required. A
client supplies transport and user-interface behavior only. OpenSlack still decides identity,
permissions, plan confirmation, workflow trust, effect approval, and durable state.

## Profiles

Profiles are selected at server startup and remain fixed for that process. Calls cannot switch
profile, expand scopes, or add tools.

| Profile               | Tools | Entry condition                                                                                        |
| --------------------- | ----: | ------------------------------------------------------------------------------------------------------ |
| default / `read-only` |    12 | No asset or workflow authority; fixed read-only projections and Graph reads.                           |
| `agent-bound`         |    16 | Explicit active agent runtime principal with `scenario.instantiate` and matching workspace.            |
| `human-attested`      |    17 | Agent binding plus a distinct local OS subject mapping and controlling-TTY confirmation.               |
| `workflow-authoring`  |    21 | Explicit agent principal and separate authoring profile; local drafts or scoped PostgreSQL repository. |

The `workflow-authoring` profile adds nine draft tools to the twelve read tools, for 21 tools in total.
They never expose execution, trust, effect approval, arbitrary commands, shell, URLs, GitHub
mutation, or merge authority. An authoring publish is untrusted and cannot be executed by the
authoring profile.

## Transport and identity

- The local transport is MCP STDIO. Each agent should own its process and explicit principal.
- Remote HTTP uses HTTPS, mTLS and/or OIDC. A service instance binds one configured subject to
  one principal and rejects mismatched, missing, inactive, or unauthorized identities before
  listening. Multiple independent agents use independent bindings.
- The client permission prompt or automatic approval setting is not OpenSlack authorization.
- A read-only transport actor is a label for projections, not a registry principal.

## Timeouts, audit, and state

- Human-attested workflow decisions use `workflowApprovalTimeoutMs` (default 300 seconds,
  configured with `--workflow-approval-timeout-ms` or
  `OPENSLACK_MCP_HUMAN_APPROVAL_TIMEOUT_MS`, 5000–3600000 ms), independently of the generic MCP tool timeout.
- Workflow-authoring calls use `workflowAuthoringTimeoutMs` (default 330 seconds, configured with
  `--workflow-authoring-timeout-ms` or `OPENSLACK_MCP_AUTHORING_TIMEOUT_MS`, 5000–3600000 ms) and propagate
  cancellation and deadlines into dry-run capability execution.
- Audit is layered. Tool authorization and human-decision `decision_pending` are critical:
  their durable metadata write must succeed before the governed action or reservation proceeds.
  Post-commit terminal results and post-response `completed` events are irreversible observation
  points; a later sink failure emits a diagnostic and replayable recovery hint but cannot destroy
  an already committed decision or delivered 200 response.
- Pre-authentication failures, unsupported routes, malformed bodies, and throttling are
  best-effort rejection telemetry. They are sampled through a global bounded budget and a
  separate diagnostic queue, may be aggregated or dropped under flood, and never consume the
  critical audit lane. An unconfigured human route returns 404 without persistent audit. This
  records metadata for every _durably observed_ outcome, not every hostile request.
- Audit records never contain confirmation words, reasons, request bodies, or credentials.
  `POST /mcp` and human routes have separate pre-authentication per-peer limits; authenticated
  human polling has its own allowance. Rate-limited responses include `Retry-After`.
- When governed mutation uses a separate writable state root, read projections for events,
  operator plans, graph, workflow runs, and related mutable state use that same root; static
  workspace configuration remains read from the workspace.
- The `mcp-http` Helm chart rejects `replicaCount > 1` while governed mutation is enabled because
  governed plans, scenarios, events, approvals, and human challenges are pod-local.

## Results and annotations

Every tool returns the versioned `openslack.mcp_result.v2` envelope with stable structured
content covering status, message, data, governance, evidence, and next actions where
applicable. Tool names and input schemas are OpenSlack product contracts. Standard MCP tool
annotations are hints for clients, not authorization.

The catalog is sealed after startup. A client must start or reconnect to a new server process
to discover a different fixed profile catalog. Publishing a workflow does not create MCP tools
or hot-load execution.

## Implemented execution boundary

Authoring validates and compiles typed WorkflowSpec data and supports preview and read-only
dry-run. Publication stores immutable untrusted bytes locally or by scoped PostgreSQL record.
An independent exact-byte trust decision, a reviewed artifact resolver/registry, version
activation and rollback, and write-effect capabilities are not supplied here. The
[client integration guide](../integrations/mcp-clients.md) defines how clients connect and what
is deferred.
