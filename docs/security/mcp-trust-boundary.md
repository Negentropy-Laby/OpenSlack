---
schema: openslack.document.v1
id: security-mcp-trust-boundary
status: In Review
authority: canonical
audience:
  - contributors
  - reviewers
  - security
owner: security
updated: 2026-12-26
sources:
  - docs/architecture/contracts/mcp-client.md
  - apps/mcp/src/http-service.ts
---

# MCP Client Trust Boundary

OpenSlack treats every MCP client as an untrusted transport. A product name, model identity,
skill instruction, client permission prompt, or request field never supplies durable authority.

## Authority sources

- Local STDIO authority comes from an active registered agent principal with a matching runtime
  identity and explicit requested permissions. The caller cannot self-select a role by JSON-RPC.
- Remote HTTPS clients are authenticated first by mTLS certificate and/or OIDC verification.
  The verified subject must match the server-configured principal binding and workspace.
- Human attestation is separate from agent authentication. It requires a distinct human
  principal and locally held credential, with an interactive controlling TTY for the exact
  decision.
- Read-only projections need no mutation principal and cannot become writes by changing client
  configuration or prompt text.

## Per-call boundaries

Profiles and exact tool names are fixed at startup. The server validates declared scopes,
input shapes, current permission snapshots, and read-only versus mutation execution paths.
Governed mutations compile to immutable plans with separate confirmation capabilities.
Workflow effect decisions require independent approval evidence. Client-side auto-run or
tool-annotation hints do not satisfy any of these gates.

HTTP audit distinguishes critical records from rejection telemetry. Tool authorization and a
human decision's durable reservation must be recorded before proceeding; failure there fails
closed. A terminal result after an in-memory commit or after a response was sent is best-effort
because it cannot be rolled back by destroying the response: failures increment diagnostics and
must not fabricate an `unavailable` outcome or truncate the delivered reply. Authentication
failures, unsupported routes, malformed requests, and throttling use a sampled global rejection
budget and a separate bounded diagnostic lane, so flooding them cannot fill the critical queue;
unconfigured human routes are not persisted. Records contain only verified principal metadata
(where authenticated), method, pathname, outcome, tool name or challenge id; confirmation words,
reasoning, request bodies, and credentials are excluded.
Unknown OIDC key ids are subject to refresh cooldown and a bounded negative cache, preventing a
bearer-token holder from forcing unbounded discovery/JWKS fetches.

`openslack.mcp_result.v2` and MCP annotations are data for the client, not grants. Errors and
denials must fail closed without switching to a more permissive profile. Audit records use the
verified principal, not a caller-supplied display name.

## State and publication

A read-only workspace supplies identity, policy, definitions, and build evidence. When a
separate writable `stateRoot` is configured, mutable governed plans, scenario instances,
collaboration events, and audit data stay there. Static STDIO or transport credentials are
never placed in the workspace repository.

Workflow authoring produces only untrusted candidate definitions. Publishing cannot grant
itself trust, load executable modules into a runner, expand MCP tools, or approve external
effects. Verifying an exact artifact digest, independent trust admission, runtime activation,
and revocation remain separate security decisions.
