---
schema: openslack.document.v1
id: architecture-adr-trusted-host-runtime
status: In Review
authority: canonical
audience:
  - contributors
  - reviewers
  - security
owner: architecture
updated: 2026-12-24
sources:
  - docs/security/plugin-trust-model.md
  - packages/host-runtime/README.md
---

# ADR-0006: Trusted In-Process Host Runtime

## Decision

Introduce `@openslack/host-runtime` as a private, opt-in Cordis-based runtime
for **trusted built-in host modules**. Keep `@openslack/plugin-host` and the
declarative `openslack.plugin.v1` contract unchanged as the only path for
workspace, installed, and third-party plugins.

The first implementation vendors only the Cordis core
(`Context`, `Service`, `Fiber`, `Registry`, typed events, and reversible
effects) and adds a controlled in-memory `replace()` operation. It does not
include DSH Loader, file-watching HMR, `pnpm` plugin management, `node:vm`, or
dynamic workspace imports.

## Rationale

Cordis provides a small service-oriented composition model with dependency
injection, scoped contexts, typed event dispatch, and reversible disposers.
Those properties improve internal module boundaries without requiring an
executable third-party plugin system.

DSH's full HMR and plugin-manager stack is intentionally not copied:

- DSH HMR depends on Node internal module-loader interfaces and cache
  eviction, with platform and worker limitations.
- DSH plugin-manager invokes `pnpm` and can run dependency lifecycle scripts.
- Both execute plugin code in the host process; Cordis is not a security
  sandbox.
- OpenSlack's [plugin trust model](../../security/plugin-trust-model.md)
  forbids auto-discovered executable plugins and requires a separate ADR,
  threat model, containment prototype, adversarial tests, and Red approval
  before an executable third-party runtime can exist.

## Runtime Boundary

- Modules are supplied as in-process Cordis definitions by the composition
  root. Module ids and versions are metadata, not authorization.
- Services passed to the runtime are host-owned instances or read-only views.
- `replace()` is host-owned and limited to modules explicitly marked
  `replaceable`. It disposes the current fiber, starts the next definition,
  and remounts the previous definition if the replacement fails to start.
  External side effects already performed by a module are not undone.
- A failed rollback remains `failed`; it is never reported as a successful
  replacement.
- Runtime snapshots expose ids, versions, generations, states, service names,
  and bounded error codes, never raw configuration or credentials.
- No MCP tool, Operator action, CLI argument, workspace manifest, or agent
  tool can activate, replace, or inspect runtime modules.

## Integration

The CLI entrypoint reads the host-owned `OPENSLACK_HOST_RUNTIME` environment
flag and passes the resolved value as the explicit host-owned `hostRuntime`
option. Shared CLI context factories do not read process environment: an
omitted option means `off`. A trusted programmatic caller can therefore pass
the option explicitly without ambient environment changing its composition;
an explicit option is always authoritative. The CLI bootstrap validates the
selection before graph construction and plugin loading. `cordis` constructs
the runtime after the declarative plugin host has been sealed and exposes
`workspace`, `actionRegistry`, `llmProviderRegistry`, `conversationStore`, and
`pluginHost` as services. Invalid selections fail closed with the typed
`OPENSLACK_HOST_RUNTIME_INVALID` diagnostic.
The returned CLI context owns the runtime cleanup function
(`disposeHostRuntime`); long-running entrypoints and the CLI command lifecycle
await it on normal completion or failure.

## Consequences

- OpenSlack gains an internal service container and a controlled module
  lifecycle without changing public plugin manifests or MCP catalogs.
- Vendored Cordis/cosmokit source must be tracked for upstream provenance and
  license notices.
- File-watching hot reload, package installation, and third-party execution
  require separate follow-up decisions and are not implied by this ADR.
