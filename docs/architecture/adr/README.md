---
schema: openslack.document.v1
id: architecture-adr-index
status: In Review
authority: index
audience:
  - contributors
  - reviewers
owner: architecture
updated: 2026-12-26
sources:
  - docs/architecture/architecture.md
  - docs/architecture/adr/adr-0001-single-root-memory-bank.md
  - docs/architecture/adr/adr-0002-multi-go-service-workspace.md
  - docs/architecture/adr/adr-0003-harness-closed-loop-repair.md
  - docs/architecture/adr/adr-0004-run-storage-recovery.md
  - docs/architecture/adr/adr-0005-task-claim-v2-single-host.md
  - docs/architecture/adr/adr-0006-trusted-host-runtime.md
  - docs/architecture/adr/adr-0007-workflow-driven-host-modules.md
  - docs/architecture/adr/adr-0008-kubernetes-deployment-boundary.md
---

# Architecture Decision Records

Significant new decisions receive immutable ADRs here. Existing implementation
facts migrated from older documents remain In Review until the Full
architecture review identifies which decisions need formal ADR extraction.

| ADR                                                    | Status    | Decision                                                                                                                                                                                                |
| ------------------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ADR-0001](adr-0001-single-root-memory-bank.md)        | In Review | Use one root Memory Bank and one JSON control plane                                                                                                                                                     |
| [ADR-0002](adr-0002-multi-go-service-workspace.md)     | In Review | Aggregate independent Go modules in a development workspace                                                                                                                                             |
| [ADR-0003](adr-0003-harness-closed-loop-repair.md)     | Accepted  | Preserve governed execution, full evidence and owned process shutdown across Bridge failures                                                                                                            |
| [ADR-0004](adr-0004-run-storage-recovery.md)           | Accepted  | Inspect and reconcile run storage without replaying execution or deleting unresolved evidence                                                                                                           |
| [ADR-0005](adr-0005-task-claim-v2-single-host.md)      | Accepted  | Separate single-host Task Claim authority from exact Cleanup permission; C0 architecture decision accepted 2026-11-30; contract/schema remain In Review/Proposed, no C1-C3 implementation or activation |
| [ADR-0006](adr-0006-trusted-host-runtime.md)           | In Review | Introduce a private Cordis-based trusted host runtime; keep declarative plugin v1 and third-party execution boundaries unchanged                                                                        |
| [ADR-0007](adr-0007-workflow-driven-host-modules.md)   | In Review | Let trusted workflows request approval-gated trusted host-module transitions by catalog identity only                                                                                                   |
| [ADR-0008](adr-0008-kubernetes-deployment-boundary.md) | In Review | Qualify one Go service boundary at a time with hardened Helm charts; keep local CLI/MCP and PostgreSQL/Git authority boundaries intact                                                                  |
