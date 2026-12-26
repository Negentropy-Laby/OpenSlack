---
schema: openslack.document.v1
id: evidence-mcp-client
status: In Review
authority: index
audience:
  - contributors
  - reviewers
owner: qa
updated: 2026-12-26
sources:
  - apps/mcp/src/__tests__/config-examples.test.ts
  - apps/mcp/src/__tests__/sdk-server.test.ts
  - apps/mcp/src/__tests__/http-service.test.ts
---

# MCP Client Conformance Evidence

This index records repository-local protocol checks only. It does not claim qualification of a
particular third-party desktop client, remote connector, OAuth deployment, or production
service.

## Current checks

- `config-examples.test.ts` validates standard STDIO configuration examples for all supported
  platforms and profiles. Templates contain no credentials, remote URLs, wildcard scopes, or
  automatic approval settings.
- `sdk-server.test.ts` and the MCP profile suites use the official MCP SDK to inspect exact
  advertised tool names, annotations, schemas, and result envelope validation.
- `http-service.test.ts` covers remote authenticated bindings, independent human attestation,
  quota/audit paths, and the separation of private writable state from a read-only workspace.
- `docs:verify`, type checks, and package tests establish repository consistency; they are not
  live-client or production qualification.

Any future per-client qualification must name its exact client build, OS, transport, tool
catalog, approval behavior, and receipt. No such third-party claim is inherited from historical
documents or inferred from protocol compatibility.
