---
schema: openslack.document.v1
id: user-cli-reference
status: In Review
authority: canonical
audience:
  - users
owner: project-governance
updated: 2026-08-09
sources:
  - docs/reference/document-path-migration-v1.yaml
---

# OpenSlack User Guide

Complete CLI reference for the OpenSlack Agent Company OS.

## Start With User Goals

| If you want to...                                | Start with                                                                       | Notes                                                                                                |
| ------------------------------------------------ | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Verify a fresh checkout                          | `openslack setup`                                                                | Runs workspace, golden, GitHub, genesis, and agent-runtime readiness checks.                         |
| Initialize an ordinary Git repository            | `openslack init --root <repo> --repo <owner/name>`                               | Preview-first; add `--apply` only after reviewing the file plan.                                     |
| Attach OpenSlack to an ordinary repository       | `openslack setup attach --repo <owner/name>`                                     | Transactional preview; add `--apply`, and optionally select `--mode`.                                |
| Inspect the installed release                    | `openslack version --format json`                                                | Shows version, commit, channel, target, runtime, and supported state/workspace schemas.              |
| Get guided setup with prompts                    | `openslack setup interactive`                                                    | Walks fixable items step by step; supports `--format plain`                                          |
| Start/resume the durable onboarding ledger       | `openslack setup onboarding --start`                                             | Start once; rerun without `--start` to resume. Existing receipts are never overwritten.              |
| Run CI-style setup checks                        | `openslack setup --strict`                                                       | Treats warnings as failures. Use this for release or PR validation.                                  |
| Check GitHub readiness without changing anything | `openslack setup github`                                                         | Reports auth, App permissions/events, and repository scope. Use `--apply` only for explicit repairs. |
| Preview importing an owned GitHub App key        | `openslack github app import ...`                                                | Preview does not read the PEM; `--apply` requires a writable keychain backend.                       |
| Create an organization-owned GitHub App          | `openslack github app create --org <org>`                                        | Preview-first Manifest flow; `--apply` starts a loopback-only callback.                              |
| Ask OpenSlack what to do                         | `openslack ask "检查系统状态"`                                                   | Uses LLM-first routing when configured; otherwise uses the keyword router.                           |
| Preview a task before creating an Issue          | `openslack task create --title "..." --path "docs/**" --preview`                 | Preview is the safe first step. Add `--create-issue` only when ready.                                |
| Let an agent pick up ready work                  | `openslack agent tick --agent-id <id> --source github-issues`                    | Requires a registered and bootstrapped agent identity.                                               |
| Claim one exact ready GitHub Issue               | `openslack agent tick --agent-id <id> --source github-issues --issue-number <n>` | Fails closed without selecting another Issue if the target is ineligible.                            |
| Diagnose an Aby external runtime                 | `openslack agent-runtime doctor --provider aby`                                  | Checks local bridge configuration without launching a task.                                          |
| Configure an Aby external runtime                | `openslack agent-runtime setup aby --root <path> --write`                        | Writes local gitignored bridge config after validation.                                              |
| Configure the built-in model runtime             | `openslack agent-runtime setup openai-compatible ...`                            | Preview-first; writes only endpoint, model, limits, and a credential reference.                      |
| Diagnose why a PR cannot merge                   | `openslack pr doctor <n>`                                                        | Shows blocker owner, evidence, and next action.                                                      |
| See team state across events and PRs             | `openslack collaboration dashboard`                                              | Projection-only; does not create dashboard-specific state.                                           |
| Read evidence-backed business outcomes           | `openslack collaboration business-outcomes --format markdown`                    | Every metric retains observed, configured-estimate, or unknown basis and evidence.                   |
| Build bounded local graph evidence               | `openslack graph snapshot build --scenario <registered-id> --from <json>`        | Sealed Software Delivery or Contract-to-Delivery import with CAS; replacements require exact cursor. |
| Connect Qoder Work                               | `openslack mcp serve --stdio`                                                    | Defaults to exactly 12 read-only v2 business/graph tools over local stdio.                           |
| Record a handoff or decision                     | `openslack collaboration handoff ...` / `openslack collaboration decision ...`   | Creates auditable collaboration objects.                                                             |
| Keep the org profile in sync                     | `openslack collaboration workflow profile-sync check`                            | Profile Sync Robot checks and previews are read-only; `run` requires confirmation.                   |
| Start a conversation with an agent               | `openslack conversation start --title "..."`                                     | Creates a typed thread with JSONL persistence and secret scanning.                                   |

## Common Workflows

### 0. Resume-safe standalone onboarding

Start the local ledger once, then begin the recommended step before performing
its preview/apply commands:

```bash
openslack setup onboarding --start
openslack setup onboarding begin
```

If the process or terminal stops after intent is recorded, the step becomes
`needs_reconcile`. Verify the external state before continuing. Record a safe,
redacted receipt when the operation succeeded:

```bash
openslack setup onboarding reconcile-complete workspace \
  --summary "Workspace initialized" \
  --evidence-ref workspace://openslack.yaml
```

Only when verification proves that the interrupted mutation did not occur may
the step return to pending:

```bash
openslack setup onboarding reconcile-retry github_app
```

The ledger guides workspace initialization, provider configuration, GitHub App
creation/import, installation permissions, author/reviewer identity separation,
runtime smoke, and the temporary delivery ref probe. It stores intent and safe
references under gitignored local state; it does not store credentials.

### 1. Start using OpenSlack on a new checkout

```bash
bun run openslack setup interactive    # Guided onboarding with step-by-step prompts
bun run openslack status               # See module status and recommended next steps
bun run openslack tui                  # Open the conversation-first workbench
```

### 2. Create a task for work

```bash
bun run openslack task create --title "Fix login redirect" --path "packages/kernel/**" --preview
# Review the preview, then:
bun run openslack task create --title "Fix login redirect" --path "packages/kernel/**" --create-issue
```

### 3. Check if a PR can merge

```bash
bun run openslack pr doctor 42         # Full 11-gate governance diagnosis
bun run openslack pr recommend 42      # What to do next
# If ready:
bun run openslack pr merge 42
```

`pr merge` is unbound by default while still re-fetching live PRMS evidence.
Use `--match-head-commit <sha>` only when the user explicitly requests head
binding for that current merge; otherwise omit it.

If GitHub reports that base branch policy blocks the merge, check unresolved
review conversations first, then confirm that the latest human approval was not
dismissed by a newer commit.

### 4. See team activity and blockers

```bash
bun run openslack collaboration dashboard          # Overview with blockers
bun run openslack collaboration room show pr:42     # Focus on one PR
bun run openslack collaboration activity --since 8  # Recent events
```

### 5. Hand off work to another agent or human

```bash
bun run openslack collaboration handoff create \
  --from claude --to codex \
  --context "Refactoring auth middleware, 3 files remain" \
  --steps "Complete auth refactor,Run tests,Open PR" \
  --pr 42
```

### 6. Start a workflow

```bash
bun run openslack collaboration workflow start --prompt "verify this migration end to end"
bun run openslack collaboration workflow catalog
bun run openslack collaboration workflow runs
```

Use `workflow start --prompt` as the default path for new workflow work. Use `catalog` to choose known orchestration patterns and `runs` to inspect running, paused, or completed workflow evidence.

Advanced file workflow path:

```bash
bun run openslack collaboration workflow preview <file> --input issue_number=7
bun run openslack collaboration workflow dry-run <file> --input issue_number=7
bun run openslack collaboration workflow run <file> --input issue_number=7
```

Use an existing workflow YAML or JS module path for `<file>`. Use `dry-run` to simulate side effects safely; use `run` to execute with real side effects.

### 7. Maintain organization profile

The Profile Sync Robot describes synchronization of an organization's GitHub profile README with upstream content. The shipped embedded module currently supports read-only `check`, `preview`, and `status`; real execution is not delivered through that module.

```bash
openslack collaboration workflow profile-sync check        # Verify source and target are accessible
openslack collaboration workflow profile-sync preview       # Preview what a sync would change (no side effects)
openslack collaboration workflow profile-sync run           # Currently refuses: embedded source is not executable
openslack collaboration workflow profile-sync status        # Show last sync date and pending PR
```

Start with `check`, then inspect `preview` and `status`. The embedded `run` refuses with `SOURCE_KIND_UNSUPPORTED` before confirmation or submission; `--yes` does not bypass it. Execution requires a separately reviewed file workflow and normal authenticated Runner admission.

## Quick Reference by Role

### New Team Member

First actions: understand the workspace and check status.

```bash
bun run openslack setup interactive     # Guided onboarding
bun run openslack status                # What's happening
bun run openslack collaboration digest  # Recent summary
```

### Task Creator

Create, track, and manage issues.

```bash
bun run openslack task create --title "..." --preview   # Preview before creating
bun run openslack task create --title "..." --create-issue  # Create on GitHub
bun run openslack github metrics                         # Check task loop health
```

### PR Reviewer

Diagnose and approve PRs.

```bash
bun run openslack pr doctor <n>          # Full governance diagnosis
bun run openslack pr recommend <n>       # Next action
bun run openslack pr review <n> --comment  # Post review as PR comment
bun run openslack pr queue               # All open PRs by readiness
bun run openslack pr queue --repo org/one --repo org/two  # Projection-only multi-repo queue
bun run openslack pr queue --all --api-budget 100         # All GitHub Watch repos
```

### Agent Operator

Manage agent lifecycle and task claiming.

```bash
bun run openslack agent hire --agent-id <id>    # Generate onboarding package
bun run openslack agent bootstrap --agent-id <id>  # Verify readiness
bun run openslack agent tick --agent-id <id> --source github-issues  # Claim work
bun run openslack agent tick --agent-id <id> --source github-issues --issue-number <n>  # Claim one exact Issue
bun run openslack agent-runtime doctor --provider aby  # Diagnose Aby bridge config
bun run openslack agent-runtime doctor --provider openai-compatible  # Diagnose built-in provider
```

### Repository Admin

Governance, branch protection, and workspace health.

```bash
bun run openslack governance audit              # Check direct-push compliance
bun run openslack governance audit --count 50   # Wider audit scope
bun run openslack setup github --repair-labels --apply  # Fix missing labels
bun run openslack status generate && bun run openslack status verify  # Sync docs
```

## Understanding Output Formats

Several commands support a `--format` option:

| Format               | When to use                                                        | Example                                 |
| -------------------- | ------------------------------------------------------------------ | --------------------------------------- |
| `standard` (default) | Human-readable terminal output                                     | `openslack pr doctor 42`                |
| `plain`              | Plain language with status/owner/next-action; good for logs and CI | `openslack pr doctor 42 --format plain` |
| `tui`                | Interactive terminal UI with keyboard navigation; requires TTY     | `openslack tui`                         |
| `json`               | Structured data for scripting or piping                            | (Coming in future release)              |

Commands with `--format plain`:

- `openslack agent-runtime doctor --provider aby --format plain`
- `openslack pr doctor <n> --format plain`
- `openslack doctor --format plain`
- `openslack setup interactive --format plain`
- `openslack collaboration dashboard --format plain`
- `openslack collaboration activity --format plain`
- `openslack collaboration digest --format plain`
- `openslack collaboration room show <id> --format plain`
- `openslack governance audit --format plain`

Commands with `--format tui`:

- `openslack agent-runtime doctor --provider aby --format tui` — Interactive runtime diagnostics view
- `openslack tui` — Conversation-first workbench for Ask OpenSlack, workflows, PRs, approvals, profile sync, and subagent mentions
- `openslack collaboration dashboard --format tui` — Interactive team dashboard with blockers, handoffs, decisions
- `openslack collaboration room show <id> --format tui` — Focused room view for a PR or issue
- `openslack pr doctor <n> --format tui` — Interactive PR governance diagnosis with gates, checks, reviews
- `openslack setup interactive --format tui` — Read-only setup report TUI with readiness classification

`openslack tui` opens with `Ask OpenSlack:` focused. Normal natural language asks are routed through the Operator planner and produce safe recommendations/action cards instead of executing side effects. `@agent-id prompt` dispatches through the existing conversation subagent path. Ask results and card actions are written to the current workbench conversation thread.

TUI views use q or Esc to exit. They require a terminal with at least 40 columns and 12 rows, and are disabled in CI, when `NO_COLOR` is set, or when `OPENSLACK_TUI=0`.

## Safety Defaults

- Setup and repair commands are read-only or preview-first unless `--apply` is supplied.
- Task creation previews by default; GitHub Issue creation requires `--create-issue`.
- PRs for OpenSlack-authored or delegated agent work must be opened under the configured bot/agent GitHub author identity so humans remain independent reviewers.
- PR author means the GitHub account that opened the PR, not only the commit author. A bot-authored commit inside a human-created PR is still a human-created PR.
- Human approval can be based on OpenSlack's PRMS/agent summary; the human does not need to manually browse the PR page.
- Chat confirmation alone is not GitHub approval; CODEOWNER gates still require a GitHub review from the human identity.
- Agents cannot decide PR approval, approve under bot/app/agent identity, bypass CODEOWNERS, or merge without PRMS and GitHub gates.
- Agent-scoped mutating commands require `--agent-id` and an authorized runtime identity.

### PR Author Identity Quick Rule

Use the configured bot/agent GitHub identity to open the PR whenever the implementation was produced by Codex, Claude, another OpenSlack agent, or delegated automation. Use a human account only for work that was genuinely human-produced and will be reviewed or approved by another independent human.

Before creating an agent-delivered PR:

1. Check that the active PR-creation credential is the bot/agent identity, not the human `gh` login.
2. Create the PR with the bot/agent credential path documented in `docs/operations/github-automation.md`.
3. Put the acting agent or automation path, risk zone, validation run, rollback plan, and human-approval requirement in the PR body.
4. If the PR was accidentally opened by the human who must review or approve it, close and recreate it as bot/agent-authored, or have a different independent human approve it.

After updating an existing PR branch, do not request re-review until the PR head
has synchronized:

```powershell
$branchSha = (git ls-remote origin "refs/heads/<branch>").Split()[0]
$prSha = gh pr view <pr> --json headRefOid --jq ".headRefOid"
if ($branchSha -ne $prSha) { throw "PR head is stale" }
gh pr checks <pr>
```

The branch SHA, PR `headRefOid`, and check runs must refer to the same commit.
If they differ, wait and retry; if they still differ, push a new bot-authored
repair/no-op commit to the actual PR branch or recreate the PR. Do not enter
approval on stale PR checks.

## Setup

| Command                                                                            | Purpose                                                                                                                                |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `openslack setup`                                                                  | Full workspace validation plus explicit agent-runtime readiness (alt: `openslack setup run`)                                           |
| `openslack setup --strict`                                                         | Run setup and fail on warnings as well as critical failures                                                                            |
| `openslack setup run --strict`                                                     | Run the full checklist with CI-style strict warning handling                                                                           |
| `openslack setup smoke`                                                            | Run read-only smoke checks with GitHub setup warnings non-blocking                                                                     |
| `openslack setup smoke --strict`                                                   | Run smoke checks and fail on warnings                                                                                                  |
| `openslack setup github`                                                           | Read-only setup report for GitHub auth, App permissions/events/repository scope, labels, CODEOWNERS, rulesets, and local prerequisites |
| `openslack setup github --repair-labels`                                           | Preview required OpenSlack label repair                                                                                                |
| `openslack setup github --repair-labels --apply`                                   | Apply required OpenSlack label repair                                                                                                  |
| `openslack setup interactive --format tui`                                         | Read-only setup report TUI with readiness classification                                                                               |
| `openslack setup attach --repo owner/name`                                         | Preview a transactional read-only-monitor attach without writing                                                                       |
| `openslack setup attach --repo owner/name --mode full-agent --apply`               | Commit the full-agent workspace attachment atomically                                                                                  |
| `openslack setup attach --repo owner/name --mode full-agent --apply --start-watch` | Commit, validate, then start the typed watcher in the foreground                                                                       |

`setup attach` supports only `read-only-monitor` and `full-agent`. The read-only
mode configures Issue/PR/review/check observation and a console route without
creating an executable agent, provider, workflow, or automatic claim. Full-agent
mode adds the agent registry, provider template, and first workflow, while generated
agents always retain `can_approve=false` and `can_merge=false`. Apply is protected by
a workspace lock, before-hash checks, an atomic journal, exact rollback, and
post-validation; repeated application is idempotent. `--start-watch` requires
`--apply` and runs only after the transaction has committed and validated.

## Workspace

Initialize a normal workspace without copying the OpenSlack source tree into the
target repository:

```bash
openslack init --root ../my-product --repo acme/my-product
# Review the create/append/conflict plan, then:
openslack init --root ../my-product --repo acme/my-product --apply
```

The command creates only missing files, appends `.openslack.local/` to the
existing `.gitignore`, rejects conflicting content and symlink/path escapes, and
revalidates the preview immediately before applying. Generated provider config
contains only a credential reference, never a secret. Re-running the same command
is idempotent.

`WorkspaceContext` keeps installed product assets, checked-in project state, and
gitignored local state as separate roots. The current embedded asset set covers
the minimal agent, provider, and workflow templates. Normal `setup`, setup smoke,
interactive validation, setup reports, and multi-module `doctor` now execute
package APIs against `workspaceRoot`; they do not spawn
`apps/cli/src/index.ts` or require the OpenSlack source tree. Golden, Genesis,
and product module-registry checks run only when `sourceCheckout` is true.

### Import an organization-owned GitHub App

To create a new organization-owned App from the governed manifest, preview the
owner, callback, permissions, and credential destinations first:

```bash
openslack github app create --org acme
openslack github app create --org acme --apply
```

The preview derives the App homepage from the workspace's canonical GitHub
remote, falling back to the target organization page when no repository can be
resolved. Use `--homepage-url <https-url>` to override it. Until an explicit
`--webhook-url` is supplied, the inactive webhook uses the same target URL only
to satisfy GitHub's manifest contract; OpenSlack does not enable delivery.

The apply command starts an HTTP server bound only to `127.0.0.1`, then directs
the browser through GitHub's App Manifest form. The callback uses a 256-bit,
short-lived, single-use state. GitHub's conversion response is bounded and its
private key, webhook secret, and client secret are committed transactionally to
distinct, workspace-derived `keychain:` references using create-only writes.
Preflight refuses an unavailable backend, an existing config, or an occupied
reference before GitHub creates the App. No OAuth/PAT token or plaintext secret
file is accepted. After creation, install the App on the selected repository
and bind the installation ID before running doctor:

```bash
openslack github app bind-installation --installation-id <id>
openslack github app bind-installation --installation-id <id> --apply
openslack github doctor
```

The binding command changes only non-secret local metadata, is preview-first,
is idempotent for the same ID, and refuses to replace a different installation.

The default App contract includes `checks:read` and the `issues`,
`pull_request`, `pull_request_review`, `push`, `check_run`, and `check_suite`
subscriptions. Existing installations do not automatically gain newly
requested permissions. `openslack setup github` and `openslack github doctor`
use an App JWT to read the installation's accepted permissions, subscriptions,
repository selection, and management URL, then use an installation token only
to prove that the configured repository is accessible.

Both commands print expected, actual, and missing values with stable readiness
codes:

```text
APP_REAUTHORIZATION_REQUIRED
APP_EVENT_SUBSCRIPTION_MISSING
APP_REPOSITORY_SCOPE_MISSING
APP_INSTALLATION_READY
```

When administrator action is required, OpenSlack prints the installation
`html_url` and the missing contract. It does not accept permissions, change
subscriptions, or expand repository access on the administrator's behalf.

If the App already exists, use the manual import flow below.

After initializing the workspace, preview a manual import without reading the
private-key file:

```bash
openslack github app import \
  --source /path/to/app.pem \
  --app-id 123 \
  --installation-id 456 \
  --slug acme-openslack \
  --key-ref keychain:openslack/acme-openslack
```

Add `--apply` only after reviewing the plan. PEM content is read only during the
explicit apply, passed directly to the selected credential backend, zeroed from
the import buffer, and never written to workspace config. The local config stores
only the `keychain:` reference. `--delete-source` is optional and best-effort;
failure produces a manual cleanup warning rather than claiming secure deletion.

After import, ordinary installed commands automatically use that non-secret
local config. Confirm the selected repository and effective installation
permissions before the first write:

```bash
openslack delivery doctor --repo acme/project --require-issues-write
openslack delivery probe --repo acme/project
```

The probe is preview-only until `--apply` is supplied. A complete
`OPENSLACK_GITHUB_APP_*` environment configuration remains supported and takes
precedence. A whitespace-only private-key value is treated as absent, so the
complete local keychain binding remains usable; other incomplete or mismatched
environment credential combinations fail closed.

The default writable backend is the pinned native `@napi-rs/keyring` adapter:
Windows uses Credential Manager and Linux uses Secret Service. Missing native
bindings or an unavailable OS service fail closed before external App creation;
CI/headless setups may continue to use read-only `env:` references. OpenSlack
does not fall back to plaintext, encrypted files, PowerShell, or `secret-tool`.
See `docs/operations/keychain-packaging.md` for the artifact contract.

| Command                        | Purpose                                   |
| ------------------------------ | ----------------------------------------- |
| `openslack workspace validate` | Validate Self-Project workspace           |
| `openslack workspace index`    | Build index from `.openslack/` plain text |
| `openslack workspace status`   | Show workspace summary                    |

## Self-Evolution (OSEK)

| Command                                                                             | Purpose                                                                                              |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `openslack self classify-pr --paths "..."`                                          | Classify PR risk zone                                                                                |
| `openslack self validate --pr <n> --paths "..."`                                    | Full PR validation + manifest                                                                        |
| `openslack self eval --suite golden`                                                | Run golden evals (add `--clean` to remove artifacts)                                                 |
| `openslack self observe`                                                            | Check system health                                                                                  |
| `openslack self triage --create-issues`                                             | Create EVOL task issues on GitHub                                                                    |
| `openslack self review --pr <n>`                                                    | Review PR for merge eligibility                                                                      |
| `openslack self scorecard --experiment <id>`                                        | Compute fitness score                                                                                |
| `openslack self monitor --experiment <id>`                                          | Post-merge regression check                                                                          |
| `openslack self release verify --manifest <file> --trusted-public-key <public.pem>` | Verify a downloaded stable release without a source checkout or Bun                                  |
| `openslack self plugin check <path> [--format plain\|json] [--verify-integrity]`    | Run the deterministic G1-G17 declarative plugin registration preflight                               |
| `openslack self plugin run <plugin-id> <action-id>`                                 | Run the private governed plugin proof route with composition-injected policy and activation evidence |

Plugin checks emit `READY_TO_REGISTER` only when every applicable authoring check
passes. G17 is skipped unless `--verify-integrity` is supplied; integrity mode
accepts only canonical workspace plugin paths and compares exact bytes with
`.openslack/plugins.lock`. A clean report is not authorization or activation
evidence: the Red Host always reloads and independently authorizes the plugin.
See `docs/contributor/plugins/testkit.md` for the G1-G17 matrix and stable finding
codes.

The plugin proof route accepts only registered plugin and action identities; it does not accept
raw commands, evidence files, approval flags, or arbitrary JSON input. A `SHADOW` contribution is
reported as visible and is never executed. An `ENFORCE` contribution can route only to a
pre-audited host target, and its minimal host step is rebuilt through the same canonical Operator
action registry before execution. Targets with side effects, required confirmation, or non-`none`
risk are rejected because this proof command has no interactive confirmation channel. The stock
CLI does not grant activation authority or provide a durable plugin audit sink, so unconfigured
runs fail closed.

## Agent

| Command                                                                          | Purpose                              |
| -------------------------------------------------------------------------------- | ------------------------------------ |
| `openslack agent hire --agent-id <id>`                                           | Generate onboarding package          |
| `openslack agent bootstrap --agent-id <id>`                                      | Verify agent readiness               |
| `openslack agent tick --agent-id <id> --source github-issues`                    | Claim the first eligible GitHub task |
| `openslack agent tick --agent-id <id> --source github-issues --issue-number <n>` | Claim one exact GitHub Issue         |

## Agent Runtime

| Command                                                                                                                                          | Purpose                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `openslack agent-runtime setup aby --root <path> --dry-run`                                                                                      | Preview the local Aby bridge configuration without writing it                                                       |
| `openslack agent-runtime setup aby --root <path> --write`                                                                                        | Validate and write `.openslack.local/agent-runtime.json`                                                            |
| `openslack agent-runtime credential import --source <file> --credential-ref keychain:<service>/<account>`                                        | Preview a read-free native-keychain credential import                                                               |
| `openslack agent-runtime credential import --source <file> --credential-ref keychain:<service>/<account> --write`                                | Atomically import a provider credential without replacing an existing value                                         |
| `openslack agent-runtime setup openai-compatible --base-url <url> --model <model> --credential-ref <env:NAME\|keychain:SERVICE/ACCOUNT>`         | Preview non-secret built-in provider configuration                                                                  |
| `openslack agent-runtime setup openai-compatible --base-url <url> --model <model> --credential-ref <env:NAME\|keychain:SERVICE/ACCOUNT> --write` | Merge the non-secret provider config into `.openslack.local/agent-runtime.json`                                     |
| `openslack agent-runtime doctor --provider aby`                                                                                                  | Diagnose runtime readiness as `not_configured`, `misconfigured`, `unavailable`, or `ready` without launching a task |
| `openslack agent-runtime doctor --provider openai-compatible`                                                                                    | Validate config and credential reference, then probe the compatible `/models` endpoint                              |
| `openslack agent-runtime doctor --provider openai-compatible --format json`                                                                      | Emit redacted structured diagnostics for scripting                                                                  |
| `openslack agent-runtime doctor --provider aby --format json`                                                                                    | Emit redacted structured diagnostics for scripting                                                                  |
| `openslack agent-runtime smoke --provider aby`                                                                                                   | Run a read-only bridge smoke through the existing launcher                                                          |
| `openslack agent-runtime smoke --provider aby --agent <agentId>`                                                                                 | Smoke a specific Aby-backed agent id                                                                                |
| `openslack agent-runtime smoke --provider openai-compatible`                                                                                     | Execute one governed, read-only Chat Completions smoke and persist terminal run evidence                            |
| `openslack agent-runtime mcp status --provider aby --agent <agentId>`                                                                            | Show required/available MCP descriptor status for an agent                                                          |
| `openslack agent-runtime mcp status --provider aby --run <runId>`                                                                                | Show MCP tool evidence from a run transcript                                                                        |

Aby is a configurable external provider, not a bundled OpenSlack backend. See
`docs/user/guides/aby-integration.md` for setup and smoke-test steps.
Agent calls fail with `RUNTIME_NOT_CONFIGURED` until an execution provider is
selected and ready; OpenSlack never substitutes placeholder output.

The built-in `openai-compatible` provider uses Chat Completions tool calls and
exposes only `repo.read`, `repo.search`, `repo.apply_patch`, and `repo.diff` after
permission filtering. It never exposes an unrestricted shell. Write-capable runs
are isolated in disposable Git worktrees; dirty worktrees are preserved as
recoverable handoffs. `plan` and `strict` are read-only, and provider-driven Red
Zone writes are always rejected. This intentionally changes the legacy
`strict` behavior: callers that require repository writes must explicitly select
`default` or `acceptEdits`. See `docs/user/guides/openai-compatible-runtime.md` for the
configuration and agent-registry contract.

## Task

| Command                                                                          | Purpose                                  |
| -------------------------------------------------------------------------------- | ---------------------------------------- |
| `openslack task create --title "..."`                                            | Preview a schema-valid GitHub Issue task |
| `openslack task create --template bugfix --title "..." --path "packages/**"`     | Preview a task from a product template   |
| `openslack task create --title "..." --create-issue`                             | Create the GitHub Issue after validation |
| `openslack task checkout --issue-number <n> --agent-id <id>`                     | Create isolated worktree                 |
| `openslack task sync --agent-id <id> --task-id <id> --run-id <id> --paths "..."` | Commit + push + create draft PR          |
| `openslack task repair worktrees`                                                | Preview orphaned local worktree cleanup  |
| `openslack task repair worktrees --apply`                                        | Apply orphaned local worktree cleanup    |

`task sync` delegates publication to the same package-backed path as
`openslack delivery publish`. The delivery path requires a GitHub App installation
with `contents:write`, `pull_requests:write`, and `workflows:write`, disables host credential helpers
and repository hooks for the push child, and returns `AWAITING_GATES` only after
the remote branch SHA matches the PR head SHA. An empty initial check rollup is
reported as `empty`, never as passed. Publication is fail-closed: commit, push,
PR creation/update, and exact-head synchronization must all succeed. A generated
PR body is not a successful fallback when remote delivery fails.

When `--issue-number` is supplied, `task sync` checks the live claim and
canonical Issue task ID before publication. The exact `ISSUE-<n>` checkout
alias is accepted and the PR body records the manifest task ID in the structured
`openslack.task_link.v1` marker. After delivery, `task sync` verifies the claim
owner and the Issue review label/comment postconditions. If that transition is
interrupted after the PR exists, the command exits nonzero with recovery
guidance. The idempotent `openslack github claim review ...` recovery command
works on the existing PR.

```bash
openslack delivery publish \
  --branch agent/topic \
  --title "runtime: deliver topic" \
  --body-file pr-body.md
```

Delivery always targets the canonical `main` base. The public command does not accept a configurable PR base.

Before the first real delivery, run the read-only installation/permission
diagnostic, then explicitly apply the temporary-ref write probe:

```bash
openslack delivery doctor --repo acme/product
openslack delivery probe --repo acme/product
openslack delivery probe --repo acme/product --apply
```

The doctor lists repositories through the installation-token endpoint instead
of treating public repository readability as installation evidence. The applied
probe pushes current `HEAD` to a unique `openslack/probes/write-*` ref, verifies
the remote SHA, and deletes the ref in the same operation. If cleanup cannot be
verified, the error prints an exact, preview-first recovery command:

```bash
openslack delivery cleanup-ref --branch openslack/probes/write-<id> --repo acme/product
openslack delivery cleanup-ref --branch openslack/probes/write-<id> --repo acme/product --apply
```

Manual cleanup is restricted to the temporary probe namespace; it cannot delete
normal delivery or product branches.

## GitHub

For Notification Delivery product context and safe task flow, read
[`design/cdd/workstreams/notification-delivery/README.md`](../../design/cdd/workstreams/notification-delivery/README.md) and
[`docs/user/guides/notification-delivery-operations.md`](guides/notification-delivery-operations.md).
The table below remains the authoritative command and flag reference.

| Command                                                                                                      | Purpose                                                                                       |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `openslack github doctor`                                                                                    | Check GitHub auth, App installation permissions/events, repository scope, and workspace setup |
| `openslack github repair labels`                                                                             | Preview required label repair                                                                 |
| `openslack github repair labels --apply`                                                                     | Apply required label repair                                                                   |
| `openslack github repair claims`                                                                             | Preview owner-evidence, active-label, and latest-heartbeat claim repair                       |
| `openslack github repair claims --apply`                                                                     | Apply verified active-label or expired-claim repair without inventing owners                  |
| `openslack github repair all`                                                                                | Preview all GitHub repairs                                                                    |
| `openslack github repair all --apply`                                                                        | Apply all GitHub repairs                                                                      |
| `openslack github repair-labels`                                                                             | Compatibility alias for label repair; default is dry-run                                      |
| `openslack github repair-claims`                                                                             | Compatibility alias for claim repair; default is dry-run                                      |
| `openslack github repair-all`                                                                                | Compatibility alias for all GitHub repairs; default is dry-run                                |
| `openslack github metrics`                                                                                   | Task loop metrics                                                                             |
| `openslack github notifications doctor [--config <path>]`                                                    | Verify v2 queue, Blob/receipt, caller, read-only auditor, service digest, and vendor evidence |
| `openslack github notifications status`                                                                      | Show payload-blind v2 and legacy delivery counts                                              |
| `openslack github notifications queue [--state <state>]`                                                     | List whitelisted route projections without event prose, keys, Blob references, or payloads    |
| `openslack github notifications drain [--config <path>] [--apply]`                                           | Preview or run one legacy/v2 drain cycle without admitting new service records                |
| `openslack github notifications retry <id> --reason <text> [--operator <id>] [--apply]`                      | Preview or open a governed recovery cycle using the immutable key, vendor, Blob, and encoder  |
| `openslack github notifications quarantine show <id>`                                                        | Show a payload-blind quarantined route projection                                             |
| `openslack github notifications quarantine resolve <id> --decision retry\|archive --reason <text> [--apply]` | Require IB4 read-only reconciliation before recording a quarantine decision                   |
| `openslack github notifications reconcile <id> [--config <path>]`                                            | Reconcile receipt, service status/attempts, and metadata-only vendor evidence                 |
| `openslack github notifications canary status\|report`                                                       | Read a sealed, whitelisted local Canary artifact                                              |
| `openslack github notifications qualification status`                                                        | Read the sealed metadata-only post-import qualification status                                |
| `openslack github notifications qualification report`                                                        | Read the complete sealed metadata-only post-import qualification report                       |
| `openslack github claim heartbeat --issue-number <n> --agent-id <id> [--ttl-minutes <1..480>]`               | Extend and verify a claim lease; omitted TTL inherits the original claim                      |
| `openslack github claim review --issue-number <n> --agent-id <id> --pr-url <url>`                            | Verify the owner and move a claimed Issue to review                                           |
| `openslack github claim complete --issue-number <n> --agent-id <id> --pr-url <url>`                          | Complete a merged Issue and verify claim-ref removal                                          |
| `openslack github issue-done --issue-number <n> --agent-id <id> --pr-url <url>`                              | Deprecated strict alias for `claim complete`                                                  |

Claim lifecycle commands require live GitHub evidence and return
`openslack.claim_lifecycle.v1`. They fail closed on missing/conflicting owner
markers or unverifiable ref, comment, label, PR, and completion postconditions;
transport failures are reported with fixed, secret-safe codes.
Each of `claim heartbeat`, `claim review`, and `claim complete` accepts
`--repo owner/name`. A failure before a write leaves the Issue unchanged.
After a write attempt, a partial result lists confirmed observations and gives
a retry command when the current claim can be verified.

Notification reconciliation uses a principal separate from the handoff caller.
Set `OPENSLACK_NOTIFICATION_SERVICE_AUDITOR_CREDENTIAL_REF` to an `env:` or
`keychain:` reference for a read-only auditor, and set
`OPENSLACK_NOTIFICATION_VENDOR_EVIDENCE_DIR` to a protected directory of
create-only mode-`0600` metadata records. The files contain route/vendor/key
identity, digest, size and timestamps only; commands never read or display Blob
bytes, raw vendor responses, endpoints, tokens, or resolved credentials.

Qualification commands return a nonzero process status when the run has not
occurred, the sealed evidence is invalid, or the report is `FAIL`. The current
workflow runs only after the IB6 import receipt and produces
`G5-POST-IMPORT-QUALIFICATION` evidence for IB7 evaluation. A `PASS` does not
authorize IB7 cutover or claim the superseded long-duration Canary,
`LIVE_VERIFIED`, OpenSlack 0.3.0, production readiness, or destructive
retirement.

Notification recovery commands are preview-first; only `--apply` may mutate
local state. `drain --apply` continues existing v1/v2 ownership but forces new
notification-service admission off. IB3-C deliberately keeps
`quarantine resolve` fail-closed with `REMOTE_RECONCILIATION_REQUIRED`, even
when `--apply` is present, until the IB4 read-only service query supplies a
matching `safe_to_retry` or `archive_only` decision. An `archive` decision is
an append-only terminal disposition: it records operator, reason, time, and
reconciliation evidence while the route remains quarantined and terminal; it
does not delete the route or transfer delivery authority.

Payload-blind doctor and retry preflight use the Blob store's full
digest-and-size verification without returning bytes to the operations layer.
A stat-only size check is insufficient because same-size corruption must fail
closed. CLI failures remain closed codes and never include queue error prose,
payloads, endpoints, credentials, or vendor responses.

## PR Review & Merge Steward (PRMS)

| Command                                                              | Purpose                                                                    |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `openslack pr status <n>`                                            | Show PR status and merge readiness                                         |
| `openslack pr review <n>`                                            | Generate review report for a PR                                            |
| `openslack pr review <n> --comment`                                  | Post review report as PR comment                                           |
| `openslack pr recommend <n>`                                         | Recommend next action for a PR                                             |
| `openslack pr doctor <n>`                                            | Run live governance diagnosis                                              |
| `openslack pr doctor <n> --repo owner/name`                          | Diagnose a PR in an explicit repository                                    |
| `openslack pr doctor <n> --auth auto\|app\|token\|dry-run`           | Select the GitHub evidence mode                                            |
| `openslack pr doctor <n> --dry-run`                                  | Show the simulated diagnosis plan only; no governance decision is produced |
| `openslack pr doctor <n> --format tui`                               | Interactive PR doctor view (q/Esc to exit)                                 |
| `openslack pr doctor <n> --comment`                                  | Post doctor report as PR comment                                           |
| `openslack pr workflow-evidence --base <sha> --head <sha>`           | Compute deterministic evidence for governed workflow artifacts             |
| `openslack pr workflow-governance <n>`                               | Bot-create the single Governance Issue required for a new or core artifact |
| `openslack pr queue`                                                 | Show open PRs sorted by readiness and blocker owner                        |
| `openslack pr queue --repo owner/name --repo owner/other`            | Project open PR/check summaries for explicit repositories                  |
| `openslack pr queue --all`                                           | Project every repository in `.openslack/monitors/github-watch.yaml`        |
| `openslack pr queue --concurrency 4 --api-budget 100 --cache-ttl 60` | Bound projection concurrency, GitHub requests, and local cache freshness   |
| `openslack pr watch <n>`                                             | Poll PR status until ready or timeout                                      |
| `openslack pr merge <n>`                                             | Merge PR after all gates pass                                              |
| `openslack pr cleanup-branch <n>`                                    | Preview governed remote branch cleanup using live evidence                 |
| `openslack pr cleanup-branch <n> --execute`                          | Conditionally delete the merged PR's remote branch                         |

### Task-linked PR readiness

Status, review, recommendation, doctor, watch, and merge use live PR and claim
evidence. Use a standalone `openslack-task-link` comment in the PR body.
Fenced examples, quotations, and prose references carry no task association.

| Reason code                                                          | Remediation                                                                                             |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `CLAIM_LEASE_NOT_CURRENT`                                            | The current owner renews the live ref using the suggested repository-scoped heartbeat command.          |
| `CLAIM_REF_NOT_FOUND`                                                | Confirm task eligibility, reclaim the Issue, and record review for the same PR.                         |
| `CLAIM_REVIEW_EVIDENCE_REQUIRED` or `CLAIM_REVIEW_TRANSITION_FAILED` | The current owner runs the suggested repository-scoped `claim review` command for the existing PR.      |
| `CLAIM_TASK_LINK_MISMATCH` or `CLAIM_TASK_LINK_INVALID`              | Verify the canonical Issue task, owner, and ref, and correct the PR body's single structured marker.    |
| `CLAIM_REQUEUE_RECONCILIATION_REQUIRED`                              | A repository administrator verifies the intentional requeue and removes the stale done label.           |
| `CLAIM_RECONCILIATION_REQUIRED`                                      | A repository administrator reconciles the old merge and current claim without altering the newer claim. |
| `GITHUB_EVIDENCE_UNAVAILABLE`                                        | Restore live GitHub access and rerun diagnosis.                                                         |

A pending approval and a claim blocker appear independently. Once approval
passes, an unresolved claim prerequisite produces `BLOCKED_CLAIM_REVIEW`.

### Merged PR branch cleanup

`pr cleanup-branch` defaults to preview; there is no `--dry-run` flag. Both modes
require live evidence (`--auth auto|app|token`; `--auth dry-run` is rejected).
Use `--repo owner/name`, `--remote origin`, and `--timeout 60` to select the
repository, named remote, and total timeout in seconds (positive integer, at
most 600). The command never removes local branches or worktrees.

Cleanup requires an already merged, canonical-main PR in the same repository,
a non-default/non-protected/non-reserved source branch, no other open head/base
PR dependency, and valid task-link/claim evidence. Any existing linked claim
blocks cleanup, including expired claims awaiting repair. Missing task markers
are not proof that a PR is human-created; known task branches without a valid
marker are blocked. V1 does not provide a repository-wide branch-to-task index.
Evidence failures are blocking. A successful exact ref read proving absence
returns `ALREADY_ABSENT`; protection/dependency checks then report N/A rather
than inventing evidence for a missing branch.

`--execute` explicitly authorizes this deletion in the `human-cli` calling
mode. That label is not authentication as a human. Managed agents must pass
`--agent-id`; failed/incomplete identity resolution never falls back to human
mode, and `ask` is not sufficient authorization. The `pr.cleanup_branch`
permission is disabled by default; enabling it requires a separately reviewed
administrator Red Zone registry change. Read-token authentication does not
grant write authority: deletion always uses the configured GitHub App
installation transport, never a human PAT or SSH fallback.

The managed Agent route requires `--agent-id <id> --permit-id <id>` and an
explicit `--repo <owner/name> --remote <name>`. Execute additionally requires
`--operation-id <id>`; read-only polling uses `--operation-status --operation-id
<id>` with the same Permit and target. These controls send typed requests to the
Linux/WSL2 Broker, without direct transport fallback. Accepted repo forms are
normalized to `owner/name` before that request. `OPERATION_IN_PROGRESS` exits 0
with an explicit incomplete notice; it does not mean deletion succeeded.
Completed audited cleanup exits 0; denied, failed, unknown, unaudited or
reconciliation results exit 1. Never issue another execute to poll an operation.

Task-link `task_id`, `run_id` and `agent_id` must each contain 1–128 characters:
a letter or digit first, then letters, digits or `._-`. Duplicate markers,
duplicate JSON keys and invalid identifiers block cleanup. Historical abnormal
records are inspectable and are not automatically rewritten.

Execution rechecks live evidence and persists an audit intent before attempting
one exact expected-SHA lease deletion. It does not reuse preview as an execution
ticket. `DELETED` requires an explicit successful deletion receipt and an absent
ref on readback. SHA drift is blocked. `ABSENT_AFTER_ATTEMPT` and
`RECONCILIATION_REQUIRED` are not success: preserve evidence and reconcile, do
not automatically repeat deletion or recreate the branch. A terminal audit
failure reports the actual remote result with a nonzero exit, not a claim that
no deletion occurred. Audit records retain operation ID, repository, PR,
branch/SHA evidence, executor mode, authorization source and outcome; no token.
The local audit guarantee binds writes to a checked inode and fsyncs the file
for process-crash reconciliation. It does not universally guarantee persistence
of newly created directory entries after hardware power loss or on every
network filesystem. The dedicated remote qualification must assess these
filesystem limits before claiming stronger durability.

The SHA lease does not atomically lock PR/claim/protection state and cannot
identify same-SHA ABA recreation. Only remote ref changes are conditional;
cross-resource races remain a documented limitation. Code rollback cannot
restore deleted data. Restoration requires separate administrator authorization
and must not overwrite a subsequently recreated branch.

`pr doctor` requires live GitHub evidence by default. If no supported credential
is configured, it exits with `AUTH_REQUIRED` instead of producing a dry-run
governance report. Use `--dry-run` only when you want simulation output; dry-run
reports are marked `Decision: NOT_EVALUATED` and must not be used for merge
readiness.

Explicit `--repo` and `--all` queue modes use a separate informational
repository projection. They cache only display fields under
`.openslack.local/pr-projection/`, return partial results when the API budget is
exhausted, and never evaluate human approval or merge readiness. Run
`openslack pr doctor <n> --repo owner/name` for authoritative PRMS diagnosis.
`--repo` is repeatable and mutually exclusive with `--all`; `--all` reads the
configured GitHub Watch repository list rather than enumerating every repository
accessible to the installation.

Direct `bun run openslack pr doctor <n>` reads explicit environment credentials
only. It does not read `.openslack.local\github-app.pem` and does not reuse the
human `gh` keyring login. For GitHub App bot-authenticated diagnosis, use:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\openslack-bot.ps1 pr doctor <n>
```

Posting doctor reports with `--comment` is a PR mutation and requires GitHub App
bot authentication. Token or human-authenticated diagnosis may be used for
read-only evidence only.

Workflow Trust is evaluated only for tracked workflow artifacts, not for the
workflow engine, tests, or fixtures. One current-head human review records both
merge approval and the trust decision:

```bash
gh pr review <n> --approve --body "Workflow-Trust: trusted"
```

Use `untrusted` to retain read-only runtime restrictions. `core` is limited to
builtins/catalog/pattern artifacts and requires a CODEOWNER review. New or core
artifacts also require one bot-created `Workflow governance #N`; existing
non-core artifact updates use the PR itself as the governance record. Evidence
hashes are computed from base/head Git trees and never need to be copied into
the PR body manually.

PRMS loads CODEOWNERS from the PR's immutable base commit SHA and resolves them
against the complete changed-file set, so later base-branch changes cannot
rewrite the approval evidence for an existing PR. Core workflow paths have
explicit CODEOWNERS and therefore do not deadlock when they are the only files
in a PR. Live doctor, watch, queue, merge, and finalizer operations require that
the base commit contain a readable CODEOWNERS file; missing owner evidence fails
closed rather than becoming an empty owner set. After merge, run
`openslack collaboration workflow finalize-pr <n>` to
write the reviewer, reviewed commit, trust decision, and evidence hash to the
linked Governance Issue. Do not close that Issue manually; the finalizer closes
it only after its comment and labels have been written successfully.

For local bot-authenticated PRMS diagnosis or Merge Steward execution, use the
fixed GitHub App wrapper pipeline instead of reading credentials manually:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/openslack-pr-gate.ps1 -PrNumber <n>
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/openslack-pr-gate.ps1 -PrNumber <n> -Merge -Method merge
```

The pipeline reads `.openslack.local\github-app.pem` only inside the wrapper
process. Add `-Merge` only after required human approval is recorded; Merge
Steward still re-runs PRMS and blocks unless all gates pass.

## Operator

| Command                                            | Purpose                                     |
| -------------------------------------------------- | ------------------------------------------- |
| `openslack operator ask "..."`                     | Natural language → CLI routing              |
| `openslack operator ask "..." --plan`              | Show execution plan without running         |
| `openslack ask plan list`                          | List pending Operator plans                 |
| `openslack ask plan show <id>`                     | Show a pending Operator plan                |
| `openslack ask plan resume <id> --set prNumber=42` | Fill clarification slots and re-plan        |
| `openslack ask plan approve <id>`                  | Approve and execute a pending Operator plan |
| `openslack ask plan cancel <id>`                   | Cancel a pending Operator plan              |

When an LLM provider is configured (`OPENSLACK_LLM_PROVIDER`, `OPENSLACK_LLM_MODEL`, `OPENSLACK_LLM_API_KEY`), OpenSlack uses LLM-first intent classification. The deterministic keyword router serves as fallback when the LLM is unavailable or returns an invalid response. Without LLM configuration, all routing uses the keyword router. LLM output is restricted to registered OpenSlack actions; raw shell commands are rejected.

## Qoder Work MCP

| Command                                                                                                                                                                                                                                                                                                                                                                                     | Purpose                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `openslack mcp serve --stdio`                                                                                                                                                                                                                                                                                                                                                               | Default to the frozen 12-tool, read-only `openslack.mcp_result.v2` catalog                                           |
| `openslack mcp serve --stdio --profile read-only`                                                                                                                                                                                                                                                                                                                                           | Explicitly select the same exact 12-tool read-only catalog                                                           |
| `openslack mcp serve --stdio --profile agent-bound --principal-ref <agent-id> [--workspace-id <asserted-workspace-id>]`                                                                                                                                                                                                                                                                     | Select the exact 16-tool governed agent catalog from an active registry/runtime binding                              |
| `openslack mcp serve --stdio --graph-read-mirror-origin http://127.0.0.1:18181`                                                                                                                                                                                                                                                                                                             | Mirror successful Graph query/explain reads to Go for bounded differential audit while returning TypeScript results  |
| `openslack mcp serve --stdio --graph-read-canary-backend go --graph-read-canary-routing-epoch <n> --graph-read-canary-tenant <workspace-id> --graph-read-canary-scenarios <ids> --graph-read-canary-expires-at <timestamp> --graph-read-canary-origin <origin> --graph-read-canary-build-sha <sha>`                                                                                         | Route only the exact bounded scenario allowlist to the epoch/build-bound Go read authority without fallback          |
| `openslack mcp serve --stdio --graph-read-canary-backend ts-local --graph-read-canary-routing-epoch <higher-n> --graph-read-canary-tenant <workspace-id> --graph-read-canary-scenarios <ids> --graph-read-canary-expires-at <timestamp>`                                                                                                                                                    | Explicitly roll the selected scenarios back to TypeScript under a higher routing epoch                               |
| `openslack mcp serve --stdio --graph-read-authority-backend go --graph-read-authority-routing-epoch <n> --graph-read-authority-tenant <workspace-id> --graph-read-authority-expires-at <timestamp> --graph-read-authority-origin <origin> --graph-read-authority-build-sha <sha>`                                                                                                           | Select the Go-owned Graph head/query/explain authority globally for every scenario without fallback                  |
| `openslack mcp serve --stdio --graph-read-authority-backend ts-local --graph-read-authority-routing-epoch <higher-n> --graph-read-authority-tenant <workspace-id> --graph-read-authority-expires-at <timestamp>`                                                                                                                                                                            | Explicitly roll the global Graph read authority back to TypeScript under a higher epoch                              |
| `openslack mcp serve --stdio --profile agent-bound --principal-ref <agent-id> --governance-authority-backend go --governance-authority-routing-epoch <n> --governance-authority-tenant <workspace-id> --governance-authority-origin <origin> --governance-authority-build-sha <sha> --governance-authority-caller <caller-id> --governance-authority-expires-at <timestamp>`                | Route only newly created governed plans to the epoch-bound Go/PostgreSQL writer; existing plans keep their writer    |
| `openslack mcp serve --stdio --profile agent-bound --principal-ref <agent-id> --governance-authority-backend ts-local --governance-authority-routing-epoch <higher-n> --governance-authority-tenant <workspace-id> [--governance-authority-origin <origin> --governance-authority-build-sha <sha> --governance-authority-caller <caller-id> --governance-authority-expires-at <timestamp>]` | Route only new plans back to TypeScript; retain the complete Go transport while older Go plans drain                 |
| `openslack mcp attestation status`                                                                                                                                                                                                                                                                                                                                                          | Inspect sanitized local human-subject mapping and controlling-TTY readiness                                          |
| `openslack mcp attestation bind-local-subject --human-principal <human-id> --confirm`                                                                                                                                                                                                                                                                                                       | Bind the current OS subject hash to one asserted human principal; no raw subject or credential is persisted          |
| `openslack mcp serve --stdio --profile human-attested --principal-ref <agent-id> --human-principal <human-id> [--workspace-id <asserted-workspace-id>]`                                                                                                                                                                                                                                     | Select the exact 17-tool profile only after both the agent binding and independent local human attestation self-test |

Explicit `workflow-authoring` requires `--principal-ref` and exposes the unchanged 12 read-only
tools plus 9 local WorkflowSpec authoring tools (21 total):

```bash
bun run openslack mcp serve --stdio --profile workflow-authoring --principal-ref <agent-id>
```

It does not accept human attestation, workspace assertion, governed authority, dispatcher, or
worker-binding arguments. Its tools create and revise local drafts, validate/preview/dry-run them,
and publish an untrusted compiled workflow; they cannot approve effects, grant workflow trust, or
execute a published workflow.

Build current graph evidence explicitly before querying it:

```bash
openslack graph snapshot build \
  --scenario software-delivery \
  --from ./evidence/software-delivery.json \
  --scenario-instance <scenario-instance-id> \
  --format json
```

Use `--from-stdin` instead of `--from <path>` for a bounded pipeline. Exactly
one source is required. The importer reads at most 4 MiB, rejects symlink or
reparse sources and files that change identity while being read, applies the
strict Software Delivery source contract, and publishes only through the local
graph store's compare-and-swap boundary.

To publish the same deterministic projection to the GS3-C Go authority, add the complete
`--authority-backend go`, `--authority-routing-epoch`, `--authority-tenant`,
`--authority-origin`, and `--authority-build-sha` binding. The command succeeds only after an exact
durable `accepted` or `duplicate` ingest receipt; `reconciliation_required`, conflict, transport,
or invalid receipt fails closed. `--authority-backend ts-local` is explicit documentation of the
local writer and accepts none of the Go transport flags.

The sealed host dispatch accepts `software-delivery` and
`contract-to-delivery-lite` under the same locked 4 MiB input ceiling. Pack
files cannot provide code or select a projector. For the checked-in composite
fixture:

```bash
openslack graph snapshot build \
  --scenario contract-to-delivery-lite \
  --from packages/organization-graph/src/fixtures/contract-to-delivery-source.json \
  --scenario-instance scenario-contract-delivery-001 \
  --format json
```

The first publication omits `--expected-cursor`. Every replacement must supply
the exact current cursor:

```bash
openslack graph snapshot build \
  --scenario software-delivery \
  --from ./evidence/software-delivery-next.json \
  --scenario-instance <scenario-instance-id> \
  --expected-cursor <current-cursor>
```

There is no force or overwrite option. A missing, stale, or concurrently
changed expected cursor returns `GRAPH_STORE_CURSOR_CONFLICT`. The command
writes only to `.openslack.local/graph` in the current workspace, performs no
GitHub or live-evidence collection, and is intentionally side-effecting. It is
not an MCP read tool.

Repository contributors can exercise the complete credential-free governed local path with:

```bash
bun run demo:contract-delivery
```

The path-free result distinguishes real governed local-store evidence from the
`demo_fixture` business chain and reports live GitHub and Qoder Desktop as `not_run`.

Repository qualification entrypoints are intentionally separate from the product MCP command:

```bash
bun run qualification:human-attested -- \
  --human-principal human:founder \
  --confirm

bun run qualification:qoder-desktop -- prepare --format json
bun run qualification:qoder-desktop -- verify --receipt <local-receipt.json>
```

The first command requires a real controlling `CON` or `/dev/tty`, an exact human `APPROVE`
response, the production 17-tool composition, durable CAS/audit readback, and cleanup of its
isolated temporary authority. The Desktop `prepare` command requires a clean Windows checkout and
generates a credential-free stock Connector, fixed 12-tool call plan, sealed manifest, stale and
missing graph fixtures, and pending local receipt. `verify` rejects tool-order, blocker,
permission, Skill-trigger, candidate, Qoder-build, Config, call-plan, Skill-hash, timestamp, or
credential drift. Neither command grants live GitHub, notification, policy, shell, or registry
authority.

Every MCP profile reserves stdout for protocol frames and opens no listening
socket. Default and explicit `read-only` accept no authority-binding argument
and expose no mutation tool. `agent-bound` requires
`--principal-ref`; that value only selects an existing active Agent registry
entry and matching CLI runtime identity. An optional `--workspace-id` is an
equality assertion against canonical `openslack.yaml`, never an override.

`--graph-read-mirror-origin` is a GS3-A differential-qualification option available to all three
profiles. The default accepts one exact credential-free loopback HTTP IP origin. Add
`--graph-read-mirror-network internal` only to opt into a private or link-local IP literal; the
network option without an origin, DNS/public/wildcard targets, URLs with credentials or paths, and
redirects fail closed. Origins require canonical URL spelling: use `[::1]` for IPv6 loopback;
expanded equivalents such as `[0:0:0:0:0:0:0:1]` are rejected by the exact-origin rule. Successful
local Graph queries and explanations are mirrored to fixed Go routes under a 2-second default
timeout and the existing 512 KiB response ceiling. MCP waits for this bounded comparison before
returning, so enabling the mirror adds network, validation, and cloning latency to every successful
query/explain call and reduces throughput; an unavailable mirror may consume the full configured
timeout. A bounded
matched, mismatched, or unavailable Collaboration audit event stores digests and difference codes,
not the endpoint, request body, nodes, edges, target payload, or evidence. The user-visible result
always remains the TypeScript result. Omitting the origin performs no mirror call and creates no
mirror audit event. Audit append failure emits the fixed
`OPENSLACK_GRAPH_READ_MIRROR_AUDIT_FAILED` diagnostic on stderr without changing that result; this
option is not a Go read-authority cutover or per-request fallback switch.

`--graph-read-canary-backend` is the separately reviewed GS3-B authority selector and is also
available to all three unchanged profiles. Supplying any canary flag requires the complete common
policy: backend, positive canonical safe-integer routing epoch, canonical workspace/tenant
assertion, one to 16 comma-separated scenario-instance IDs, and an expiry in the next seven days.
The policy is immutable for the process. `go` additionally requires an exact credential-free
loopback origin and one expected 64-lowercase-hex service build SHA; use
`--graph-read-canary-network internal` only for an explicit private/link-local IP literal.
`ts-local` rejects origin, network, and build flags and is the only explicit rollback mode.

Selected Go query/explain requests never open the local TypeScript snapshot. A timeout, network or
HTTP error, redirect, non-canonical response, scope/result-bound mismatch, build/epoch drift,
expired policy, stale snapshot, invalid cursor, or failed durable redacted audit returns a blocked
MCP result; none causes per-request fallback. The Go snapshot time must pass the same 24-hour default
freshness gate as TypeScript before the result or served audit is released; stale evidence reports
`SOURCE_EVIDENCE_STALE`. Unselected scenarios remain TypeScript-authoritative. Canary query
cursors retain the five-minute TTL and bind routing epoch in v2: v1 and cross-epoch tokens return
`GRAPH_QUERY_CURSOR_MISMATCH`, while expired same-epoch tokens return
`GRAPH_QUERY_CURSOR_EXPIRED`. No cursor is translated across backends. The canary does not change
tool names, input schemas, `openslack.mcp_result.v2`, Qoder Skill behavior, profile counts, or
mutation/approval authority.

`--graph-read-authority-backend` is the GS3-C global selector. Its common policy requires backend,
positive canonical routing epoch, canonical workspace/tenant assertion, and an expiry in the next
seven days. `go` additionally requires the exact credential-free loopback/private origin and
64-lowercase-hex build SHA; `ts-local` is a higher-epoch rollback and rejects Go transport flags.
The policy selects every scenario and is mutually exclusive with mirror and canary options.
Authority query cursors are v2 tokens bound to the epoch; old v1, expired, and cross-epoch tokens
fail without translation. A successful Go read or explicit rollback must commit its redacted audit
before release. This moves only the derived Graph head/query/explain authority and changes no
12/16/17 catalog, tool schema, Qoder Skill, plan confirmation, Workflow effect approval, local
human attestation, GitHub review, remote Connector, live, release, or production claim.

Go-authority publication and `ts-local` publication are intentionally disjoint; there is no hidden
dual-write. The higher-epoch selector changes routing only and does not make an old local snapshot
current. Before rollback, keep the Go process available, rebuild each active scenario from current
bounded source evidence into `.openslack.local/graph`, and verify local query/explain freshness:

```bash
openslack graph snapshot build \
  --scenario <registered-id> \
  --from <current-source.json> \
  --scenario-instance <scenario-instance-id> \
  --authority-backend ts-local \
  --expected-cursor <current-local-cursor>
```

Omit `--expected-cursor` only when that scenario has no local head. After every active scenario
passes an ordinary local MCP query and explanation, start the `ts-local` authority command shown in
the table with an epoch higher than the Go epoch. A missing or stale local snapshot returns
`SOURCE_EVIDENCE_UNAVAILABLE` or `SOURCE_EVIDENCE_STALE` and appends
`graph.read_authority.blocked`; it never emits `graph.read_authority.rolled_back`. Monitor these
blocked events before retiring the previous Go process. Query cursors are not recovery data and
must not be copied or translated between epochs.

`--governance-authority-backend` is the independent GS6 governed-plan writer selector for
new records. Its common policy requires a positive canonical safe-integer routing epoch and an
exact canonical workspace/tenant assertion. `go` additionally requires the complete transport
group: origin, expected 64-lowercase-hex build SHA, caller ID, and bounded expiry. Supplying only
part of that group fails startup and identifies the missing binding. The optional `internal`
network mode still permits only the reviewed private/link-local IP-literal boundary.

The route is immutable per plan. A higher-epoch `ts-local` policy changes only plans created after
that policy starts; it cannot rescue, copy, or reroute an existing Go-routed plan. During rollback,
disable new acceptance in Governance Control, retain the old Go epoch as a drain epoch, and keep
Go, PostgreSQL, and the complete transport available until every known Go plan is terminal or
reconciled and its pending audit delivery is recorded. A Go or PostgreSQL outage therefore blocks
create, confirm, cancel, and transition work for affected Go-routed plan IDs; it never triggers a
local write or per-request fallback.

Governed-plan enumeration is intentionally local-only in GS6. The Go authority exposes bounded
point reads by known `planId`, not an unbounded list route, so local plan lists and dashboards that
use the routed store's `list()` do not include Go-routed records and must not be treated as a total
plan count. Preserve the `planId` from MCP preview/confirmation receipts and correlate it with the
Governance Control point read and Collaboration audit evidence during drain and reconciliation.

The 16-tool profile adds only Scenario/Workflow preview plus plan
confirm/cancel. It exposes no shell, generic command, human workflow decision,
GitHub approval/direct merge, policy, registry, or permission mutation. If
principal, permission, workspace, catalog, audit, executor, or store
initialization fails, startup fails without exposing a partial or read-only
fallback catalog. Diagnostics use stderr only. Qoder MCP permission remains
separate from OpenSlack plan confirmation and from an authorized human GitHub
review. Connector examples for Windows, WSL, and Unix are documented in
[`developer/qoder-mcp.md`](../architecture/integrations/qoder-mcp.md).

`human-attested` additionally requires `--human-principal`, which is only an
equality assertion against `.openslack.local/mcp/human-subjects.json`. The
mapping stores a one-way hash of the current POSIX uid/user or Windows SID,
never the raw OS subject. Every decision is shown on `/dev/tty` or `CON` and
requires the exact `APPROVE` or `REJECT` token. The short-lived binding covers
the run, approval, decision, reason hash, required capability, business
correlation, and approval expiry. If the OS subject, mapping, ownership/ACL,
controlling TTY, deadline, or assertion cannot be proven, the requested
17-tool profile fails before server construction and never falls back to 16 or
12 tools.

The catalog adds `openslack_list_scenarios`, `openslack_query_graph`, and
`openslack_explain_graph` to the nine foundation reads. Missing or stale current
graph evidence returns explicit `SOURCE_EVIDENCE_UNAVAILABLE` or
`SOURCE_EVIDENCE_STALE` blockers; it does not produce an empty authoritative
graph. Query and explain never mutate Graph or business authority state and never invoke the
snapshot build command. An explicitly enabled GS3-A mirror may append only the bounded
observational audit event described above.

Only an explicitly injected local demo composition advertises
`openslack_demo_reset`. Default and explicit `read-only` always advertise
production 12; explicit `agent-bound` advertises production 16; explicit
`human-attested` advertises production 17 only after its startup self-test. Explicit
`workflow-authoring` advertises 21 (12 read + 9 authoring).

Qoder Work desktop discovers the checked-in Skill from
`~/.qoderwork/skills/openslack-organization-control/`. qodercli uses the
separate user path `~/.qoder/skills/openslack-organization-control/` or the
project path `.qoder/skills/openslack-organization-control/`. Installing into
one path does not configure or qualify the other. See the developer guide for
installation, discovery, and current-build evidence requirements.

## Chat Gateway

| Command                                                                      | Purpose                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------------------ |
| `openslack chat start --adapter webhook --port 3000`                         | Start generic webhook chat adapter                     |
| `openslack chat start --adapter webhook --port 3000 --secret <secret>`       | Start webhook adapter with HMAC signature verification |
| `openslack chat start --adapter slack --port 3000 --secret <signing-secret>` | Start Slack Events API adapter                         |

Chat Gateway is projection-only. GitHub/Git/.openslack remain the sole source of truth. Slack confirmation can carry an explicit human decision, but it is not by itself a GitHub CODEOWNER approval.

Actor mappings are loaded from `GatewayConfig.actorMappingPath` when configured.
Unmapped users are read-only by default. PRMS chat cards render compact PR
doctor summaries in chat. Blocked PRs show the blocker, owner, reason, and next
step. Ready PRs display a Confirm merge button.

## Status & Health

| Command                           | Purpose                                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `openslack status`                | Product dashboard with lifecycle, maturity, operator configuration, blockers, evidence, and GitHub ops |
| `openslack status --format plain` | Non-interactive status renderer for logs and CI                                                        |
| `openslack status --format tui`   | Interactive status renderer when the terminal supports it                                              |
| `openslack status generate`       | Generate `docs/status/current.md`                                                                      |
| `openslack status verify`         | Verify consistency across docs                                                                         |
| `openslack doctor`                | Multi-module health check                                                                              |

Module lifecycle and delivery maturity are independent. `ACTIVE` means the
module belongs to the current product; it does not imply live verification.
`LOCAL_READY` is intentionally shown as a warning, while only
`LIVE_VERIFIED` and `PRODUCTION_READY` may appear as passing maturity. See
[`developer/module-maturity.md`](../reference/module-maturity.md) for evidence and
compatibility rules.

## Collaboration Layer

| Command                                                                                                | Purpose                                               |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `openslack collaboration activity`                                                                     | Show collaboration activity feed                      |
| `openslack collaboration activity --since 24`                                                          | Filter events from last N hours                       |
| `openslack collaboration activity --object pr:42`                                                      | Filter by object                                      |
| `openslack collaboration digest`                                                                       | Show grouped event summary                            |
| `openslack collaboration digest --since 24`                                                            | Digest for last N hours                               |
| `openslack collaboration business-outcomes --since-hours 24 --format json`                             | Show the evidence-backed business-outcome projection  |
| `openslack collaboration business-outcomes --scenario manufacturing-90-day --format markdown`          | Apply explicit versioned demo assumptions             |
| `openslack collaboration handoff create --from claude --to codex --context "..."`                      | Create a handoff                                      |
| `openslack collaboration handoff list`                                                                 | List all handoffs                                     |
| `openslack collaboration handoff show <id>`                                                            | Show a handoff                                        |
| `openslack collaboration handoff accept <id>`                                                          | Accept a handoff                                      |
| `openslack collaboration handoff close <id>`                                                           | Close a handoff                                       |
| `openslack collaboration decision record --topic "..." --decision "..." --rationale "..." --by claude` | Record a decision                                     |
| `openslack collaboration decision list`                                                                | List all decisions                                    |
| `openslack collaboration decision show <id>`                                                           | Show a decision                                       |
| `openslack collaboration decision supersede <id> --by <new-id>`                                        | Supersede a decision                                  |
| `openslack collaboration dashboard`                                                                    | Show projection-only team dashboard                   |
| `openslack collaboration dashboard --since 0`                                                          | Show dashboard over all recorded events               |
| `openslack collaboration dashboard --format tui`                                                       | Interactive team dashboard (q/Esc to exit)            |
| `openslack collaboration room show pr:42`                                                              | Show room summary for an object                       |
| `openslack collaboration room show pr:42 --format tui`                                                 | Interactive room view (q/Esc to exit)                 |
| `openslack collaboration workflow preview <file>`                                                      | Preview a typed workflow template                     |
| `openslack collaboration workflow preview <file> --input pr_number=42`                                 | Preview with template inputs                          |
| `openslack collaboration workflow dry-run <name>`                                                      | Simulate workflow execution without real side effects |
| `openslack collaboration workflow dry-run <name> --input key=value`                                    | Dry-run with input values                             |
| `openslack collaboration workflow run <name>`                                                          | Execute a workflow with real side effects             |
| `openslack collaboration workflow run <name> --agent-id <id>`                                          | Execute with agent principal authorization            |

The Collaboration Layer is projection-only. GitHub/Git/.openslack remain the sole source of truth. Activity feed, digest, handoffs, decisions, and room views are all derived from events and YAML files.

## Agent Conversations

Agent Conversations provide structured, observable multi-turn interaction threads
between humans and agents. Threads are stored in `.openslack.local/conversations/`
with JSONL persistence and secret scanning on all messages.

| Command                                                 | Purpose                             |
| ------------------------------------------------------- | ----------------------------------- |
| `openslack conversation start --title "..."`            | Create a new conversation thread    |
| `openslack conversation start --title "..." --pr 42`    | Create thread linked to a PR        |
| `openslack conversation start --title "..." --issue 15` | Create thread linked to an issue    |
| `openslack conversation list`                           | List all conversation threads       |
| `openslack conversation list --status active`           | Filter threads by status            |
| `openslack conversation show <threadId>`                | Show thread details and messages    |
| `openslack conversation send <threadId> <message>`      | Append a user message to a thread   |
| `openslack conversation summarize <threadId>`           | Show thread summary and next action |
| `openslack conversation archive <threadId>`             | Archive a conversation thread       |

Thread IDs follow the format `CONV-YYYYMMDD-XXXXXXXX` (8 random base-36 characters).
Messages support 7 kinds: `user_message`, `agent_response`, `tool_event`, `plan`,
`approval_request`, `decision`, `handoff`.

**Memory policies:** Threads can be created with `--memory-policy local` (default,
24h retention), `project` (7-day retention), or `none` (ephemeral, not persisted).

## Profile Sync Robot

The Profile Sync Robot models synchronization of public profile content with upstream whitepapers. Its embedded `check`, `preview`, and `status` are available; embedded `run` is inspection-only and cannot submit executable source evidence.

| Command                                                                   | Purpose                                                          |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `openslack collaboration workflow profile-sync check`                     | Check profile sync readiness without side effects                |
| `openslack collaboration workflow profile-sync preview`                   | Preview what a sync would change (no side effects)               |
| `openslack collaboration workflow profile-sync preview --format diff`     | Preview changes as a diff                                        |
| `openslack collaboration workflow profile-sync preview --format markdown` | Preview changes as Markdown                                      |
| `openslack collaboration workflow profile-sync run`                       | Refuse unsupported embedded execution before confirmation        |
| `openslack collaboration workflow profile-sync run --yes`                 | Same refusal; confirmation cannot supply source evidence         |
| `openslack collaboration workflow profile-sync run --agent-id <id>`       | Same source refusal; a principal does not supply source evidence |
| `openslack collaboration workflow profile-sync status`                    | Show current profile sync status, last sync date, and pending PR |

### Options

All profile-sync subcommands accept these configuration override flags. When not provided, values are loaded from `.openslack/profile-sync.yaml`.

| Option                      | Description                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `--source <repo>`           | Source whitepapers repository (e.g. `org/whitepapers`)                                                  |
| `--target <repo>`           | Target profile repository (e.g. `org/org.github.io`)                                                    |
| `--path <path>`             | Target README path within the target repo                                                               |
| `--posts <dir>`             | Posts directory in the source repo                                                                      |
| `--marker <name>`           | HTML comment marker name used to identify the injection point                                           |
| `--max <n>`                 | Maximum number of posts to include                                                                      |
| `--on-existing-pr <action>` | Action when an open profile-sync PR already exists: `skip`, `update`, or `create_new` (default: `skip`) |

The `preview` command also accepts `--format <format>` (`diff`, `json`, or `markdown`; default: `diff`).

### Quick Workflow

1. **Check readiness** — confirm source and target are accessible:

   ```bash
   openslack collaboration workflow profile-sync check
   ```

2. **Preview changes** — review what a sync would produce before committing:

   ```bash
   openslack collaboration workflow profile-sync preview --format diff
   ```

3. **Check the execution source** — the embedded `profile-sync` module supports
   the read-only commands above but does not carry file-loader source evidence.
   Its `run` command currently refuses with `SOURCE_KIND_UNSUPPORTED`; it does not
   create a sync PR. Execution requires a supported file workflow and the normal
   authenticated Workflow Runner admission. Reloading the embedded module or
   passing `--yes` cannot supply the missing evidence.

4. **View status** — check last sync date, pending PR, and any failures:
   ```bash
   openslack collaboration workflow profile-sync status
   ```

## Workflow Engine

The workflow engine loads, validates, executes, checkpoints, and resumes OpenSlack workflow modules. Workflows are TypeScript/JavaScript files that declare metadata, permissions, and phases, and can run in preview, dry-run, or execute mode.

`workflow resume` first checks run ownership and resumable state, then verifies the exact
workflow source and manifest against the original Go route. A verified older Go run using
raw source SHA-256 remains resumable when its source, route and authority evidence agree;
its historical metadata is not rewritten. Missing, weak or unmatched identity evidence
requires recovery. TypeScript-owned historical runs remain read-only.

Failures distinguish `RUN_NOT_FOUND`, `STATUS_NOT_RESUMABLE`, `EVIDENCE_INVALID`,
`ROUTE_INVALID`, `RUN_MISMATCH`, `WORKSPACE_MISMATCH`, `WORKFLOW_MISMATCH`,
`VERSION_MISMATCH`, `LOADER_SOURCE_MISMATCH`, `SOURCE_DRIFT`, `SOURCE_IDENTITY_DRIFT`,
`SOURCE_KIND_UNSUPPORTED`, `MANIFEST_DRIFT` and
`IDENTITY_UNVERIFIED`. Use `openslack collaboration workflow runs inspect <runId>`
for evidence and recovery diagnosis. Source edited during confirmation is rejected before
submission, including with `--yes`; that option does not bypass identity or effect checks.
Restore the exact original source or use governed recovery/export; changed source cannot
be force-resumed. Expired initial routing policy does not invalidate an existing run's
ownership, while current descriptor and execution lease expiry remain enforced.

`audit-run` reads the original run's persisted identity even when its source has
changed or disappeared. A weak historical identifier is published as an explicitly
legacy/unverified v1 audit, never as resume or execution authorization. Strong
identity evidence retains its recorded domain in the v2 audit.

Without GitHub credentials, `finalize-pr` provides a preview that performs no live
merge verification or lifecycle writes. Live finalization rechecks the reviewed
head and base before writing. TUI finalization leaves lifecycle Issues unchanged
when governance is not required; use explicit CLI lifecycle targets when needed.
Partial results identify confirmed comments, labels and closes. An unknown comment
result requires reconciliation before retrying.

Real execution is available only through the authenticated loopback Workflow Runner. Configure all
four values together: `OPENSLACK_WORKFLOW_RUNNER_CONTROL_ORIGIN`,
`OPENSLACK_WORKFLOW_RUNNER_CONTROL_WORKSPACE_ID`,
`OPENSLACK_WORKFLOW_RUNNER_CONTROL_BEARER_TOKEN`, and
`OPENSLACK_WORKFLOW_RUNNER_DESCRIPTOR_ROOT`. The origin must be exactly
`http://127.0.0.1:<port>` or `http://[::1]:<port>`; DNS names, userinfo, redirects, paths, query,
and fragments are rejected. The token is sent only in the loopback request and is never written to
the descriptor or RunStore. Missing or partial transport configuration fails before execution and
does not fall back to direct in-process execution.

| Command                                                                                                  | Purpose                                                                                 |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `openslack collaboration workflow list`                                                                  | List all available workflows (YAML templates and JS modules)                            |
| `openslack collaboration workflow show <name>`                                                           | Show detailed information about a workflow (phases, inputs, permissions, side effects)  |
| `openslack collaboration workflow validate <name>`                                                       | Validate a workflow template or JS module by name                                       |
| `openslack collaboration workflow preview <file>`                                                        | Preview a YAML workflow template without executing it                                   |
| `openslack collaboration workflow preview <file> --input key=value`                                      | Preview with template input values                                                      |
| `openslack collaboration workflow preview-js <name>`                                                     | Preview a JS workflow module in read-only mode                                          |
| `openslack collaboration workflow preview-js <name> --input key=value`                                   | Preview JS module with input values                                                     |
| `openslack collaboration workflow preview-js <name> --budget-tokens 10000`                               | Preview with custom token budget                                                        |
| `openslack collaboration workflow dry-run <name>`                                                        | Simulate workflow execution without real side effects                                   |
| `openslack collaboration workflow dry-run <name> --input key=value`                                      | Dry-run with input values                                                               |
| `openslack collaboration workflow dry-run <name> --budget-tokens 50000`                                  | Dry-run with custom token budget                                                        |
| `openslack collaboration workflow run <name>`                                                            | Execute a workflow with real side effects                                               |
| `openslack collaboration workflow run <name> --input key=value`                                          | Execute with input values                                                               |
| `openslack collaboration workflow run <name> --yes`                                                      | Skip the legacy prompt; exact v2 effect authorization remains required                  |
| `openslack collaboration workflow run <name> --agent-id <id>`                                            | Bind the submitted runner admission to the named actor                                  |
| `openslack collaboration workflow run <name> --budget-tokens 100000`                                     | Execute with custom token budget                                                        |
| `openslack collaboration workflow resume <runId>`                                                        | Resume a paused workflow run from its last checkpoint                                   |
| `openslack collaboration workflow resume <runId> --yes`                                                  | Resume without the legacy prompt; exact v2 effect authorization remains required        |
| `openslack collaboration workflow resume <runId> --agent-id <id>`                                        | Bind the resume admission to the named actor                                            |
| `openslack collaboration workflow approvals repair-security`                                             | Audit legacy Windows effect-authority ACLs without modifying them                       |
| `openslack collaboration workflow approvals repair-security --apply`                                     | Rebuild exact owner-plus-SYSTEM ACLs after complete canonical lineage validation        |
| `openslack collaboration workflow routes repair`                                                         | Audit explicit route capacity, quarantine, and provably terminal active receipts        |
| `openslack collaboration workflow routes repair --apply`                                                 | Move only evidence-backed terminal route receipts into closed replay history            |
| `openslack collaboration workflow start --prompt "..."`                                                  | Start the Dynamic Workflow path from a prompt by generating a previewable draft         |
| `openslack collaboration workflow start --pattern <pattern>`                                             | Start from a known orchestration pattern without executing                              |
| `openslack collaboration workflow start --saved <name>`                                                  | Show preview, dry-run, and run commands for a saved workflow                            |
| `openslack collaboration workflow patterns list`                                                         | List dynamic workflow orchestration patterns                                            |
| `openslack collaboration workflow patterns show <pattern>`                                               | Show a dynamic workflow pattern                                                         |
| `openslack collaboration workflow catalog list`                                                          | List workflow use-case catalog entries                                                  |
| `openslack collaboration workflow catalog show <id>`                                                     | Show when to use a catalog workflow and required evidence                               |
| `openslack collaboration workflow catalog preview <id>`                                                  | Preview the catalog phases and draft command without writing a draft                    |
| `openslack collaboration workflow generate --prompt "..."`                                               | Generate a safe dynamic workflow draft without running it                               |
| `openslack collaboration workflow generate --pattern fanout-synthesize --prompt "..."`                   | Generate a draft from a specific pattern                                                |
| `openslack collaboration workflow preview-draft <draftId>`                                               | Preview a generated draft's phases, budget, permissions, and side effects               |
| `openslack collaboration workflow draft create [--prompt <text>] [--template <id>] [--spec-file <path>]` | Create a revisioned WorkflowSpec v1 draft in local authoring storage                    |
| `openslack collaboration workflow draft get <draftId>`                                                   | Read a WorkflowSpec draft and its revision                                              |
| `openslack collaboration workflow draft update <draftId> --revision <n> --spec-file <path>`              | Replace the draft spec with optimistic revision checking                                |
| `openslack collaboration workflow draft validate <draftId>`                                              | Validate the graph, limits, capabilities, and derived policy                            |
| `openslack collaboration workflow draft preview <draftId>`                                               | Preview a validated WorkflowSpec without executing nodes                                |
| `openslack collaboration workflow draft dry-run <draftId> [--input <key=value>]`                         | Compile and dry-run a valid draft using registered read-only capabilities               |
| `openslack collaboration workflow draft publish <draftId> --revision <n>`                                | Atomically publish an untrusted compiled workflow definition                            |
| `openslack collaboration workflow runs list`                                                             | List recorded workflow runs                                                             |
| `openslack collaboration workflow runs show <runId>`                                                     | Show run-level phase evidence                                                           |
| `openslack collaboration workflow runs show <runId> --detail progress`                                   | Show run, phase, agent, transcript, and budget evidence                                 |
| `openslack collaboration workflow runs show <runId> --detail progress --format json`                     | Emit structured run progress evidence                                                   |
| `openslack collaboration workflow runs control <runId> --action pause`                                   | Record a workflow run control action                                                    |
| `openslack collaboration workflow config show`                                                           | Show project workflow policy                                                            |
| `openslack collaboration workflow config enable --ultracode`                                             | Enable workflows and ultracode draft triggers                                           |
| `openslack collaboration workflow config disable`                                                        | Disable workflow generation and execution                                               |
| `openslack collaboration workflow save <name> --to project`                                              | Save a reusable workflow to project workflow storage                                    |
| `openslack collaboration workflow save <name> --to claude-project`                                       | Save a reusable workflow to `.claude/workflows/` for Claude-compatible project sharing  |
| `openslack collaboration workflow save-run <runId> --to project`                                         | Save the workflow script associated with a recorded run                                 |
| `openslack collaboration workflow save-run <runId> --to project --evidence-source ts-local`              | Select historical metadata explicitly when local evidence copies conflict               |
| `openslack collaboration workflow export-skill <name> --out skills/<name>`                               | Export a workflow as a skill-style package                                              |
| `openslack collaboration workflow trust <name>`                                                          | View the current trust level for a workflow                                             |
| `openslack collaboration workflow trust <name> --level <level>`                                          | Set trust level (untrusted, trusted)                                                    |
| `openslack collaboration inspect <runId>`                                                                | Inspect a workflow run (HTML, JSON, or Markdown)                                        |
| `openslack collaboration inspect <runId> --format html`                                                  | Inspect with self-contained HTML artifact                                               |
| `openslack collaboration inspect <runId> --format json`                                                  | Inspect as structured JSON                                                              |
| `openslack collaboration inspect <runId> --format markdown`                                              | Inspect as Markdown (default)                                                           |
| `openslack collaboration inspect <runId> --out <file>`                                                   | Write output to file instead of stdout                                                  |
| `openslack collaboration inspect <runId> --no-run-output`                                                | Exclude run output section from report                                                  |
| `openslack collaboration inspect <runId> --no-log`                                                       | Exclude log entries from report                                                         |
| `openslack collaboration workflow runs repair-checkpoints <runId>`                                       | Diagnose checkpoint cache damage and report provable repairs without writing            |
| `openslack collaboration workflow runs repair-checkpoints <runId> --apply`                               | Preserve original files and rebuild a provable local cache after fresh authority checks |

| `openslack collaboration workflow runs reconcile-bindings <runId> [--binding-id <id>]` | Preview exact binding conclusions without business writes; requires recovery v2 |
| `openslack collaboration workflow runs reconcile-bindings <runId> --apply` | Save provable closures, report partial results, and pause only a fully reconciled inactive run |

Reconciliation requires schema 10 or a compatible newer schema and the same verified writable PostgreSQL as the source writer.
It never invents historical delivery or ACKs. Unknown outcomes remain blocked. Once the run is
paused, repair a diagnosed local cache explicitly if needed, then resume normally with a new
execution identity. `repair-checkpoints --apply` changes only local cache files and preserves
original bytes; it does not settle Go bindings or start execution. Retain schema 11 read metadata, schema 10 fences and
settlement evidence when rolling back to a compatible build.

### Workflow Discovery

`save-run` can recover the associated script from historical metadata containing a valid workflow
name. A recorded run ID must match the requested run; unrelated old fields are ignored. The command
uses normal workflow discovery and prints evidence provenance and diagnostics. Conflicting copies
require `--evidence-source ts-local` or `--evidence-source go`. Original run files remain unchanged.

List, show, and progress report unsafe paths, permission failures, corrupt or oversized local files,
and route conflicts using stable codes. Local metadata/status reads are bounded at 2 MiB and never
truncate evidence. Comparison copies remain historical evidence; use `runs inspect` to reconcile them.

Workflows are discovered from:

1. `.openslack/workflows/*.ts` -- project-local TypeScript workflows
2. `.openslack/workflows/*.js` -- project-local JavaScript workflows
3. `.claude/workflows/*.js` -- Anthropic-compatible workflows (legacy path)
4. `packages/workflows/src/builtins/` -- core workflows shipped with OpenSlack
5. `templates/workflows/*.yaml` -- YAML workflow templates

### Workflow Execution Modes

| Mode       | Description                                               | Side Effects                 |
| ---------- | --------------------------------------------------------- | ---------------------------- |
| `validate` | Static validation only; no execution                      | None                         |
| `preview`  | Read-only execution with agent calls                      | Read-only API calls only     |
| `dry-run`  | Simulated execution; side effects logged but not executed | Simulated                    |
| `execute`  | Full execution with real side effects                     | Real (requires confirmation) |

### Workflow Trust Levels

| Level       | Applies To                                       | Capabilities                                         |
| ----------- | ------------------------------------------------ | ---------------------------------------------------- |
| `untrusted` | Legacy Anthropic paths, unknown workflows        | Read-only agent and GitHub calls                     |
| `trusted`   | Project workflows explicitly trusted by operator | Declared permissions, side effects gated             |
| `core`      | Built-in workflows from `@openslack/workflows`   | Full API access (except hardcoded forbidden actions) |

### Workflow Examples

```bash
# List all available workflows
openslack collaboration workflow list

# Validate a workflow before running
openslack collaboration workflow validate test-scan

# Preview a JS workflow in read-only mode
openslack collaboration workflow preview-js test-scan --input scope=packages/kernel

# Dry-run to see what would happen
openslack collaboration workflow dry-run test-scan --budget-tokens 50000

# Execute with confirmation and agent identity
openslack collaboration workflow run test-scan --yes --agent-id claude

# Resume a paused run
openslack collaboration workflow resume run-abc123

# Inspect a completed or paused run as HTML
openslack collaboration inspect run-abc123 --format html --out report.html

# Set a workflow to trusted level
openslack collaboration workflow trust my-workflow --level trusted

# Generate a dynamic workflow draft for a broad task
openslack collaboration workflow generate --prompt "audit every API endpoint"

# Ask the operator to draft an ultracode workflow when enabled
openslack ask --effort ultracode "review all workflow governance gates"
```

Dynamic workflows are best for broad, long-running, fan-out, or independently
verified tasks. They usually spend more tokens than direct operator actions.
`ultracode` is a draft trigger only; it does not bypass side-effect manifests,
permission profiles, trust levels, PRMS gates, or human approval.

## Governance

| Command                                  | Purpose                                              |
| ---------------------------------------- | ---------------------------------------------------- |
| `openslack governance audit`             | Audit recent main commits for direct-push compliance |
| `openslack governance audit --count <n>` | Audit last N commits                                 |

The audit also verifies that merged PRs after #296 targeted `main`. It requires
authenticated `gh` access for merged-PR `baseRefName` evidence and fails closed
with `BASE_REF_EVIDENCE_UNAVAILABLE` when that evidence cannot be retrieved or
validated. GitHub rulesets apply per target branch, so PRMS and this audit remain
the backstops for a manually created PR aimed at an unprotected non-`main`
branch.

## Negentropy-Lab Integration

OpenSlack runs as a standalone workbench and can export a schema-pinned, external
`scenario-pack.extension` preview. The preview is fixed to L5, SHADOW, opt-in, and
projection-only. It never contains a writer handle or mutation route, and OpenSlack
never owns Negentropy-Lab `AuthorityState`.

| Capability                                      | Command                                                                              | Status |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ | ------ |
| Standalone check                                | `openslack status`                                                                   | Real   |
| Export unsigned preview                         | `openslack collaboration integration negentropy export-slot --format json`           | Real   |
| Diagnose schema/signature/receipt/live endpoint | `openslack collaboration integration negentropy doctor --format plain\|json`         | Real   |
| Show bounded integration state                  | `openslack collaboration integration negentropy status --format plain\|json`         | Real   |
| Inspect workflow evidence                       | `openslack collaboration workflow runs show <runId> --detail progress --format json` | Real   |
| Inspect workflow run bundle                     | `openslack collaboration inspect <runId> --format json`                              | Real   |
| Inspect PR evidence                             | `openslack pr status <n>` / `openslack pr doctor <n>`                                | Real   |
| Profile projection status                       | `openslack collaboration workflow profile-sync status`                               | Real   |

The preview is saved under
`.openslack.local/integrations/negentropy/slot-preview.json` with
`readiness: NOT_REGISTERABLE`. Optional endpoint configuration belongs in
`.openslack/integrations/negentropy.yaml`; signatures and registration responses
are supplied externally under `.openslack.local/integrations/negentropy/`.
OpenSlack validates signature structure and artifact binding but does not read or
generate a private key. The only states are `UNSIGNED_PREVIEW`,
`SIGNATURE_ATTACHED_UNVERIFIED`, and `VERIFIED_BY_NEGENTROPY`. The final state
requires a completed Negentropy receipt and matching live HTTPS contribution and
diagnostics; OpenSlack cannot claim activation or switch the contribution to
ENFORCE.
