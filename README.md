# OpenSlack

**OpenSlack — workflow-first agent collaboration workbench for GitHub-native human-agent teams. Runs standalone, with a governed Negentropy-Lab external slot-preview surface.**

OpenSlack lets heterogeneous AI agents (Claude Code, Codex, reviewers, researchers, custom) function as employees: discover tasks from GitHub Issues, claim them with deterministic git ref locks, work in isolated worktrees, submit output through PRs, and communicate with humans only for approvals and exceptions.

> **Status:** Developer Preview. The standalone local product path is `LOCAL_READY`; live GitHub delivery, clean-machine onboarding, and production claims remain evidence-gated.
> **Repository:** [`Negentropy-Laby/OpenSlack`](https://github.com/Negentropy-Laby/OpenSlack)
> **Project status:** [`memory_bank/t0_core/current_state.md`](memory_bank/t0_core/current_state.md) -- portfolio and workstream state
> **Module telemetry:** [`docs/status/current.md`](docs/status/current.md) -- generated module maturity, commands, and test counts

---

## The Short Version

Three commands to get going:

```bash
bun run openslack setup          # Validate workspace, GitHub auth, golden evals
bun run openslack tui            # Conversation-first workbench
bun run openslack status         # Module health, test counts, GitHub ops
```

```
Workflow --> Agent Work --> PRMS Review --> Human Approval --> Merge --> Collaboration Memory --> Evidence Projection
```

Preview the work, let agents execute it, review the PR, confirm governed actions, and keep the collaboration record. **Evidence Projection** is the integration boundary where external authority systems such as Negentropy-Lab may absorb OpenSlack outputs as read-only audit data. OpenSlack can now produce and diagnose an unsigned `scenario-pack.extension` preview, but only a trusted Negentropy receipt and matching live diagnostics can verify registration state.

See the step-by-step guides: [`docs/user/guides/core-workflows.md`](docs/user/guides/core-workflows.md)
and [`docs/user/guides/dynamic-workflow-workbench.md`](docs/user/guides/dynamic-workflow-workbench.md)

---

## Two Integration Modes

OpenSlack runs as a **standalone workflow-first agent collaboration workbench** for GitHub-native human-agent teams. It also exposes a governed **Negentropy-Lab external SHADOW slot-preview surface** without changing its standalone behavior.

### Standalone Workbench Mode

No external control plane is required. Local workspace, workflow, review, and
evidence features are self-contained; GitHub delivery, model-backed execution,
bot-authored PRs, and human approval still require their documented operator
credentials and hosted-service configuration. The root Memory Bank owns project
planning and portfolio state; GitHub/OpenSlack owns actual claims, pull
requests, reviews, and delivery evidence; `.openslack/modules.yaml` owns module
runtime telemetry.

### Negentropy-Lab Slot Preview

OpenSlack can prepare a `scenario-pack.extension` contribution for a Negentropy-Lab control plane as an external provider:

- `layer: L5`, `defaultGateMode: SHADOW`, `sealed: false`, `allowExternal: true` on the slot definition.
- The OpenSlack contribution would set `providerKind: external` and `gate.mode: SHADOW`.
- OpenSlack exports workflow run evidence, PRMS reports, profile-sync projections, and collaboration summaries as read-only audit material.
- OpenSlack **never owns `AuthorityState`**, never receives a writer handle, and never calls `proposeMutation` or `authorityWriterHandle`.
- All GitHub-side mutations remain ordinary GitHub Issues/PR mutations; any Negentropy-Lab authority mutation would be a governed action request processed by Negentropy-Lab itself.

Use `openslack collaboration integration negentropy export-slot --format json`,
`doctor`, and `status`. Exported previews are always
`readiness: NOT_REGISTERABLE`; OpenSlack neither signs nor registers them. See
[`design/cdd/workstreams/negentropy-integration/README.md`](design/cdd/workstreams/negentropy-integration/README.md).

---

## Quick Start

```bash
# Prerequisites: Node.js >= 22, Bun 1.4.0, python (for genesis scripts)

# 1. Clone and install
git clone https://github.com/Negentropy-Laby/OpenSlack.git
cd OpenSlack
node scripts/ci/install-dependencies.mjs --check
node scripts/ci/install-dependencies.mjs

# 2. One-step setup (validate + eval + doctor + all checks)
bun run openslack setup

# 3. Check GitHub setup without mutating external state
bun run openslack setup github

# 4. Check status
bun run openslack status

# 5. Ask the Operator anything
bun run openslack ask "检查系统状态"
```

### Supported dependency installation

Development and CI use the two installation commands above. The `--check`
mode uses only Node built-ins to check lockfile structure and source-related
environment settings. It needs no Bun, `node_modules`, network or temporary
files. The default mode additionally validates the effective configuration,
then performs a frozen install with Bun **1.4.0**.

The supported installer allows only the official npm registry,
`https://registry.npmjs.org`, for both explicit tarball URLs and empty/default
npm sources. It rejects mirror overrides, including scope registries, and has
no mirror fallback. Official npm access is therefore a network prerequisite;
a machine that can reach only a mirror cannot use this supported path.

The installation child uses isolated configuration rather than the user's
global registry/auth settings or project `.env` files. A root `.npmrc` is
rejected without reading its contents. Parent-process publishing credentials
are unchanged and are not passed to dependency installation. Standard proxy
environment variables remain available. For a custom CA, pass
`--cafile /path/to/ca.pem`; relative CA paths resolve from the repository root.
Legacy CA configuration is rejected with a migration diagnostic rather than
silently removed. The only other optional argument is
`--cache-dir /path/to/cache`.

These guarantees cover this entrypoint, not arbitrary bare `bun install`
commands, a compromised host/PATH, or the physical network/CDN endpoint.
An existing cache hit is not proof of a package's historical download origin.
The installer does not change user-global configuration or the parent
environment.

See [Advanced Setup](#advanced-setup) for development mode, production builds, and manual steps.

## What Should I Run?

| Goal                                    | Command                                                                                                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First local health check                | `bun run openslack setup`                                                                                                                                             |
| Initialize an ordinary Git repository   | `bun run openslack init --root <repo> --repo <owner/name>`                                                                                                            |
| Preview a guided sidecar attach         | `bun run openslack setup attach --repo <owner/name>`                                                                                                                  |
| Check status without guessing modules   | `bun run openslack status`                                                                                                                                            |
| Inspect durable notification readiness  | [`Notification Delivery product`](design/cdd/workstreams/notification-delivery/README.md), [`operations guide`](docs/user/guides/notification-delivery-operations.md) |
| Ask in natural language                 | `bun run openslack ask "检查系统状态"`                                                                                                                                |
| Create a task preview                   | `bun run openslack task create --title "Fix docs" --path "docs/**" --preview`                                                                                         |
| Diagnose a PR                           | `bun run openslack pr doctor <PR_NUMBER>`                                                                                                                             |
| See team activity                       | `bun run openslack collaboration dashboard`                                                                                                                           |
| Read evidence-backed business outcomes  | `bun run openslack collaboration business-outcomes --format markdown`                                                                                                 |
| Connect MCP client over local MCP       | [`MCP client integration guide`](docs/architecture/integrations/mcp-clients.md), [`client config templates`](templates/mcp-clients/examples/mcp-config.unix.json)     |
| Start a conversation thread             | `bun run openslack conversation start --title "Review PR #42"`                                                                                                        |
| Launch the conversation-first workbench | `bun run openslack tui`                                                                                                                                               |
| Maintain organization profile           | `bun run openslack collaboration workflow profile-sync status`                                                                                                        |
| Export a Negentropy SHADOW preview      | `bun run openslack collaboration integration negentropy export-slot --format json`                                                                                    |
| Find the full CLI reference             | [`docs/user/cli-reference.md`](docs/user/cli-reference.md)                                                                                                            |

Mutation-oriented commands default to preview or require explicit confirmation flags where possible. Chat confirmations are never GitHub approvals, and PR merges still require PRMS and GitHub governance gates.

OpenSlack-authored and delegated agent work must be submitted as PRs opened by the configured bot/agent GitHub identity. Human GitHub identities are reserved for review and approval; a bot-authored commit inside a human-opened PR is still a human-authored PR for governance. See [`AGENTS.md`](AGENTS.md#bot-authored-pr-requirement) and [`docs/security/human-approval.md`](docs/security/human-approval.md#pr-author-identity).

## Architecture

```
OpenSlack/
├── openslack.yaml           # Self-Project Mode workspace
├── memory_bank/             # Project-wide portfolio, assignments, and evidence indexes
├── design/cdd/              # Product, module, and workstream requirements
├── production/              # Milestones and generated project roadmap
├── .openslack/              # Runtime/module workspace state, not project portfolio state
├── packages/                # Active packages; see docs/status/current.md
│   ├── kernel/              # Zone classifier, merge decision, policy engine
│   ├── plugin-api/          # Public declarative plugin contract, schema, and host policy ports
│   ├── plugin-host/         # Red integrity loader, lock, policy gates, and instance registries
│   ├── plugin-testkit/      # Deterministic G1-G17 manifest/lock authoring diagnostics
│   ├── sdk/                 # Public authoring helpers for manifests and reviewed bundled code
│   ├── workspace/           # Validation, indexing, schemas
│   ├── credentials/         # Typed env/native OS keychain references and fail-closed backends
│   ├── core/                # ClaimBroker with file-locked persistence
│   ├── runtime/             # Self-evolution ops, golden evals, agent tick, worktree, PR proposal
│   ├── github/              # App auth, durable repository watch, Issues, PR/check observations
│   ├── delivery/            # Bot-authenticated branch/PR publication and SHA synchronization
│   ├── pr/                  # PR Review & Merge Steward (fetch, classify, readiness, report)
│   ├── operator/            # Structured planner and intent router
│   ├── mcp-adapter/       # Frozen MCP client business-tool and result contracts
│   ├── chat-gateway/        # Webhook / Slack projection frontend
│   ├── agent-runtime/       # Governed tool plane, OpenAI-compatible/Aby providers, runs and evidence
│   ├── host-runtime/        # Private default-off Cordis runtime for trusted in-process host modules
│   ├── collaboration/       # Activity, digest, dashboard, handoff, decision, room views
│   ├── organization-graph/  # Bounded rebuildable graph contracts, store, query, explain, projectors
│   ├── scenario-runtime/    # Locked declarative scenario packs, capabilities, preview, instance store
│   ├── integration-negentropy/ # Private SHADOW preview and verification bridge
│   ├── tui/                  # Ink TUI views, layout primitives, terminal workbench
│   └── workflows/           # Workflow engine: load, validate, execute, checkpoint, resume
├── services/
│   └── notification-delivery/ # Independent Notification Delivery Service source
├── apps/
│   ├── cli/                 # User command surface and module command groups
│   └── mcp/                 # Local MCP stdio frontend; read-only stock, governed opt-in profiles
├── scenarios/               # Exact-byte locked declarative Scenario Packs
├── templates/new-agent/     # manual onboarding document templates
├── scripts/                 # genesis-validate.sh, genesis-rollback.sh, setup-gh.sh
└── docs/                    # User, contributor, architecture, security, operations, and evidence docs
```

The [`Notification Delivery Service`](services/notification-delivery/README.md) is stored in this
repository as source for an independent process and Go module. See the
[integration contract and governance status](docs/architecture/integrations/notification-delivery.md).
It is not a sixth OpenSlack module, is not registered in `.openslack/modules.yaml`, has not been
admitted or activated by the OpenSlack runtime, and is not a released artifact.

The public embedding surface consists of `@openslack/plugin-api`,
`@openslack/plugin-host`, `@openslack/sdk`, and `@openslack/plugin-testkit`.
`@openslack/plugin-host` provides the Red,
instance-scoped integrity and activation boundary for declarative workspace/installed manifests
and explicitly imported reviewed bundles. It never executes auto-discovered code and is not a
general executable-plugin loader, dynamic CLI registry, or sandbox. See
[`docs/contributor/plugins/host.md`](docs/contributor/plugins/host.md) and
[`docs/contributor/plugins/embedding.md`](docs/contributor/plugins/embedding.md).

`openslack self plugin check <path>` now provides deterministic plain or JSON
registration preflight reports. It validates declarative manifests, compatibility,
authority ceilings, and optional lock integrity, but never grants activation;
the Red Host independently repeats all authorization checks. See
[`docs/contributor/plugins/testkit.md`](docs/contributor/plugins/testkit.md).

The nested `openslack self plugin run <plugin-id> <action-id>` command is an internal,
injection-driven proof route. It loads locked workspace manifests only for that route, requires
composition-owned activation evidence and policy, keeps `SHADOW` actions non-executable, and
rebuilds `ENFORCE` plans through the existing canonical Operator registry. The stock CLI supplies
no implicit activation authority, so an unconfigured route fails closed.

### Negentropy-Lab Slot Preview Integration

OpenSlack can contribute to the Negentropy-Lab slot platform as an external `scenario-pack.extension` contribution. The integration surface is one-way, evidence-only, and projection-only:

- Workflow run summaries and progress evidence (`openslack collaboration workflow runs show ...`)
- PRMS readiness reports and diagnostics (`openslack pr status`, `openslack pr doctor`)
- Profile-sync projection payloads (`openslack collaboration workflow profile-sync status`)
- Collaboration event/activity summaries (projection-only, from `.openslack.local/collaboration/events.jsonl`)

OpenSlack **never owns `AuthorityState`**, never receives a writer handle, and never calls `proposeMutation` or `authorityWriterHandle`. The contribution is fixed to `gate.mode: SHADOW` and remains external and projection-only. Commands: `openslack collaboration integration negentropy export-slot --format json`, `doctor`, and `status`.

## Modules

### Module 01: OSEK (Self-Evolution Kernel)

The self-protection core. OpenSlack validates, classifies, reviews, and rolls back changes to itself.

- **Classify:** `openslack self classify-pr --paths "..."` → Green/Yellow/Red/Black zone
- **Validate:** 7 golden evals (concurrent claim, black zone rejection, rollback recovery)
- **Review:** Fitness scoring (6 weighted dimensions) + independent agent review
- **Rollback:** Genesis validate/rollback scripts (zero runtime dependency)

See: [`docs/archive/product/phase-1.md`](docs/archive/product/phase-1.md)

### Module 02: GITL (GitHub Issues Task Loop)

The autonomous execution core. Agents discover, claim, and complete tasks through GitHub Issues — no Project v2, no OAuth, no browser.

- **Create:** `task create --title "..."` previews or creates schema-valid task Issues
- **Observe:** `github watch start` durably routes configured Issue, push, PR,
  review, and check observations with repository-scoped live refresh
- **Discover:** `agent tick --source github-issues` queries GitHub for ready issues
- **Claim:** Atomic refs prevent duplicate claims; the lease is granted only after an exact Issue
  snapshot re-read and structured owner evidence are both verified
- **Execute:** Worktree isolation → git commit → governed delivery → synchronized draft PR
- **Complete:** PR merged → claim ref deleted → issue → done

See: [`docs/contributor/github-issues-loop.md`](docs/contributor/github-issues-loop.md)

### Module 03: Operator Interface

The human-facing entry point. Natural language queries route through a structured planner to the appropriate CLI commands.

- **Ask:** `openslack ask "..."` — natural language → parse intent → optional LLM fallback → typed registered actions → preview, plan, or execute through risk gates
- **TUI Ask:** `openslack tui` — opens on `Ask OpenSlack:`. Natural language produces Operator recommendations and safe action cards; `@agent-id prompt` dispatches through the conversation subagent path
- **Chat:** `openslack chat start --adapter webhook|slack` — chat gateway for Slack/HTTP projections
- **Setup:** `openslack setup` — one-step workspace validation + health check
- **Attach:** `openslack setup attach --repo owner/name` — preview-first transactional attachment for read-only monitoring or full-agent sidecar mode
- **Setup GitHub:** `openslack setup github` — read-only setup report plus GitHub App permission, event, and repository-scope diagnostics; `--apply` required for repairs
- **Plan Memory:** `openslack ask plan ...` — inspect, resume, approve, or cancel 24h pending plans
- **Planner:** Structured pipeline (`parseIntent/resolveIntent → planActions → executePlan`) with typed tool registry, allowlisted actions, risk gates, and confirmation for high-risk actions

See: [`AGENTS.md`](AGENTS.md) for command reference

### Module 04: PR Review & Merge Steward (PRMS)

The agent-assisted PR gatekeeper. Reviews PRs, classifies risk, checks merge readiness, and executes merge only after human approval.

- **Review:** `openslack pr review 10` → fetches diff, classifies zone, generates report
- **Status:** `openslack pr status 10` → merge readiness + checks + human approvals
- **Recommend:** `openslack pr recommend 10` → next action (approve? merge? wait?)
- **Doctor:** `openslack pr doctor 10` → 11-gate governance diagnosis (deadlock, checks, approvals)
- **Queue:** `openslack pr queue` → open PRs sorted by readiness and blocker owner
- **Repository projection:** `openslack pr queue --repo org/one --repo org/two` → bounded, cached multi-repository PR/check visibility without making approval or merge claims
- **Merge:** `openslack pr merge 10` → execute merge only after all gates pass
- **Policy:** No auto-approval. No self-review. Red Zone requires an explicit human decision recorded through the required human GitHub identity. Black Zone blocked.

See: [`design/cdd/modules/pr-review-merge.md`](design/cdd/modules/pr-review-merge.md)

### Module 05: Collaboration Layer

The projection and coordination layer. It makes tasks, PRs, handoffs, decisions, rooms, workflows, and chat-originated actions observable without replacing GitHub, Git, or `.openslack` as the source of truth.

- **Dashboard:** `openslack collaboration dashboard` → tasks, PRs, blockers, handoffs, decisions, and next owner
- **Activity:** `openslack collaboration activity --since 24` → event feed from the last 24 hours
- **Handoff:** `openslack collaboration handoff create ...` → transfer context between humans and agents
- **Decision:** `openslack collaboration decision record ...` → record auditable decisions
- **Room:** `openslack collaboration room show pr:42` → reconstruct object-centered collaboration context
- **Workflow Engine:** `openslack collaboration workflow preview <file>` → validate typed workflow templates before execution
- **Workflow Execution:** `openslack collaboration workflow run <name>` → execute workflows with preview, dry-run, and execute modes, checkpointing, resume, trust levels, and inspect (HTML/JSON/Markdown)
- **Dynamic Workflows:** `openslack ask --effort ultracode "..."`, `openslack collaboration workflow start --prompt "..."`, and `openslack collaboration workflow runs show <runId> --detail progress` -> recommend, draft, watch/control, budget, save/share, and publish workflow harnesses for broad, long-running, or verification-heavy tasks without bypassing OpenSlack permissions
- **Profile Sync Robot:** `openslack collaboration workflow profile-sync check` → keep an organization's public profile in sync with an upstream whitepapers repository (check, preview, run, status)
- **Agent Conversations:** `openslack conversation start --title "..."` → structured multi-turn interaction threads between humans and agents with JSONL persistence, 7 typed message kinds, secret scanning, and memory policy control (`start`, `list`, `show`, `send`, `summarize`, `archive`)
- **Conversation-first TUI:** `openslack tui` → Ask OpenSlack from the first screen, get safe action cards for PRMS, workflow drafts, approvals, profile sync, and subagent dispatch, and record asks/actions into the current conversation thread

See: [`design/cdd/modules/collaboration.md`](design/cdd/modules/collaboration.md), [`design/cdd/workstreams/agent-runtime-and-aby/agent-conversations.md`](design/cdd/workstreams/agent-runtime-and-aby/agent-conversations.md), [`design/cdd/workstreams/workflow-runtime/README.md`](design/cdd/workstreams/workflow-runtime/README.md), [`design/cdd/workstreams/workflow-runtime/dynamic-workflow-ux-closure.md`](design/cdd/workstreams/workflow-runtime/dynamic-workflow-ux-closure.md)

### Cross-Cutting Integration: Negentropy-Lab Slot Preview

Target slot: `scenario-pack.extension` on Negentropy-Lab.

**What OpenSlack contributes**

- Workflow run evidence, phase summaries, and correlation IDs
- PRMS `doctor`/`status` reports and merge-readiness payloads
- Profile-sync projection payloads (whitepapers → `.github/profile/README.md`)
- Collaboration activity/digest/room/handoff/decision summaries
- Agent conversation metadata and redacted summaries

**What OpenSlack must not own**

- Negentropy-Lab `AuthorityState` or policy truth
- Writer handles or direct mutation routes (`authorityWriterHandle`, `proposeMutation`)
- Negentropy-Lab transport/runtime internals

OpenSlack remains a standalone GitHub-agent workbench. Its preview contribution is external,
`gate.mode: SHADOW`, opt-in, projection-only, and `NOT_REGISTERABLE` until an external signer and
Negentropy administrator act. `doctor` reports `VERIFIED_BY_NEGENTROPY` only after the saved
completed receipt agrees with the live HTTPS contribution and diagnostics. See
[`design/cdd/workstreams/negentropy-integration/README.md`](design/cdd/workstreams/negentropy-integration/README.md),
[`docs/architecture/integrations/negentropy-slot-adapter.md`](docs/architecture/integrations/negentropy-slot-adapter.md), and
[`docs/security/negentropy-slot-boundary.md`](docs/security/negentropy-slot-boundary.md).

## Advanced Setup

### Development mode (tsx, no build)

```bash
alias openslack="node --import tsx $(pwd)/apps/cli/src/index.ts"
```

### Production build

```bash
bun run build
export PATH="$(pwd)/apps/cli/dist:$PATH"
openslack setup
```

### Manual verification steps

If you prefer to run checks individually instead of `openslack setup`:

```bash
bun run format:check
bun run typecheck              # Build all packages + type-check
openslack workspace validate
openslack self eval --suite golden    # 7/7 must pass
openslack doctor                        # Multi-module health check
bash scripts/genesis-validate.sh      # use Git Bash on Windows
```

## CLI Reference

See [`docs/user/cli-reference.md`](docs/user/cli-reference.md) for the complete command reference.

## Authentication

Three-tier model (see [`docs/operations/github-automation.md`](docs/operations/github-automation.md)):

1. **GitHub App installation token** — primary runtime credential (JWT, auto-refresh, zero manual)
2. **PAT / GITHUB_TOKEN** — local dev fallback
3. **OAuth / gh CLI** — human login only

```bash
# GitHub App auth (preferred; the source checkout uses its default
# gitignored .openslack.local/github-app.pem location)
./scripts/bot-gh.sh pr comment 117 --body "..."

# PAT fallback
export GITHUB_TOKEN=ghp_xxxxxxxx
```

The bot wrappers read the checked-in, non-secret App identity from
`.openslack/integrations/github-app-public.json`, resolve the target repository
from a grammar-aware `gh --repo`/`GH_REPO`, a complete owner/repository
environment pair, or a verified Git origin/workspace binding. Public repository
metadata is a fallback only inside the source checkout. Normal authentication
verifies the exact repository installation; paginated installation listing is
diagnostic-only. A configured installation ID is only a hint. The wrappers
never source `.env` files and never persist a discovered replacement.

On Windows, keep the PEM under the gitignored `.openslack.local/` directory and
run commands through the bot-auth wrapper:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/openslack-bot.ps1 setup github
```

The governed App manifest requests `checks:read` and subscribes to Issue, push,
pull-request, pull-request-review, check-run, and check-suite events. Existing
installations may require an organization administrator to accept the updated
permissions. `openslack setup github` and `openslack github doctor` report the
expected and actual contract, missing items, repository access, and the
installation management URL; they never change installation settings.

## Task Lifecycle

```
CREATE → READY → CLAIMED → RUNNING → REVIEW → DONE
                ↑          ↓         ↓
                └── EXPIRED     BLOCKED
```

- **READY:** Issue has `openslack:ready` label. Agent can attempt claim.
- **CLAIMED:** The claim ref exists and its structured owner/snapshot evidence is verified. Labels
  are a repairable projection.
- **RUNNING:** Agent created worktree. Heartbeat extends lease.
- **REVIEW:** Draft PR submitted. Issue label updated.
- **DONE:** PR merged. Claim ref deleted. Issue closed.
- **EXPIRED:** No heartbeat within TTL. Claim ref deleted. Task returns to ready.

## Issues-First Task Format

Tasks are GitHub Issues with structured YAML in an `openslack-task` code fence:

````markdown
```openslack-task
schema: openslack.github_issue_task.v1
task_id: TASK-2026-000123
title: Fix failing workspace validation
status: ready
agent_type: codex
risk_level: medium
required_capabilities:
  - typescript
  - workspace
allowed_paths:
  - packages/workspace/**
  - docs/**
forbidden_paths:
  - .github/**
output_contract:
  - draft_pr
  - workspace_run_record
```
````

## Documentation

| User Need                                                      | Start Here                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Negentropy-Lab integration, slot surface, and boundary         | [`design/cdd/workstreams/negentropy-integration/README.md`](design/cdd/workstreams/negentropy-integration/README.md), [`docs/architecture/integrations/negentropy-slot-adapter.md`](docs/architecture/integrations/negentropy-slot-adapter.md), [`docs/security/negentropy-slot-boundary.md`](docs/security/negentropy-slot-boundary.md), [`docs/user/guides/embed-openslack-in-negentropy-lab.md`](docs/user/guides/embed-openslack-in-negentropy-lab.md) |
| Profile Sync Robot and projection                              | [`design/cdd/workstreams/profile-sync/README.md`](design/cdd/workstreams/profile-sync/README.md)                                                                                                                                                                                                                                                                                                                                                           |
| Documentation home                                             | [`docs/README.md`](docs/README.md)                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Project portfolio, release, assignments, and blockers          | [`memory_bank/t0_core/current_state.md`](memory_bank/t0_core/current_state.md), [`memory_bank/t0_core/release_state.md`](memory_bank/t0_core/release_state.md), [`production/project-roadmap.md`](production/project-roadmap.md)                                                                                                                                                                                                                           |
| Module maturity, commands, packages, and test counts           | [`docs/status/current.md`](docs/status/current.md)                                                                                                                                                                                                                                                                                                                                                                                                         |
| Complete CLI reference                                         | [`docs/user/cli-reference.md`](docs/user/cli-reference.md)                                                                                                                                                                                                                                                                                                                                                                                                 |
| Plugin manifest, Red host, and private embedding boundary      | [`docs/contributor/plugins/manifest.md`](docs/contributor/plugins/manifest.md), [`docs/contributor/plugins/authoring.md`](docs/contributor/plugins/authoring.md), [`docs/contributor/plugins/host.md`](docs/contributor/plugins/host.md), [`docs/contributor/plugins/embedding.md`](docs/contributor/plugins/embedding.md)                                                                                                                                 |
| Product documentation map                                      | [`design/cdd/module-index.md`](design/cdd/module-index.md)                                                                                                                                                                                                                                                                                                                                                                                                 |
| Product UX roadmap and remaining productization work           | [`design/ux/product-roadmap.md`](design/ux/product-roadmap.md)                                                                                                                                                                                                                                                                                                                                                                                             |
| Self-evolution architecture                                    | [`docs/archive/product/phase-1.md`](docs/archive/product/phase-1.md), [`docs/architecture/components/self-evolution-kernel.md`](docs/architecture/components/self-evolution-kernel.md)                                                                                                                                                                                                                                                                     |
| GitHub Issues task loop                                        | [`docs/contributor/github-issues-loop.md`](docs/contributor/github-issues-loop.md)                                                                                                                                                                                                                                                                                                                                                                         |
| GitHub watch daemon and durable repository-event notifications | [`docs/operations/github-watch-daemon.md`](docs/operations/github-watch-daemon.md)                                                                                                                                                                                                                                                                                                                                                                         |
| PR review and merge governance                                 | [`design/cdd/modules/pr-review-merge.md`](design/cdd/modules/pr-review-merge.md)                                                                                                                                                                                                                                                                                                                                                                           |
| Collaboration, handoff, decision, room, workflow views         | [`design/cdd/modules/collaboration.md`](design/cdd/modules/collaboration.md), [`docs/architecture/contracts/collaboration-events.md`](docs/architecture/contracts/collaboration-events.md)                                                                                                                                                                                                                                                                 |
| Agent Conversations and subagent runtime                       | [`design/cdd/workstreams/agent-runtime-and-aby/agent-conversations.md`](design/cdd/workstreams/agent-runtime-and-aby/agent-conversations.md), [`docs/architecture/components/subagent-runtime.md`](docs/architecture/components/subagent-runtime.md)                                                                                                                                                                                                       |
| Aby external runtime setup                                     | [`docs/user/guides/aby-integration.md`](docs/user/guides/aby-integration.md)                                                                                                                                                                                                                                                                                                                                                                               |
| Subagent security and permissions                              | [`docs/security/subagent-permissions.md`](docs/security/subagent-permissions.md)                                                                                                                                                                                                                                                                                                                                                                           |
| TUI workbench guide                                            | [`docs/user/guides/tui-workbench.md`](docs/user/guides/tui-workbench.md)                                                                                                                                                                                                                                                                                                                                                                                   |
| Dynamic workflow workbench guide                               | [`docs/user/guides/dynamic-workflow-workbench.md`](docs/user/guides/dynamic-workflow-workbench.md)                                                                                                                                                                                                                                                                                                                                                         |
| Workflow engine runtime, UX closure, and execution model       | [`design/cdd/workstreams/workflow-runtime/dynamic-workflow-ux-closure.md`](design/cdd/workstreams/workflow-runtime/dynamic-workflow-ux-closure.md), [`docs/architecture/components/workflow-runtime.md`](docs/architecture/components/workflow-runtime.md)                                                                                                                                                                                                 |
| Workflow security model and trust levels                       | [`docs/security/workflow-execution.md`](docs/security/workflow-execution.md)                                                                                                                                                                                                                                                                                                                                                                               |
| Agent identity and onboarding                                  | [`docs/reference/agent-registry-schema.md`](docs/reference/agent-registry-schema.md), [`docs/contributor/new-agent-onboarding.md`](docs/contributor/new-agent-onboarding.md)                                                                                                                                                                                                                                                                               |
| GitHub authentication and setup                                | [`docs/operations/github-automation.md`](docs/operations/github-automation.md)                                                                                                                                                                                                                                                                                                                                                                             |
| Guardrails and security boundaries                             | [`docs/security/self-evolution-guardrails.md`](docs/security/self-evolution-guardrails.md), [`docs/security/collaboration-audit.md`](docs/security/collaboration-audit.md)                                                                                                                                                                                                                                                                                 |
| Technical debt register                                        | [`docs/contributor/technical-debt.md`](docs/contributor/technical-debt.md)                                                                                                                                                                                                                                                                                                                                                                                 |

## Repository Rules

Every file must have a clear purpose. See [`AGENTS.md`](AGENTS.md) for:

- Constitutional constraints (never override)
- Risk zone classification (Green/Yellow/Red/Black)
- Package rule, artifact rule, CLI rule
- Commit message convention (module-prefixed)
- Pre-commit checklist (`typecheck`, `test`, `genesis-validate`, `lint`)

## Contributing

1. Read [`AGENTS.md`](AGENTS.md) — it contains the immutable rules.
2. Create a feature branch (`agent/{agent_id}/{task_id}/{run_id}`).
3. Work in an isolated worktree.
4. Submit output through a draft PR.
5. Self-validate before requesting review.
6. Red Zone changes require human approval.

## Status

Read [`memory_bank/t0_core/current_state.md`](memory_bank/t0_core/current_state.md)
for project-wide state. Run `openslack status` or read
[`docs/status/current.md`](docs/status/current.md) for module runtime telemetry.
