# @openslack/host-runtime

Private, trusted, in-process Cordis runtime for OpenSlack built-in host
modules. It is not a public plugin package and it is not an executable
third-party plugin surface.

## Scope

The package vendors the Cordis core from
`deepseek-harness` at commit
`e018ed8b99eca2bef24dcd5299146e4e9ab002c4` (`vendor/cordis` and the minimal
`vendor/cosmokit` helpers it requires). Cordis and cosmokit are MIT-licensed;
the preserved license texts are `LICENSE.cordis` and `LICENSE.cosmokit`.

Local adaptations:

- rewritten relative `.ts` import specifiers to `.js` for the OpenSlack
  NodeNext build;
- replaced `@deepseek-ai/cosmokit` specifiers with an in-package relative
  path;
- replaced the type-only `@standard-schema/spec` import with a local
  `src/vendor/standard-schema.ts` shim;
- omitted DSH Loader, Include, Group, HMR, plugin-manager, and dynamic
  execution packages;
- bounded local correctness fixes for prepend registration, reverse-order
  sequential disposal, per-effect disposer failure isolation, iterator
  completion and cancellation, event option ownership, boolean event unregister
  results, service-registration rollback, per-fiber config schemas, and
  exception-safe reflection and logging;
- formatted with the repository Prettier configuration, linted under the root
  ESLint configuration, and typechecked with the same strict TypeScript flags
  as first-party code. There is no vendor lint, format, or strictness
  exemption; type-only upstream declaration merges use exported interfaces and
  explicit value types without changing runtime behavior.

These adaptations are covered by host-runtime regression tests. No OpenSlack
source imports `@deepseek-ai/*`.

## Trust boundary

`HostRuntime` accepts only in-process Cordis plugin definitions supplied by an
OpenSlack composition root. It has no file watcher, package installer,
workspace module loader, URL loader, `node:vm`, or dynamic `import()` path.
The runtime is not a sandbox: trusted modules run with the host process's
authority and must be reviewed as host code.

`openslack.plugin.v1` remains declarative. Workspace and installed manifest
providers cannot call `HostRuntime.activate()` or `replace()`.

## API

- `activate({ id, version, definition, config?, replaceable? })` mounts one
  trusted module through Cordis and returns its lifecycle snapshot. The
  executable `apply` callback and config validator function are captured once;
  declarative definition metadata is recursively copied and frozen. Config is
  an immutable snapshot of primitive, plain-object, and ordinary-array data
  (including symbol keys and cycles). Functions, class instances, and mutable
  built-ins such as Date, Map, Set, RegExp, and typed arrays are rejected with
  `HOST_RUNTIME_MODULE_INVALID`; callers must pass plain data. Validator
  closures and plugin callbacks remain trusted code, not cloned state. A
  plain `~standard` validator receiver is snapshotted so later mutations of
  its data fields do not alter rollback validation; non-plain receivers are
  rejected. Decorator-style inherited `inject` metadata (including array and
  plain-object parents), `inject: null`, and `Config: null` follow Cordis
  semantics. Invalid metadata shapes, overlong names and oversized version
  metadata are rejected before a registry entry is created.
- `replace(id, next)` performs a controlled hot replacement of a module whose
  current definition set `replaceable: true`. If the replacement fails to
  start, the previous in-memory definition is mounted again; if rollback also
  fails, the module remains `failed` and the result is never reported as
  successful. External side effects already performed by a module are not
  rolled back. During an in-flight replacement the existing id remains in
  snapshots with state `unloading`; a new generation appears only after the
  replacement commits.
- `snapshot()` returns stable module/service metadata without raw configuration
  or credentials. Service names come from the live Cordis store, so both
  host-provided and module-provided services appear while available. A later
  dependency-triggered fiber failure records a bounded `lastErrorCode`.
- `provide(name, value)` registers one host-owned service and returns an
  idempotent boolean disposer. Reserved Cordis and language property names are
  rejected with `HostRuntimeError('HOST_RUNTIME_SERVICE_INVALID')`. The first
  removal starts asynchronous cleanup and returns `true`, later calls return
  `false`; cleanup errors are logged and pending manual cleanup is awaited by
  `dispose()`.
- `dispose()` releases module fibers and provided services; every caller shares
  the same teardown promise and resolves only after cleanup finishes. It
  preempts pending plugin setup instead of queuing behind an unresolved
  `apply`; ordinary Promise-shaped effects still join their setup so returned
  disposers are awaited. A disposer may call `dispose()` re-entrantly without
  waiting on itself, while external concurrent callers still await full
  cleanup.
- `context` is a restricted `HostRuntimeContext` facade with the tracked
  `provide` capability only. It is not the raw Cordis root context. Modules
  receive their own Cordis child contexts through normal plugin injection.

The runtime is never exposed through MCP, Operator actions, or the CLI to an
agent or user-supplied configuration. `activate()` and `replace()` requests
are serialized; pending module ids reject concurrent duplicates. `dispose()`
preempts an in-flight activation or replacement and starts teardown of all
owned fibers concurrently, so independent module disposers may overlap, while
each individual fiber still runs its own effects in reverse registration
order. Nested lifecycle mutations from an active runtime operation are
rejected as `HOST_RUNTIME_LIFECYCLE_REENTRANT`; disposal remains allowed as a
preempting request.

`packages/host-runtime/**` is a Red governance path: changes require human
approval and CODEOWNER review.

## Workflow-driven trusted module transitions

The package also provides:

- `HostModuleCatalog`: an explicit composition-root registry of immutable
  `HostModuleDescriptor` metadata and host-owned trusted module definitions;
- `HostModuleController`: local-dev controller for approval-gated
  `activate` / `replace` / `deactivate` transitions with idempotent
  `transitionId` receipts, desired-state persistence, audit events, and startup
  `reconcile()`;
- `HostModuleControlClient`: HTTP client for the Go
  `host-module-control-server` authority in `services/workflow-control`;
- `RemoteHostModuleController`: production host-side reconciler that obtains
  durable transition approval/claim state from the Go service, applies the
  local Cordis module transition, and reports the observed result;
- `FileHostModuleStateStore` and `DurableHostModuleTransitionPort`: explicit
  local-dev/offline adapters under `.openslack.local/host-runtime/`. They are
  not the multi-host production authority; use the Go control service when
  durable cross-process state is required.

Requests contain only catalog `moduleId`, `version`, `action`, and bounded
correlation metadata. They cannot contain module paths, URLs, source code, or
config. A controller without an injected approval port denies every transition.
The remote controller also requires its host approval port before claiming or
applying pending, pre-approved, or reclaimed transitions; catalog policy must
match the full local descriptor, not only its digest.
A duplicate request for an already applied transition returns the stored
receipt without replaying local module side effects. A claimed transition is
executed only when this controller obtains the lease; an expired lease is
reclaimed through a new claim and fencing token.

Failure reporting never uses a replayed or foreign fencing token: an active
claim belongs to its executor, and an already-`approved` record is closed only
after this controller claims it. Domain errors are read back from the authority,
so transport/proxy errors never become terminal receipts, and `appliedAt` is
present only on `applied` receipts. Desired-state generations seed the runtime
counter after restart; startup runs `reconcile()` before pending intents or
transitions so restored modules are not removed as missing.

`HostModuleHostCoordinator` owns durable-worker orchestration for embedded
hosts: it reconciles first, drains intents by persisted sequence, stops at the
first retryable failure, writes receipts before terminal deletion, and leaves
`reconciliation_required` retryable. Intent and receipt filenames are hashed
for Windows portability; malformed or mismatched artifacts are quarantined
individually. Execution deadlines bound caller-visible waiting while committed
mutations finalize in the background under the controller queue and lease.
