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
updated: 2026-12-24
sources:
  - docs/architecture/adr/adr-0002-multi-go-service-workspace.md
  - docs/architecture/adr/adr-0007-workflow-driven-host-modules.md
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
2. Database migration runs as a bounded Helm pre-install/pre-upgrade hook using
   the service's existing `/migrate` binary. Applications never race to migrate.
3. `organization-graph`, the stateless HTTP entry points of
   `workflow-control`, `governance-control`, and `notification-delivery` are
   qualified before any runner or control-plane workload.
4. `workflow-control` entry points remain independently enabled components.
   `host-module-control-server` keeps its default-off qualification mode and
   closed bearer/build/workspace/caller bindings. It does not execute Cordis
   modules or run a background reconciler.
5. The interactive CLI and MCP stdio server remain local. A dedicated TS host
   worker, externalized authoring drafts, and explicit cluster-service origin
   validation are prerequisites for running them in Kubernetes.
6. `runner-server` first qualifies as one StatefulSet per workspace with a
   sealed bundle baked into its dedicated image and durable workspace state.
   Job-per-run requires a separate `workflow-operator` ADR and CRD contract.
7. PostgreSQL remains the authority for workflow, host-module, governance, and
   notification state. A Kubernetes CRD is a scheduling projection only.
   Workflow definitions remain Git artifacts and do not receive a CRD.

## Consequences

- Chart installation is a deployment qualification, not production admission
  or a new release gate result.
- Existing shadow, qualification, default-off, and service-admission controls
  remain in force.
- The loopback-only origin checks in the Go runner and TS control client cannot
  simply be disabled for Service DNS. Later batches add explicit, bounded
  cluster-service profiles with NetworkPolicy and TLS policy.
- Prometheus Operator CRDs are optional chart features; their absence disables
  ServiceMonitor/PrometheusRule rendering rather than weakening defaults.
