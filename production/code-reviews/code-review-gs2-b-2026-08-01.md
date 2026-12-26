---
schema: openslack.document.v1
id: production-gs2-b-code-review
status: In Review
authority: canonical
audience:
  - reviewers
  - contributors
owner: organization-graph
updated: 2026-08-01
sources:
  - docs/architecture/adr/adr-0002-multi-go-service-workspace.md
  - docs/architecture/ts-to-go-migration-roadmap.md
  - packages/organization-graph/contracts/contract-to-delivery/v1/manifest.json
  - services/organization-graph/contracttodelivery/projector_golden_test.go
---

# GS2-B Contract-to-Delivery Projector Shadow Code Review

## Scope

This review covers the GS2-B TypeScript-authoritative Contract-to-Delivery
composite projector contract and its pure Go shadow implementation. It does not
review or authorize a runtime cutover, Go-owned persistence, an HTTP endpoint,
a Scenario catalog change, a MCP client read-path change, or a release.

## Review Summary

| Perspective | Verdict                 | Evidence considered                                                                                                                                              |
| ----------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript  | CLEAN                   | Generated closed schema, exact-byte authority and mirrors, deterministic vector construction, Ajv classification, fixture replay, and package tests              |
| Go          | CLEAN; READY FOR REVIEW | Strict JSON and business validation, nested Software Delivery validation/projection, deterministic composite identity and integrity, manifest closure, and tests |
| QA          | CLEAN; ADEQUATE         | 43 frozen cases: 32 success, 11 error, 16 deterministic randomized, historical, missing/incomplete, promotion boundaries, drift, ordering, and exact limits      |

The technical review found no remaining code-level blocking changes. This
record is review evidence and a recommendation to enter human review; it does
not originate or substitute for the independent human approval required by the
repository rules.

## Architecture and Standards

- TypeScript remains the sole Contract-to-Delivery calculation and local read
  authority.
- Go accepts only bounded caller-supplied bytes and performs no filesystem,
  environment, wall-clock, network, database, Scenario, MCP, or MCP client work.
- The existing pure Software Delivery Go projector is reused only after its
  strict source validation; the composite shadow cannot broaden its authority.
- The package remains inside the independently verified
  `services/organization-graph` module and is tested with `GOWORK=off`,
  consistent with ADR-0002.
- Exact-byte authority and mirror artifacts, SHA-256 bindings, closed manifest
  decoding, and full-result replay make reviewed contract drift fail closed.
- Acceptance and outcome promotion preserve current-head, independent-human,
  accepted-transition, and live-closure evidence boundaries. Unresolved bridges
  remain informational/incomplete and do not create dangling edges.

## Validation Basis

- Contract generation, exact-tree drift checking, schema validation, and
  distribution staging/import smoke.
- TypeScript package tests, repository type checking, and targeted linting.
- Go build, vet, unit tests, all 43 golden-vector replays, and manifest closure
  tests.
- Documentation, migration-roadmap, source-manifest, and generated-projection
  checks.

The local environment does not provide `gcc`, so a CGO-enabled Go race run
cannot start locally. The reviewed candidate must pass the mandatory hosted Go
workspace race gate on its exact PR head before independent approval or merge.
Any repair commit creates a new head and must pass that gate again.

## Residual Non-blocking Suggestions

- Keep the hosted race gate mandatory before merge.
- If the TypeScript authority later specifies which of multiple simultaneous
  unknown properties wins validation, freeze that ordering in a new error
  vector; the current vectors intentionally contain one unknown key per case.
- Extend the deterministic randomized corpus when new business evidence kinds,
  promotion rules, or source limits are added.

## Verdict

**READY FOR INDEPENDENT HUMAN REVIEW.** The implementation review found no
code-level blocker, but an agent or bot cannot approve this PR. This verdict
does not claim approval, PRMS readiness, merge completion, read cutover,
runtime admission, MCP client qualification, release, live evidence, or production
verification.

## 勘误：历史命名脱敏（后续编辑，非原文）

本记录在提交 `86ce60e2` 中被机械替换了厂商专属名称、标签和路径，以保持当前工作树零残留。替换后的 `MCP client`/`MCP_STDIO_CONFORMANCE_PASS` 等措辞以及当前链接只表示脱敏后的可读引用，不是原始历史事实，也不证明任何新的兼容性或运行结果。原始文本可由该提交的父对象按路径恢复；当前替代证据/契约应查阅 `docs/architecture/contracts/mcp-client.md`、`docs/architecture/integrations/mcp-clients.md`、`docs/security/mcp-trust-boundary.md` 与 `docs/evidence/mcp-client-evidence.md`。历史结论仍以原始对象和真实 GitHub merge commit 为准，本次编辑不改写历史结论。
