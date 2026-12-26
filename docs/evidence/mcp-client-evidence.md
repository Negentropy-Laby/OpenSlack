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

## 勘误：历史命名脱敏（后续编辑，非原文）

本记录在提交 `86ce60e2` 中被机械替换了厂商专属名称、标签和路径，以保持当前工作树零残留。替换后的 `MCP client`/`MCP_STDIO_CONFORMANCE_PASS` 等措辞以及当前链接只表示脱敏后的可读引用，不是原始历史事实，也不证明任何新的兼容性或运行结果。原始文本可由该提交的父对象按路径恢复；当前替代证据/契约应查阅 `docs/architecture/contracts/mcp-client.md`、`docs/architecture/integrations/mcp-clients.md`、`docs/security/mcp-trust-boundary.md` 与 `docs/evidence/mcp-client-evidence.md`。历史结论仍以原始对象和真实 GitHub merge commit 为准，本次编辑不改写历史结论。
