---
schema: openslack.document.v1
id: architecture-host-runtime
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
  - docs/architecture/adr/adr-0007-workflow-driven-host-modules.md
  - packages/host-runtime/README.md
  - packages/host-runtime/src/runtime.ts
---

# Trusted Host Runtime

`@openslack/host-runtime` is a private, trusted, in-process runtime built on a
vendored Cordis core. It gives OpenSlack built-in host modules a shared service
context, dependency-aware lifecycle, typed events, reversible effects, and a
controlled in-memory module replacement operation.

It is not the OpenSlack plugin loader. `@openslack/plugin-host` remains the
Red boundary for declarative workspace and installed plugins. The runtime
never receives a manifest path, workspace plugin directory, module URL, or
user-supplied code string.

## Composition

```text
OpenSlack CLI context
  └─ hostRuntime = "cordis" (opt-in)
       ├─ workspace
       ├─ actionRegistry
       ├─ llmProviderRegistry
       ├─ conversationStore
       └─ pluginHost (same sealed instance as the CLI context)

HostRuntime (Cordis Context)
  ├─ trusted built-in modules
  ├─ activate(module)
  ├─ replace(id, next module)
  └─ snapshot() / dispose()
```

The default setting is `off`; no Cordis context is created and the existing
CLI composition is unchanged. Only the CLI entrypoint reads the host-owned
`OPENSLACK_HOST_RUNTIME` environment value and forwards it as the explicit
`hostRuntime` option. Shared context factories default to `off` and do not
read ambient environment, so programmatic callers and qualification tools are
not affected by it. Invalid CLI selections fail closed with
`OPENSLACK_HOST_RUNTIME_INVALID` before graph construction or plugin loading.
When enabled, the returned context exposes `disposeHostRuntime()` for callers
that own a long-running process. The runtime's `context` is a
restricted facade with tracked `provide` only, and `runtime.provide()` is the
host-level service registration path. `activate()`/`replace()` requests are
serialized with synchronous id reservation. Disposal is preemptive and
idempotent: it starts teardown for all owned fibers concurrently, so unrelated
module disposers can overlap while effects within one fiber remain ordered in
reverse registration order.

## API Summary

`HostRuntime.activate()` accepts a `TrustedRuntimeModule` with a stable
`id`, semver `version`, in-process Cordis `definition`, optional `config`, and
optional `replaceable` flag. Activation returns a lifecycle snapshot. A module
waiting for an injected service stays `pending` until that service is
available. Definition metadata and plain config data are captured once as a
recursive frozen snapshot before asynchronous mounting; mutable built-ins,
class instances, and function-valued config are rejected with
`HOST_RUNTIME_MODULE_INVALID`. Captured plugin callbacks and config-validator
functions remain trusted executable code.
Cordis decorator-inherited `inject` metadata and `Config: null` are accepted;
invalid metadata shapes and overlong definition names fail with
`HOST_RUNTIME_MODULE_INVALID` before registry insertion.

`HostRuntime.replace()` is allowed only for a module whose current definition
set `replaceable: true`. It releases the current fiber, starts the next
definition with a new generation, and remounts the previous definition when
the replacement fails to start. If rollback also fails, the module is
reported as `failed`; successful replacement is never reported in that case.
Replacement cannot undo external side effects performed before disposal.
Snapshots retain the module id as `unloading` throughout an in-flight
replacement; the replacement generation is published atomically on success.

`snapshot()` returns only ids, versions, generations, lifecycle states,
replaceability, bounded error codes, and live Cordis service names (including
services provided by trusted modules). It does not return raw config,
credentials, stack traces, or module source. Manually removed host services
disappear immediately while their asynchronous cleanup remains owned by the
runtime until `dispose()` finishes. Failures reached after activation through
dependency reloads include a bounded error code without exposing raw Error
objects.

## Security Properties

- Only host-owned composition code may construct or call `HostRuntime`.
- `packages/host-runtime/**` is covered by Red Zone classification, CODEOWNERS,
  and constitutional path policy; changes require human approval.
- There is no filesystem watcher, package manager, `pnpm`, `node:vm`, or
  dynamic module import in the runtime.
- Cordis is not a sandbox. Trusted modules share process authority, so module
  admission is a repository review and host composition decision.
- `openslack.plugin.v1`, provider kinds, declarative contribution kinds, MCP
  tool catalogs, and Go service boundaries are not changed.
- Disposal preempts pending plugin activation, awaits ordinary asynchronous
  effect setup cleanup, and supports re-entrant disposal requests from a
  disposer without releasing external callers before teardown finishes.

## Out of Scope

Automatic source-file HMR, installing plugin bundles, third-party module
execution, and external MCP runtime administration require separate ADR,
threat-model, isolation, and governance work.

## Workflow-driven Host Modules

The higher-level host-module layer adds an explicit trusted module catalog and
approval-gated transitions. The durable transition ledger, desired state,
claims, fencing tokens, and receipts live in the Go
`host-module-control-server` entry point in `services/workflow-control`. The TS
`RemoteHostModuleController` executes claimed transitions against the local
Cordis runtime and reports observed results back to Go. It never re-executes an
already applied transition, and a claimed transition is applied only by the
caller that successfully claims its lease. Reclaiming an expired lease
increments the Go fencing token; stale results are rejected.
Remote claims and failures are read back from the authority before they become
terminal receipts; transport errors and nonterminal records map to retry or
reconciliation, never a fabricated failed receipt. Both local and remote
startup reconcile desired state before draining pending work, and seed the
runtime generation floor from durable desired-state generations.

The `openslack.host_module.inspect` workflow capability is read-only. The
`openslack.host_module.transition` capability is effectful, requires a trusted
workflow, execute mode, authenticated workflow-effect authorization, and a
host-injected approval port. A worker without a host transport fails closed.
The v2 worker loader enables the durable local-dev transport only when
`OPENSLACK_WORKFLOW_RUNNER_HOST_MODULE_TRANSPORT=durable` is explicitly set;
the CLI host bridge services those intents while a runner job is active.
The host coordinator reconciles before draining sequenced intents and stops at
the first transient failure to preserve dependency order. Worker bridges start
only for workflows declaring the host-module transition effect, use idle
backoff, and perform a bounded final drain after the job terminates.
The local file store and `DurableHostModuleTransitionPort` remain explicit
local-dev/offline adapters, not multi-host production authority.
