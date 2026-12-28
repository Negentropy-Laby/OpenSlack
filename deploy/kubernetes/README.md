# OpenSlack Kubernetes deployment qualification

This directory contains deployment templates only. Installing a chart is not a
production admission or release claim. The governing decision is ADR-0008 and
the qualification procedure is documented in
`docs/operations/kubernetes-qualification.md`.

## Contract

- One Helm chart per Go service boundary under `charts/<service>`.
- Images are referenced by immutable `@sha256:` digest; mutating tags are
  rejected by each chart's `values.schema.json`.
- Credentials are read from pre-existing Secrets. Charts never create Secrets
  or accept plaintext passwords, tokens, or private keys in values.
- Production PostgreSQL is external to application charts. Disposable
  qualification databases are test fixtures only.
- Migration ownership is explicit per chart. `workflow-control`,
  `organization-graph`, and `governance-control` run migrations from the same
  pinned image in a Helm pre-install/pre-upgrade hook; their application Pods
  do not migrate. The frozen `notification-delivery` service is the approved
  single-replica exception: its Pod runs the migration chain on startup and
  the chart has no migration hook or migrate-only/skip switch.
  `workflow-runner` has no migration hook because its database schema is owned
  by `workflow-control`.
- Defaults use restricted Pod security, non-root UID `65534`, a read-only root
  filesystem, no privilege escalation, dropped capabilities, RuntimeDefault
  seccomp, resource requests/limits, and NetworkPolicy.
- Workloads set `enableServiceLinks: false`: closed Go configuration loaders
  reject Kubernetes-injected `*_SERVICE_*` variables that share their service
  prefixes, and no workload currently consumes service-link environment
  variables.
- ServiceMonitor and PrometheusRule rendering is opt-in and requires the
  Prometheus Operator CRDs in the target cluster.

## Commands

```bash
bun run k8s:verify
OPENSLACK_K8S_QUALIFY_CONTEXT=kind-openslack bun run k8s:qualify foundation
```

The dynamic gate always targets an explicitly named disposable kube context.
It never falls back to the current context and never applies to a shared
development or production cluster.
