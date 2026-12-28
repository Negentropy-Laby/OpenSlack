---
schema: openslack.document.v1
id: architecture-adr-kubernetes-deployment-boundary
status: In Review
authority: canonical
audience:
  - contributors
  - reviewers
  - operators
owner: architecture
updated: 2026-12-27
sources:
  - docs/architecture/adr/adr-0002-multi-go-service-workspace.md
  - docs/operations/kubernetes-qualification.md
---

# ADR-0008: Kubernetes Deployment Boundary and Phased Qualification

## Context

The Go services have reproducible images, PostgreSQL stores, health endpoints,
and default-off authority modes. The OpenSlack CLI, MCP server, Cordis host,
and workflow runner still depend on local identities, filesystems, process
trees, and loopback-only service origins. A single Kubernetes Deployment for an
`openslack` image would blur those boundaries and could accidentally activate
shadow or qualification paths.

## Decision

Adopt Kubernetes incrementally, one service boundary at a time, with Helm as
the single source for cluster deployment templates and a disposable-cluster
qualification script as the dynamic gate.

1. Each Go service owns one independent Helm chart under
   `deploy/kubernetes/charts/<service>`. Charts accept immutable image digests,
   reference existing Secrets, use restricted Pod security, and do not deploy
   production PostgreSQL.
2. Services that expose a bounded migration entrypoint run database migration
   as a Helm pre-install/pre-upgrade hook using that existing binary. The
   frozen notification-delivery service retains its approved automatic
   startup migration; its chart does not add migrate-only or skip modes or a
   second migration owner.
3. `organization-graph`, the stateless HTTP entry points of
   `workflow-control`, `governance-control`, and `notification-delivery` are
   qualified before any runner or control-plane workload.
4. `workflow-control` entry points remain independently enabled components.
   The host-module control server is not delivered by this change: no chart
   workload, values surface, or qualification probe represents it as runnable.
   Delivering it later requires its implementation and a separately approved
   qualification boundary.
5. The interactive CLI and MCP stdio server remain local. Kubernetes runner
   transport uses `internal` listeners only with `cluster-service-v1` and
   role-pinned canonical Service origins. A valid cluster DNS suffix alone
   authorizes nothing; workers, authority registration, and TypeScript clients
   compare candidates with their configured role pin and reject redirects.
6. `runner-server` first qualifies as one StatefulSet per workspace with a
   sealed bundle baked into its dedicated image and durable workspace state.
   Job-per-run requires a separate `workflow-operator` ADR and CRD contract.
7. PostgreSQL remains the authority for workflow, governance, and
   notification state; the undelivered host-module component is not a chart
   authority in this batch. A Kubernetes CRD is a scheduling projection only.
   Workflow definitions remain Git artifacts and do not receive a CRD.

## Consequences

- Chart installation is a deployment qualification, not production admission
  or a new release gate result.
- Existing shadow, qualification, default-off, and service-admission controls
  remain in force.
- Loopback remains the default and cannot accept cluster origins. The bounded
  internal profile is explicit, role-pinned, and paired with NetworkPolicy;
  TLS or wider network exposure requires a separate decision rather than
  relaxing origin validation.
- Prometheus Operator CRDs are optional chart features; their absence disables
  ServiceMonitor/PrometheusRule rendering rather than weakening defaults.
