---
schema: openslack.document.v1
id: architecture-mcp-clients
status: In Review
authority: canonical
audience:
  - contributors
  - reviewers
owner: architecture
updated: 2026-12-26
sources:
  - docs/architecture/contracts/mcp-client.md
  - templates/mcp-clients/examples/mcp-config.unix.json
  - apps/mcp/src/http-service.ts
---

# Connect Generic MCP Clients

OpenSlack exposes a standard MCP server. Any client that supports MCP over STDIO can launch the
CLI; clients that support remote HTTPS MCP can use a separately deployed `mcp-http` service.
Client-specific adapters are not part of the product contract.

## Local STDIO

Start a dedicated process per agent. The default read-only profile needs no principal:

```bash
bun run openslack mcp serve --stdio
```

Explicit profiles use the same command and bind authority at startup:

```bash
bun run openslack mcp serve --stdio --profile read-only
bun run openslack mcp serve --stdio --profile agent-bound --principal-ref <agent-id>
bun run openslack mcp serve --stdio --profile human-attested \
  --principal-ref <agent-id> --human-principal <human-id>
bun run openslack mcp serve --stdio --profile workflow-authoring --principal-ref <agent-id>
```

`agent-bound` and `human-attested` require matching registered runtime/workspace identity and
permissions. `human-attested` additionally requires a distinct local OS subject mapping and a
controlling TTY for each decision. `workflow-authoring` is only available on a checkout that
contains the authoring contract; it cannot execute published workflows or alter trust.

Copy one standard `mcpServers` JSON block from
the reviewed read-only templates `templates/mcp-clients/examples/mcp-config.<platform>.json`; other profiles use `mcp-config.<profile>.<platform>.json`. Replace the absolute
workspace path, executable path, and explicit principal placeholders. Supported examples cover
`unix`, `wsl`, and `windows` for read-only, agent-bound, human-attested, and workflow-authoring.
The executable must be an absolute path or guaranteed on the desktop process `PATH`; using a
resolved absolute Bun path avoids shell-environment assumptions. Examples never contain
credentials, URLs, wildcard scopes, or a human approval token.

## Process and profile lifecycle

- The advertised catalog is fixed when the server starts. Changing a profile requires a new
  process and a new client session to rediscover the catalog.
- Different agents must not share a single authenticated process merely to reuse a server.
  Each STDIO process binds its own principal; separate identities get separate permissions.
- `read-only` returns projections only. `agent-bound` exposes bounded plan preview/confirm,
  cancel, and the registered read tools. `human-attested` adds only the independent human
  decision route over the remote HTTPS binding.
- Client-side prompts and automatic approval settings never replace OpenSlack confirmation,
  effect approval, trust checks, or human attestation.

## Remote HTTPS

The remote service supports explicit startup profiles as documented in
[authored workflow implementation](../../architecture/contracts/workflow-spec.md):

- default read-only 12-tool profile;
- authoring profile backed by scoped PostgreSQL drafts and immutable untrusted publications;
- governed agent profile with a private writable `stateRoot` separate from a read-only
  workspace.

Remote service timeouts are explicit: `OPENSLACK_MCP_AUTHORING_TIMEOUT_MS` (default 330000,
range 1000–3600000) applies only to authoring calls, and
`OPENSLACK_MCP_HUMAN_APPROVAL_TIMEOUT_MS` (default 300000, same range) applies only when human
attestation is configured. The STDIO profile exposes matching
`--workflow-authoring-timeout-ms` and `--workflow-approval-timeout-ms` options. Invalid
authoring subjects fail at startup. Governed plans, events, pending approvals, activity, and
overview projections all read the bound governed state root; a read-only workspace still
supplies scenarios, module configuration, and policy. Deploy governed services with one
replica; the chart rejects multiple replicas while governed state is enabled.

The remote service validates its configured subject against the principal binding. mTLS/OIDC
authentication does not make one endpoint multi-principal: deploy separate bindings for
different agents. Authoring and governed mutation profiles are mutually exclusive in one
service. Publishing an authored definition returns an artifact locator; it does not add MCP
tools, activate a runtime workflow, or grant execution trust.

## Protocol and qualification

Tools use standard MCP discovery and calls. Tool names, schemas, and
`openslack.mcp_result.v2` are described in the
[MCP client contract](../contracts/mcp-client.md). Repository tests use the official MCP SDK to
exercise discovery and calls through the supported profiles. This is protocol conformance, not
endorsement or end-to-end qualification of every client. A third-party client's UI permission
prompt, tool annotation rendering, and automatic approval policy are separate from OpenSlack
authorization and should be limited to exact advertised tools.

## Deferred execution features

An authored workflow remains untrusted after publication. No trusted artifact loader, dynamic
tool registration, hot activation, multi-version rollback/revocation, write capability catalog,
or automatic effect approval is implemented here. Those require independent trust admission and
runtime composition; see the
[WorkflowSpec implementation boundary](../contracts/workflow-spec.md#implementation-status-and-deferred-gates).
