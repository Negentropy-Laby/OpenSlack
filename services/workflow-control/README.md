# Workflow Control

This module contains the GS7-A pure Go consumer of the TypeScript-owned Workflow Control v1
contract, the GS7-B PostgreSQL shadow observation service, the explicit GS8-B runner-lifecycle
control plane, the GS9-B default-off PostgreSQL authority qualification spine, the GS9-C
checkpoint/resume differential observer, and the GS9-D effect decision/audit differential
observer. It also contains the GS9-E1 budget operational contract mirror and the GS9-E2 default-off
PostgreSQL budget qualification authority, the GS9-F1 runner-v2 transport foundation, the GS9-F2a
authority-binding contract mirror, and the default-off GS9-F2b runtime-delivery qualification
profile. GS9-I removes the remaining public TypeScript writer and legacy worker execution paths;
the seven Go servers, including the default-off `host-module-control-server`, remain separate entry
points with separate configuration and authority boundaries.

The GS7-B service is observational only. It durably records exact TypeScript observations,
idempotency receipts, parity mismatches, and ambiguous commit outcomes. A mismatch advances the
source observation sequence but does not advance the matched projection head. The service exposes
only observation ingest, projection, health, version, and low-cardinality metrics routes.

The default `cmd/server` remains the credential-free observational service and never starts a
worker. The default-off `cmd/runner-server` owns only runner job admission, attempts, leases,
fencing, cancellation controls, process supervision, and protocol receipts. It launches one
externally SHA-256-anchored TypeScript worker bundle by direct argv, never a command supplied by an
HTTP request or job. `@openslack/workflows` still owns JavaScript execution, provider calls,
RunStore, checkpoints, resume, effect approval and execution, and budgets through GS8. GS9 alone
may transfer those records.

At the current GS9-I boundary, the packaged TypeScript worker executes only sealed runner-v2 jobs
whose route and complete runtime bindings select Go Workflow Control authority. The public/full
RunStore writer and writer-shaped projection factory are gone; ordinary consumers use the bounded
read-only projection surface. TypeScript-historical local state is inspectable evidence, never a
mutation fallback.

Run the module tests with the pinned repository toolchain:

```bash
GOWORK=off go test ./...
GOWORK=off go test -race ./... -count=5
```

For an isolated local PostgreSQL stack:

```bash
WORKFLOW_CONTROL_SERVICE_BUILD_SHA=$(git rev-parse HEAD) docker compose up --build
```

The listener is loopback-only by default. Container composition explicitly selects `internal`
mode while publishing the application port only on `127.0.0.1`. The API contract is frozen in
`docs/api/openapi.yaml`.

## Explicit runner control mode

The image also contains `/runner-server`, but its entry point remains `/server`; runner control
cannot start accidentally. A runner operator must override the entry point and supply all closed
bindings, including:

```text
WORKFLOW_RUNNER_CONTROL_ENABLED=1
DATABASE_URL=postgres://...
WORKFLOW_RUNNER_CONTROL_HTTP_BIND=127.0.0.1:8081
WORKFLOW_RUNNER_CONTROL_NETWORK_MODE=loopback
WORKFLOW_RUNNER_CONTROL_SERVICE_BUILD_SHA=<64 lowercase hex>
WORKFLOW_RUNNER_CONTROL_BEARER_TOKEN_SHA256=<sha256 of bearer token>
WORKFLOW_RUNNER_CONTROL_WORKSPACE_ID=<workspace id>
WORKFLOW_RUNNER_CONTROL_INSTANCE_ID=<supervisor prefix>
WORKFLOW_RUNNER_CONTROL_BUNDLE_ROOT=<absolute sealed bundle root>
WORKFLOW_RUNNER_CONTROL_BUNDLE_MANIFEST_SHA256=<64 lowercase hex>
WORKFLOW_RUNNER_CONTROL_WORKSPACE_ROOT=<absolute workspace root>
WORKFLOW_RUNNER_CONTROL_DESCRIPTOR_ROOT=<absolute owner-only descriptor root>
WORKFLOW_RUNNER_CONTROL_LEASE_DURATION_MS=<optional 60000..86400000; default 60000>
WORKFLOW_CONTROL_HEALTH_URL=http://127.0.0.1:8081/health/ready
```

The external bundle root is a closed directory containing exactly the reviewed manifest, a copied
`runner-node` executable, and the self-contained `workflow-runner-worker.cjs` entrypoint. The `.cjs`
suffix fixes CommonJS parsing at the file itself, regardless of an ancestor package's module mode. The
manifest's `runnerBuildHash` is the SHA-256 of that entrypoint and is recomputed at startup; extra
files, subdirectories, links, reparse points, or any byte drift fail closed. The health URL override
is required when the container entry point is changed to `/runner-server`, because the image's
shadow-only default listens on port 8080 while runner control defaults to port 8081.

Only Linux and Windows are admitted because those are the platforms with qualified parent-death
and process-tree termination behavior. One PostgreSQL advisory lock permits only one runner-server
for a workspace. Every boot receives a fresh supervisor identity so orphan recovery cannot confuse
a restarted process with its predecessor.

The runner API is private, bearer-authenticated, single-workspace, canonical JSON only, and defined
in `docs/api/runner-openapi.yaml`. It is an admission and inspection surface; workflow source,
arguments, prompts, credentials, arbitrary paths, arbitrary URLs, approval decisions, and budget
decisions are not accepted.

Stage the reviewed three-file bundle with
`bun scripts/qualification/workflow-runner-bundle.ts stage --bundle-root <absolute-root> --node-executable <absolute-node>`.
The current bundle contains only the sealed Go-authority v2 worker. Its frozen source policy rejects
`workflowSource: builtin` before any catalog path lookup. The removed v1 worker followed the same rule;
its contract and qualification evidence remain historical rather than executable. Builtin discovery
outside the sealed worker remains a non-authoritative TypeScript catalog concern.

The lease duration is a hard, immutable execution bound; heartbeats prove liveness but do not
extend it. The configuration is extension-only: operators running work that may exceed the
qualified 60-second default can select up to the frozen 24-hour protocol limit. Lease expiry still
uses the existing bounded cancellation and terminal-recording path.

## Explicit GS9-B authority qualification mode

The image contains `/authority-server`, but its default entry point remains the observational
`/server`. Without `WORKFLOW_CONTROL_AUTHORITY_MODE=local-qualification-v1`, the authority binary
exposes only health, version, and metrics; mutation routes are not registered. The explicit mode
also requires an exact loopback bind, database, service-build SHA-256, bearer-token SHA-256,
workspace, caller, and positive routing epoch.

The qualification store owns only immutable route registration and the Workflow run
state/revision/phase/resume-generation spine. It commits the run head, append-only transition
event, byte-exact receipt, and outbox in one PostgreSQL transaction. It remains separate from the
GS8 runner job/attempt/lease/fence namespace and does not own checkpoints, approvals, effects,
budgets, active routing, CLI or MCP client reads, or TypeScript RunStore records. Its API is frozen in
`docs/api/authority-openapi.yaml`; its evidence ceiling is documented in
`docs/testing/gs9b-qualification.md`.

## Explicit GS9-C checkpoint shadow qualification mode

The image also contains `/checkpoint-shadow-server`; the default entry point remains `/server`.
Without `WORKFLOW_CONTROL_CHECKPOINT_SHADOW_MODE=local-qualification-v1`, the checkpoint binary is
health-only and does not register observation or read routes. Explicit qualification additionally
requires a loopback bind, database, exact service-build SHA-256, bearer-token SHA-256, workspace,
and caller binding:

```text
WORKFLOW_CONTROL_CHECKPOINT_SHADOW_MODE=local-qualification-v1
WORKFLOW_CONTROL_CHECKPOINT_SHADOW_HTTP_BIND=127.0.0.1:8083
WORKFLOW_CONTROL_CHECKPOINT_SHADOW_SERVICE_BUILD_SHA=<64 lowercase hex>
WORKFLOW_CONTROL_CHECKPOINT_SHADOW_BEARER_TOKEN_SHA256=<sha256 of bearer token>
WORKFLOW_CONTROL_CHECKPOINT_SHADOW_WORKSPACE_ID=<workspace id>
WORKFLOW_CONTROL_CHECKPOINT_SHADOW_CALLER_ID=<caller id>
```

TypeScript remains the only checkpoint-head, resume-generation, and artifact writer. It persists
the bounded artifact and canonical control head before it durably journals a credential-free
`checkpoint_commit` or `resume_advance` observation. The Go server recomputes parity in the
isolated `workflow_control_checkpoint_shadow_*` namespace and stores exact receipts and unresolved
commit evidence. A Go outage, mismatch, or reconciliation result cannot change or roll back the
TypeScript commit and cannot authorize resume. Artifact bytes never cross the observation wire.

The API is frozen in `docs/api/checkpoint-shadow-openapi.yaml`; the boundary and evidence ceiling
are documented in `docs/architecture/checkpoint-shadow.md` and
`docs/testing/gs9c-qualification.md`. This batch does not activate runner v2, Go Workflow
authority, routing, canary, approval/effect authority, durable budget authority, or production
cutover.

## Explicit GS9-D effect shadow qualification mode

The image also contains `/effect-shadow-server`; the default entry point remains `/server`.
Without `WORKFLOW_CONTROL_EFFECT_SHADOW_MODE=local-qualification-v1`, the effect-shadow binary is
health-only and does not register observation or read routes. Explicit qualification requires a
loopback bind, database, exact service-build SHA-256, bearer-token SHA-256, workspace, and caller:

```text
WORKFLOW_CONTROL_EFFECT_SHADOW_MODE=local-qualification-v1
WORKFLOW_CONTROL_EFFECT_SHADOW_HTTP_BIND=127.0.0.1:8084
WORKFLOW_CONTROL_EFFECT_SHADOW_SERVICE_BUILD_SHA=<64 lowercase hex>
WORKFLOW_CONTROL_EFFECT_SHADOW_BEARER_TOKEN_SHA256=<sha256 of bearer token>
WORKFLOW_CONTROL_EFFECT_SHADOW_WORKSPACE_ID=<workspace id>
WORKFLOW_CONTROL_EFFECT_SHADOW_CALLER_ID=<caller id>
```

TypeScript remains the sole effect decision, approval, execution-claim, outcome, and audit writer.
It durably journals only the sanitized `approval_created`, `approval_decided`, and
`audit_recorded` projections after the owner-local transition. Go stores differential parity,
byte-exact receipts, matched decision/audit outbox evidence, and unknown-commit reconciliation in
the isolated `workflow_control_effect_shadow_*` namespace. Immutable 202 receipts are closed only
through the internal observer resolve route using the original envelope and idempotency key;
accepted closure evidence is stored separately, and `committedAt` denotes transaction acceptance
rather than an externally visible post-COMMIT instant. The outbox is read-only and cannot
publish, acknowledge, grant, or execute an effect; callers traverse it with the opaque keyset
cursor returned by each bounded page.

The API is frozen in `docs/api/effect-shadow-openapi.yaml`; the boundary and evidence ceiling are
documented in `docs/architecture/effect-shadow.md` and `docs/testing/gs9d-qualification.md`. This
batch does not activate runner v2, Go effect authority, routing, canary, production, release, or
TypeScript writer retirement.

## GS9-E1 budget operational contract mirror

The `budgetcontract` package embeds the byte-identical mirror of the TypeScript-owned
`workflow-budget-authority/v1` bundle. It validates closed account, reserve decision, provider
usage, settlement, ledger, exact receipt, and reconciliation records and replays the integer-only
token, `nano_usd`, and call folds. It is validator-only and cannot reserve, settle, authorize, or
persist a budget operation. Existing TypeScript floating-point cost estimates remain outside the
contract authority boundary.

GS9-E1 itself adds no migration, database repository, HTTP API, route, binary, container entry
point, runtime budget client, production worker configuration, runner-v2 delivery, routing, or
canary. GS9-E2 consumes the frozen mirror only inside its separate qualification process.

## Explicit GS9-E2 budget authority qualification mode

The image contains `/budget-authority-server`, but its default entry point remains `/server`.
Without `WORKFLOW_CONTROL_BUDGET_AUTHORITY_MODE=local-qualification-v1`, the budget binary is
health-only and does not open PostgreSQL or register data routes. Explicit qualification requires:

```text
WORKFLOW_CONTROL_BUDGET_AUTHORITY_MODE=local-qualification-v1
WORKFLOW_CONTROL_BUDGET_AUTHORITY_HTTP_BIND=127.0.0.1:8085
WORKFLOW_CONTROL_BUDGET_AUTHORITY_SERVICE_BUILD_SHA=<64 lowercase hex>
WORKFLOW_CONTROL_BUDGET_AUTHORITY_BEARER_TOKEN_SHA256=<sha256 of bearer token>
WORKFLOW_CONTROL_BUDGET_AUTHORITY_WORKSPACE_ID=<workspace id>
WORKFLOW_CONTROL_BUDGET_AUTHORITY_CALLER_ID=<caller id>
WORKFLOW_CONTROL_BUDGET_AUTHORITY_ROUTING_EPOCH=<positive integer>
WORKFLOW_CONTROL_BUDGET_AUTHORITY_POLICY_HASH=<64 lowercase hex>
WORKFLOW_CONTROL_BUDGET_AUTHORITY_LIMIT_TOKENS=<canonical nonnegative int64>
WORKFLOW_CONTROL_BUDGET_AUTHORITY_LIMIT_NANO_USD=<canonical nonnegative int64>
WORKFLOW_CONTROL_BUDGET_AUTHORITY_LIMIT_CALLS=<canonical nonnegative int64>
```

The isolated store owns only qualification accounts, reservations, append-only ledger, exact
receipts, and reconciliation. Each durable record uses the Go-owned
`openslack.workflow_control_budget_durable_record.v1` companion envelope; its embedded frozen E1
record remains a non-authorizing TypeScript operational projection. The outer envelope binds the
qualification authority, writer, mode, build, E1 manifest, closed record kind, projection, and
projection domain hash while declaring `productionAuthority=false`. It locks and CAS-advances an
existing GS9-B running head while keeping account revision independent; it writes no Workflow
transition event and does not reuse the GS8 runner or GS9-C/D shadow tables. Same-key replay is
byte-identical, a different fingerprint conflicts, and an unprovable commit blocks the run through
durable reconciliation.
In local qualification, schema 12 accepts `resumeGeneration=1` with a committed Runner v2
resume and exact F2 proof. It continues a fully settled account or creates the first account at
the current run revision. Older schemas and later generations reject resumed budget mutations.
The account retains an immutable canonical genesis snapshot. Restart verification folds every
closed ledger kind from that anchor and requires byte/hash equality with the current account;
anchor or ledger drift, including a provider-attempt ledger/usage-receipt mismatch, fails closed.
Exact same-key replay is returned before active build and policy checks. Provider-outcome
reconciliation leaves its unresolved
reservation open and latches the run, while a settled reservation's `closedAt` equals its terminal
ledger timestamp. An open budget database-commit reconciliation also blocks the shared GS9-B run
writer, so another authority path cannot bypass ambiguity.

The closed API is frozen in `docs/api/budget-authority-openapi.yaml`. Architecture and qualification
requirements are in `docs/architecture/budget-authority.md` and
`docs/testing/gs9e-qualification.md`. The evidence ceiling is `GS9-E LOCAL_PASS / Go durable budget
qualification authority / Go production Workflow budget authority NOT_CLAIMED / Runner v2
NOT_DELIVERED / routing / canary / cutover NOT_ACTIVATED`. There is no production runtime budget
client, provider route, new-record canary, fallback, or TypeScript writer retirement.
The non-secret qualification seed initializes the first account only and is not accepted on the
HTTP wire. `WORKFLOW_BUDGET_PRODUCTION_INITIAL_POLICY_SOURCE NOT_DELIVERED` remains explicit.

## GS9-F2b runtime-delivery qualification

At its original F2b gate, `workflow-control-runner-v2-runtime-delivery-v1` required schema 8,
the v2 qualification switch, loopback mode and the runtime-delivery switch. Its current
minimum is schema 10 for explicit reconciliation and recovery v2. Recovery v3 is opt-in through
`Accept: application/vnd.openslack.workflow-run-recovery-evidence.v3+json` and requires schema 11.
Its continuations preserve `recoveryVersion`, `readAt`, `snapshot` and `afterBindingId`; ordinary
requests keep their previous response version. Rollback retains derived schema 11 metadata and
schema 10 fence/settlement evidence and uses a compatible build. Other profiles retain
their existing minimum versions. F2b added
durable authority-binding stage, resolution, event, receipt, control-delivery ACK, and
reconciliation records around the frozen runner-v2 and F2a bytes. The sealed TypeScript worker
remains the JavaScript, RunStore, checkpoint, effect, provider, and source-authority executor; Go
owns only runner lifecycle, the authority-binding coordinator, exact receipts, and the already
isolated E2 budget qualification ledger.

Checkpoint, effect, and resume events follow stage -> stage ACK -> source commit/point-read ->
resolution -> resolution ACK -> byte-identical runner event -> durable event receipt -> receipt ACK
-> optional decision -> decision ACK. Budget reserve and settle instead bind the exact prepared E1
request as resolution evidence, wait for the resolution ACK, commit/point-read the isolated E2
ledger, and only then emit the byte-identical runner event; the later reserve decision is checked
against that durable E2 result. An individual companion HTTP response loss is point-read with the
original idempotency key. Missing or drifted source evidence, lease/fence/head mismatch, process
loss with outstanding authority, or an unprovable control ACK latches reconciliation and never
chooses another key or locally replays a provider/effect.

At the F2b gate this profile was default-off and qualification-only. The default image entry point,
production v2 submission, new-record routing, canary, cutover, TypeScript writer retirement, release,
and live claims remained unchanged and outside GS9-F2b. GS9-I later removes the qualification-only
TypeScript worker execution mode; it does not rewrite this historical F2b evidence.

GS9-G added an independently default-off new-record canary. Its authenticated binding endpoints expose
only non-secret workspace, caller, mode, epoch, build, capability, acceptance, and token-digest
bindings. Exact receipt replay remains available after new-record acceptance is disabled. Existing
Go-routed runs continue through their recorded active or drain epoch and never fall back to the
ordinary TypeScript writer. The TypeScript route journal is active-only bounded, retains sharded
closed replay evidence, quarantines damaged ordinary entries, and requires reconciliation for the
requested damaged run.

GS9-H retired TypeScript new admission. Authenticated `POST /v1/runner/jobs` and any v2 request carrying
a TypeScript authority route return `410 WORKFLOW_RUNNER_TS_MUTATION_RETIRED` before store mutation.
Go new records and existing Go drain/recovery continue on v2. At the H boundary, legacy v1
reads/cancellation and the underlying parser/worker implementation remained only for closed recovery
pending GS9-I. Safe rollback is a higher Go epoch with new-record acceptance disabled, never a switch
back to the TypeScript writer.

GS9-I deletes the public/full TypeScript RunStore writer, its public writer factory, runner-v1 worker
execution, and the separate v2 qualification-only worker mode and enablement. `run` and `resume` now
reach only the sealed Go-authority v2 composition, which requires complete runtime-delivery and run
authority configuration. Old `ts-local` receipts and frozen v1 bytes remain readable historical
evidence but cannot be admitted, resumed, converted into Go authority, or selected through an
environment rollback value.

No service migration, database schema, stored record, route receipt, or routing epoch is created or
changed by this deletion. It activates no deployment and makes no production, release, or live claim.
Authenticated external regression, hosted exact-head results, review approval, and merge are separate
gates for the exact GS9-I head.

## Host Module Control Server

`cmd/host-module-control-server` is a separate, default-off Go entry point for
the workflow-driven trusted host-module authority. It owns approved catalog
metadata, desired state, transition intents, approval references, claims with
lease/fencing tokens, receipts, and PostgreSQL-backed transition records. It
does not load or execute JavaScript/Cordis modules; the TypeScript host applies
a claimed local transition through `HostRuntime` and reports the observed
result. Claiming an approved transition or reclaiming an expired lease
increments the fencing token; stale results are rejected. An identical result
replay returns the original receipt without changing desired state.

`HOST_MODULE_CONTROL_MODE` accepts `disabled` (also the default when unset) or
`local-qualification-v1`; any other value fails startup. The listener defaults
to `127.0.0.1:8086` and is validated as a loopback bind in every mode. It does
not share the budget authority's default port. `/health/live` and
`/health/ready` return the shared exact newline-terminated bodies
`{"status":"live"}\n` and `{"status":"ready"}\n` (the `\n` is the byte appended
by the JSON encoder and expected by `container-healthcheck`). Explicitly
disabled mode reports ready for its health-only routes, while enabled mode
returns 503 with `{"status":"not_ready"}\n` when the store cannot be reached.
The version endpoint is `/health/version`.

The image contains `/host-module-control-server`; the default entry point is
still `/server`. To enable the data routes, an operator must override the entry
point and provide the closed bindings. The inherited image `HEALTHCHECK` calls
`WORKFLOW_CONTROL_HEALTH_URL`, so an overridden entry point must point it at
the host-module listener:

```text
HOST_MODULE_CONTROL_MODE=local-qualification-v1
DATABASE_URL=postgres://...
HOST_MODULE_CONTROL_HTTP_BIND=127.0.0.1:8086
WORKFLOW_CONTROL_HEALTH_URL=http://127.0.0.1:8086/health/ready
HOST_MODULE_CONTROL_SERVICE_BUILD_SHA=<64 lowercase hex>
HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256=<sha256 of bearer token>
HOST_MODULE_CONTROL_WORKSPACE_ID=<workspace id>
HOST_MODULE_CONTROL_CALLER_ID=<caller id>
```

Every data route requires a matching bearer token and all three binding
headers: `X-OpenSlack-Service-Build`, `X-OpenSlack-Workspace`, and
`X-OpenSlack-Caller`. Missing or mismatched bindings return 403.

When disabled, every `/v1` data route remains registered but returns 503
`HOST_MODULE_CONTROL_DISABLED`; only the unauthenticated health and version
routes are usable. When enabled, startup requires one clean schema-migration row
at schema 13 or the current supported head. The migration is
`000013_create_host_module_control`; it adds an isolated
`host_module_control_*` namespace. Its down migration refuses to remove
non-empty authority tables.

A catalog entry with `requiresApproval=false` creates an already-approved
transition; `requiresApproval=true` keeps the existing pending-approval flow.
`replace` is rejected with `HOST_MODULE_NOT_REPLACEABLE` when the catalog entry
is not replaceable. Rejections preserve `approvalRef` and record error code
`HOST_MODULE_APPROVAL_DENIED`. Applied results carry a generation: receipts are
recorded for every valid terminal result, but desired state only advances when
the reported generation is strictly greater than the stored generation, so a
late result cannot regress a newer desired state.

The HTTP contract is `docs/api/host-module-control-openapi.yaml`. The
TypeScript host client and local file-store adapters are separate follow-up
integration work and are not part of this service slice.
