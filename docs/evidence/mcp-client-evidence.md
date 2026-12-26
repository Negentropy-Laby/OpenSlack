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

## 勘误：现行替代证据与已移除的历史文件

本路径是 `86ce60e2` 新增的客户端无关现行证据，不是旧历史文件的逐字副本；该提交删除了旧证据文件并把部分历史引用机械改写成了不存在的名称。真实历史原文仍保存在父提交，可按其原始路径恢复：

```bash
git show 86ce60e2^:docs/evidence/qoder-work-evidence.md
```

现行 MCP 契约与验证证据应查阅本文件、`docs/architecture/contracts/mcp-client.md`、`docs/architecture/integrations/mcp-clients.md` 和 `docs/security/mcp-trust-boundary.md`。历史结论以原始对象和 merge commit `64dcb684732fedc78ce488cc787174651ec06c57` 为准。
