---
schema: openslack.document.v1
id: operations-kubernetes-qualification
status: In Review
authority: canonical
audience:
  - operators
  - contributors
  - reviewers
owner: operations
updated: 2026-12-27
sources:
  - docs/architecture/adr/adr-0008-kubernetes-deployment-boundary.md
---

# Kubernetes Qualification Runbook

This runbook describes deployment qualification only. It does not grant
runtime admission, release status, live verification, or production readiness.

## Static Gate

Render every Helm chart with a pinned Helm image and verify immutable image
digests, restricted Pod security, resources, probes, services, and
NetworkPolicy:

```bash
bun run k8s:verify
```

The default renderer is always the digest-pinned `alpine/helm:3.17.3` image,
even when another `helm` executable is on `PATH`. Setting `HELM_BIN` is an
explicit opt-in to a host or custom executable for that invocation; its
version is then the operator's responsibility and is not covered by the
pinned-image guarantee.

Charts live under `deploy/kubernetes/charts/<service>`. Each chart references
existing Secrets; no credential value belongs in values or Git.

## Disposable Cluster Gate

Dynamic qualification requires an explicit kube context that points at a
disposable cluster. The script never selects the user's current context by
default:

```bash
OPENSLACK_K8S_QUALIFY_CONTEXT=kind-openslack \
  bun run k8s:qualify foundation
```

The script creates and deletes a uniquely named namespace, refuses privileged
workloads or host paths, and uses ephemeral PostgreSQL only inside that
namespace. That database is a test fixture, not a production deployment
pattern.

The `organization-graph` profile requires an already loaded image digest:

```bash
OPENSLACK_K8S_QUALIFY_CONTEXT=kind-openslack \
OPENSLACK_ORGANIZATION_GRAPH_IMAGE=example.invalid/organization-graph \
OPENSLACK_ORGANIZATION_GRAPH_DIGEST=sha256:<64 lowercase hex> \
  bun run k8s:qualify organization-graph
```

Production promotion is a separate review with backup/PITR recovery, Secret
rotation, database failure, Pod eviction, NetworkPolicy negative tests,
monitoring, load, and supply-chain evidence.

The `workflow-control` profile enables the shadow and authority HTTP
components against one disposable PostgreSQL fixture and the shared migration
chain:

```bash
OPENSLACK_K8S_QUALIFY_CONTEXT=kind-openslack \
OPENSLACK_WORKFLOW_CONTROL_IMAGE=example.invalid/workflow-control \
OPENSLACK_WORKFLOW_CONTROL_DIGEST=sha256:<64 lowercase hex> \
  bun run k8s:qualify workflow-control
```

Both components remain explicit toggles. Enabling the authority requires its
bearer-token SHA-256 key in the pre-existing Secret; the qualification script
generates isolated test values only for its temporary namespace. The chart
schema accepts the Go-supported `authority.mode=disabled` setting. The
host-module control server is not delivered by this batch and has no rendered
workload or readiness probe; the profile does not qualify one.

`governance-control` qualifies the default shadow path with authority silently
disabled:

```bash
OPENSLACK_K8S_QUALIFY_CONTEXT=kind-openslack \
OPENSLACK_GOVERNANCE_CONTROL_IMAGE=example.invalid/governance-control \
OPENSLACK_GOVERNANCE_CONTROL_DIGEST=sha256:<64 lowercase hex> \
  bun run k8s:qualify governance-control
```

`notification-delivery` qualifies the single-replica HTTP/worker/recovery
process with a disposable pepper and vendor token:

```bash
OPENSLACK_K8S_QUALIFY_CONTEXT=kind-openslack \
OPENSLACK_NOTIFICATION_DELIVERY_IMAGE=example.invalid/notification-delivery \
OPENSLACK_NOTIFICATION_DELIVERY_DIGEST=sha256:<64 lowercase hex> \
  bun run k8s:qualify notification-delivery
```

The chart schema fixes `replicaCount` to 1. The Deployment uses the frozen
service's approved startup path: it runs its migration chain and verifies that
the schema is clean before serving. There is no migration hook Job,
`NOTIFICATION_MIGRATE_ONLY`, or `NOTIFICATION_SKIP_MIGRATIONS` switch in the
chart. Multi-replica worker and lease contention qualification remains a
separate gate; this profile grants no service admission or production readiness.
When `runtime.workerVendorScope` enables vendor delivery, the separate
`networkPolicy.vendorEgressPeers` TCP 443 rule supplies the public HTTPS path;
database egress stays on the database port.

`deploy/kubernetes/charts/workflow-runner` defines the planned single-workspace
StatefulSet shape with `replicas: 1`, a retained ReadWriteOnce workspace PVC,
read-only root filesystem, and explicit `internal` / `cluster-service-v1`
transport with role-pinned Service origins. The runner's own callback origin
is derived from its rendered Service fullname; companion budget and authority
Service names are explicit values. workflow-control defaults to the stable
fullname `workflow-control`, producing `workflow-control-budget` and
`workflow-control-authority`; an installation that overrides that fullname
must set the runner's matching companion names. Workspace and caller defaults
on the runner align with workflow-control (`workspace.demo`,
`typescript:workflow-control`, `typescript:budget-qualification`), while the
installer still provisions matching bearer credentials. It deliberately has
no migration hook because workflow-control owns the shared migration chain.

The chart passes the static render and schema gate. Passing that gate does not
prove that a dedicated runner image containing the pinned Node/Bun runtime and
sealed bundle has been built, nor that any live profile or full crash-recovery
gate has passed.

The existing bundle builder stages exactly three files: the bundled
`workflow-runner-worker.cjs`, the target-platform `runner-node` executable, and
`workflow-runner-bundle.v1.json`. The Kubernetes runner image must therefore be
built on Linux/amd64 (or stage a matching Linux Node binary) and must bake in
the manifest hash reported by that builder. Using the macOS developer Node
binary or mounting a host checkout into the Pod is not an acceptable
qualification substitute.

The dedicated image can be built with:

```bash
bash scripts/kubernetes/build-runner-image.sh \
  openslack-workflow-runner:qualification
```

The build uses a temporary context, stages the sealed bundle with the Linux
Node binary extracted from the pinned Node image, copies the bundle owner-only
as UID/GID `65534`, and prints the exact manifest SHA-256 to supply as
`runtime.bundleManifestSha256` in the workflow-runner Chart.

The current runner live profile qualifies only StatefulSet startup, schema-13
database attachment, PVC creation, readiness, and Pod replacement:

```bash
OPENSLACK_K8S_QUALIFY_CONTEXT=kind-openslack \
OPENSLACK_RUNNER_IMAGE=example.invalid/workflow-runner \
OPENSLACK_RUNNER_DIGEST=sha256:<64 lowercase hex> \
OPENSLACK_RUNNER_BUNDLE_MANIFEST_SHA256=<manifest sha256 printed by build> \
OPENSLACK_WORKFLOW_CONTROL_IMAGE=example.invalid/workflow-control \
OPENSLACK_WORKFLOW_CONTROL_DIGEST=sha256:<64 lowercase hex> \
  bun run k8s:qualify workflow-runner
```

The migration chain ends at `000013_create_host_module_control` (which adds the
host-module authority namespace) and the runner profile's current schema
version is 13. This is not a full workflow
crash-recovery qualification: sealed worker job
execution, mid-run Pod kill/checkpoint restore, and cancellation propagation
remain separate gates. The profile does verify that scaling to a second replica
is rejected with `WORKSPACE_SINGLETON_UNAVAILABLE` by the PostgreSQL workspace
advisory lock before returning to replicas=1.
