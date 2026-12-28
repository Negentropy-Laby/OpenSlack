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
  completion, event option ownership, and boolean event unregister results.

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
  trusted module through Cordis and returns its lifecycle snapshot.
- `replace(id, next)` performs a controlled hot replacement of a module whose
  current definition set `replaceable: true`. If the replacement fails to
  start, the previous in-memory definition is mounted again; if rollback also
  fails, the module remains `failed` and the result is never reported as
  successful. External side effects already performed by a module are not
  rolled back.
- `snapshot()` returns stable module/service metadata without raw configuration
  or credentials.
- `provide(name, value)` registers one host-owned service and returns an
  idempotent boolean disposer. Reserved Cordis and language property names are
  rejected with `HostRuntimeError('HOST_RUNTIME_SERVICE_INVALID')`.
- `dispose()` releases module fibers and provided services; every caller shares
  the same teardown promise and resolves only after cleanup finishes.
- `context` is a restricted `HostRuntimeContext` facade with the tracked
  `provide` capability only. It is not the raw Cordis root context. Modules
  receive their own Cordis child contexts through normal plugin injection.

The runtime is never exposed through MCP, Operator actions, or the CLI to an
agent or user-supplied configuration. Lifecycle mutation is serialized;
pending module ids reject concurrent duplicates, and disposal wins over an
in-flight activation or replacement.
