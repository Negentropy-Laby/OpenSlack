---
schema: openslack.document.v1
id: architecture-adr-workflow-driven-host-modules
status: In Review
authority: canonical
audience:
  - contributors
  - reviewers
  - security
owner: architecture
updated: 2026-12-24
sources:
  - docs/architecture/adr/adr-0006-trusted-host-runtime.md
  - docs/architecture/contracts/workflow-spec.md
  - docs/security/plugin-trust-model.md
---

# ADR-0007: Workflow-Driven Trusted Host Module Transitions

## Decision

Allow a trusted WorkflowSpec to request lifecycle transitions of explicitly
registered in-process host modules through the governed
`openslack.host_module.transition` capability. Workflows reference only a
catalog `moduleId + version`; they cannot supply paths, URLs, source code, or
configuration. `openslack.host_module.inspect` is the read-only status surface.

The host side is split into a catalog, an approval-gated controller, a durable
desired-state store, and a worker transport. A `HostRuntime` never receives
untrusted module code.

## Rationale

- WorkflowSpec already controls which capability runs via branches, loops, and
  subworkflows. Host-module transitions extend that control to trusted feature
  lifecycle without turning workflows into arbitrary code loaders.
- The explicit catalog fixes module identity and digest before a workflow can
  ask for a change.
- Controller receipts, desired state, and reconciliation make restart behavior
  explicit instead of relying on process-local Cordis fibers.
- A worker-side durable transport avoids letting sealed workflow workers mutate
  host process memory across a process boundary.

## Trust and Approval Boundary

- `HostModuleCatalog` is constructed only by a host composition root from
  trusted in-process module definitions.
- Every transition requires an injected `HostModuleApprovalPort`; absence of a
  port denies the request. The remote controller enforces this local host gate
  for pending, pre-approved, and reclaimed records and compares the full
  normalized catalog descriptor, not only its digest.
- A remote controller may close a record only with a claim it just obtained (or
  an expired claim it successfully reclaimed). Approval denial, binding
  failure, and application failure are read back from Go; nonterminal or
  transport-ambiguous outcomes remain reconciliation work rather than terminal
  failed receipts.
- Effectful workflow transitions require execute mode, trusted workflow
  permissions, and the existing authenticated Workflow effect authorization
  path.
- Dry-run, preview, validate, untrusted workflows, and workers without a host
  transport fail closed.
- `openslack.plugin.v1` providers remain declarative. No workspace or installed
  plugin manifest can select or load a host module.
- No MCP/Operator tool is added for arbitrary host-module transitions.

## State and Recovery

Actions are `activate`, `replace`, and `deactivate`, identified by a bounded
`transitionId`. Receipts are idempotent by `transitionId`; conflicting reuse is
rejected. The production durable authority is the default-off Go
`host-module-control-server` entry point in `services/workflow-control`, backed
by PostgreSQL: it owns catalog metadata, desired state, transition ledger,
approval references, claims/leases/fencing tokens, receipts, and reconciliation
status. The TS `HostModuleControlClient` and `RemoteHostModuleController` call
that service and execute only local Cordis transitions. The file-backed state
store and `DurableHostModuleTransitionPort` are explicit local-dev/offline
adapters, not the multi-host authority.

## Process Boundary

The Go service owns the durable transition state machine and claim/fencing
boundary. The TS host applies a claimed transition to its local Cordis runtime
and reports the observed result; Go never loads JS modules. This is not a
Kubernetes consistency or cross-host module execution claim: Kubernetes
desired-state reconciliation remains a separate future operator/CRD batch.
