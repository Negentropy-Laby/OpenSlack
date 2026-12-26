---
schema: openslack.document.v1
id: cdd-workstream-mcp-clients
status: In Review
authority: canonical
audience:
  - contributors
  - reviewers
owner: product
updated: 2026-12-26
sources:
  - docs/architecture/contracts/mcp-client.md
---

# MCP Client Access

OpenSlack provides one standard MCP surface for heterogeneous agent clients. The product
boundary is the protocol, permission profile, and durable governance, not a particular vendor.

## Product direction

| Field                 | Direction                                                                               |
| --------------------- | --------------------------------------------------------------------------------------- |
| Client model          | Any MCP-compatible client over local STDIO or a separately bound HTTPS service          |
| Identity              | One explicit registered agent principal per bound process/service and client credential |
| Catalog               | Fixed at server startup; exact names, schemas, and `openslack.mcp_result.v2`            |
| Local client examples | Standard `mcpServers` config templates across Unix, WSL, and Windows                    |
| Remote clients        | Per-subject mTLS/OIDC binding with read-only, governed, or human-attested profile       |
| Human decisions       | Separate local human principal, credential, and controlling TTY; never client prompts   |
| Authored workflows    | Untrusted publication only; trust, loading, execution, and effects remain separate      |

## Requirements and limits

Profiles remain explicit and mutually exclusive at startup: read-only (12 tools), agent-bound
(16), human-attested (17), and workflow-authoring (21 on this stacked branch). Agent clients
supply their own model UI and approval presentation; none of that grants authority. Multiple
agents use independent processes or service bindings. Shared multi-principal remote gateways,
dynamic tool registration, and automatic navigation between profiles are deferred.

Authoring previews compile selected WorkflowSpec data. Publication does not grant trust or
make a workflow executable. Trust admission, trusted loading, version activation and rollback,
and write-effect integration remain independent deliverables. Client protocol compatibility
does not claim a third-party client has passed an end-to-end qualification.
