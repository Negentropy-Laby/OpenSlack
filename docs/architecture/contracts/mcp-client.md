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

The two extra authoring profiles on this branch add nine draft tools to the twelve read tools.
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
