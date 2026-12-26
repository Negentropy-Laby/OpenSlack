---
schema: openslack.document.v1
id: architecture-workflow-runtime
status: In Review
authority: canonical
audience:
  - contributors
owner: architecture
updated: 2026-11-23
sources:
  - docs/reference/document-path-migration-v1.yaml
---

# Workflow Runtime — Technical Design

## Overview

This document specifies the internal architecture of the `@openslack/workflows`
package: the runtime engine that loads and validates workflow modules and executes
their JavaScript adapters only inside the sealed Go-authority runner-v2 boundary.
Go Workflow Control owns the durable workflow record. Ordinary TypeScript callers
have read-only inspection and historical export, not a RunStore mutation capability.

## WorkflowSpec v1 authoring

`WorkflowSpec` v1 is the closed typed graph IR described in
[the WorkflowSpec contract](../contracts/workflow-spec.md). The runtime adds `ctx.runSpec` and
`ctx.previewSpec`, plus a capability-only `ctx.tool` boundary. Drafts are local data under
`.openslack.local/workflows/authoring/`; validation derives permissions, effects, risk, and trust
requirement from the closed capability registry instead of accepting caller policy.

Compilation emits a deterministic self-contained module whose `meta.workflowSpec` embeds the spec,
capability-catalog, compiler, and definition-lock digests. The generated module calls the existing
runtime only through `ctx.previewSpec` and `ctx.runSpec`; it contains no imports, eval, process
access, or user JavaScript. Execution remains on the existing runner-v2, sealed-worker, budget,
permission, effect-approval, checkpoint, and resume chain. Initial registered capabilities are
read-only and publishing never grants workflow trust.

## Control receipt v1 validation

Standalone v1 receipt validation now enforces the control kind's companion
sequence: `event_receipt` requires `3`; `budget_authorization`,
`effect_authorization`, `resume_offer`, and `cancel_request` require `4`.
For example, an otherwise valid `event_receipt` with `companionSequence: 4`
previously passed standalone validation and now fails with
`WORKFLOW_RUNNER_AUTHORITY_BINDING_SEQUENCE_CONFLICT`. The same receipt with
sequence `3` remains valid. First-party producers and stage-context validation
already followed this rule.

This narrows the accepted v1 inputs for third-party standalone consumers; it is
not full backward compatibility. Consumers must update their receipt construction
and standalone validation together. There is no new wire version or permissive
mode, and persisted messages and ACKs are not rewritten. The non-generated
`control-sequences.json` rule table drives the TS, Go, and schema projections;
independent tests retain the reviewed five-kind matrix.

The original 30-row sequence corpus contains 15 existing boundary rejections,
five valid controls, and ten kind/sequence rejections. Additional multi-fault
cases check error precedence. The decision-ordering golden keeps a legal
sequence and matching message digest so that its revision mismatch reaches the
cross-record ordering check.

Historical budget golden identifiers retain their original meaning:
`budget:previous-manifest` fixes the original accepted manifest. `ORIGINAL`
never changes during rotation; `PREVIOUS` denotes the immediately preceding
manifest. Historical fixtures use `ORIGINAL` rather than following rotation.

## Package Structure

```
packages/workflows/
  src/
    index.ts                  # Public API exports
    types.ts                  # TypeScript interfaces and type aliases
    loader.ts                 # Workflow file loading and format detection
    manifest.ts               # Manifest parsing, validation, hashing
    runtime.ts                # WorkflowRuntime implementation
    agent-shim.ts             # Agent subtask wrapper with schema validation
    parallel-runner.ts        # Concurrent execution with budget tracking
    pipeline-runner.ts        # Bounded-concurrency item pipeline with per-item checkpoints
    cache.ts                  # Cache key computation and lookup
    run-store.ts              # Internal read-only and Go recovery-projection storage
    workflow-run-projection.ts # Bounded read-only projection opener
    execute.ts                # Dry-run plus sealed Go-authority v2 execution adapters
    resume.ts                 # Read-only resume checks and cached-result replay helpers
    anthropic-compat.ts       # Compatibility shim for Anthropic-format workflows
    permission-checker.ts     # Permission validation and gating
    html-renderer.ts          # Self-contained HTML artifact generation
    __tests__/
      loader.test.ts
      manifest.test.ts
      runtime.test.ts
      cache.test.ts
      run-store.test.ts
      resume.test.ts
      permission-checker.test.ts
      anthropic-compat.test.ts
```

## Type Definitions (`types.ts`)

```typescript
import type { JSONSchema7 } from 'json-schema';

// ── Manifest ──────────────────────────────────────────────────────────────────

export interface WorkflowPhase {
  title: string;
  detail: string;
}

export interface WorkflowInput {
  type: 'string' | 'number' | 'boolean';
  default?: unknown;
  description: string;
}

export interface WorkflowPermissions {
  github?: string[];
  git?: string[];
  filesystem?: string[];
  openslack?: string[];
}

export interface WorkflowMeta {
  name: string;
  version?: string;
  description: string;
  whenToUse?: string;
  phases: WorkflowPhase[];
  inputs?: Record<string, WorkflowInput>;
  permissions?: WorkflowPermissions;
  sideEffects?: string[];
  forbidden?: string[];
  risk?: 'low' | 'medium' | 'high';
}

// ── Runtime ───────────────────────────────────────────────────────────────────

export interface BudgetState {
  tokensUsed: number;
  tokensRemaining: number | null; // null = unlimited
  costUsd: number;
  agentCalls: number;
}

export interface AgentOptions {
  label: string;
  phase: string;
  schema?: JSONSchema7;
  isolation?: 'none' | 'worktree';
  budget?: { tokens: number };
}

export interface ParallelOptions {
  concurrency?: number;
}

export interface PhaseCheckpoint {
  phase: string;
  timestamp: string;
  status: 'completed' | 'failed' | 'skipped';
  result?: unknown;
  cacheKey?: string;
}

export interface RunStatus {
  runId: string;
  workflowName: string;
  mode: ExecutionMode;
  status: 'running' | 'paused' | 'completed' | 'failed';
  startedAt: string;
  updatedAt: string;
  currentPhase?: string;
  phases: PhaseCheckpoint[];
  args: Record<string, unknown>;
}

export type ExecutionMode = 'validate' | 'preview' | 'dry-run' | 'execute';

// ── PRMS ──────────────────────────────────────────────────────────────────────

export interface PrmsDoctorBlocker {
  gate: string;
  reason: string;
  zone?: 'green' | 'yellow' | 'red';
  owner?: string;
}

export interface PrmsDoctorResult {
  status: 'READY_TO_MERGE' | 'BLOCKED' | 'ERROR';
  blockers: PrmsDoctorBlocker[];
  zone: 'green' | 'yellow' | 'red';
  why: string;
  next: string;
  gates: Record<string, { passed: boolean; detail: string }>;
}

export interface WorkflowRuntime {
  readonly runId: string;
  readonly mode: ExecutionMode;
  readonly budget: BudgetState;
  readonly args: Record<string, unknown>;

  phase(name: string): void;
  log(message: string): void;
  agent<T>(prompt: string, options: AgentOptions): Promise<T>;
  parallel<T>(tasks: Array<() => Promise<T>>, options?: ParallelOptions): Promise<T[]>;
  pipeline<T, R>(items: T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]>;
  workflow(name: string, args?: Record<string, unknown>): Promise<unknown>;

  openslack: {
    task: {
      createPreview(issueData: unknown): Promise<unknown>;
      createIssue(issueData: unknown): Promise<{ issueUrl: string; issueNumber: number }>;
      checkout(
        issueNumber: number,
        agentId: string,
      ): Promise<{ worktreePath: string; branchName: string }>;
      sync(issueNumber: number): Promise<{ pushed: boolean; prUrl?: string }>;
    };
    prms: {
      classify(paths: string[]): Promise<{ green: string[]; yellow: string[]; red: string[] }>;
      doctor(prNumber: number): Promise<PrmsDoctorResult>;
      queue(): Promise<Array<{ prNumber: number; title: string; status: string }>>;
      requestMerge(prNumber: number): Promise<{ merged: boolean; prmsStatus: string }>;
    };
    collaboration: {
      recordEvent(event: unknown): Promise<void>;
      createHandoff(details: unknown): Promise<unknown>;
      recordDecision(details: unknown): Promise<unknown>;
    };
    governance: {
      audit(action: string, details?: unknown): Promise<void>;
    };
  };
}

// ── Results ───────────────────────────────────────────────────────────────────

export interface PreviewResult {
  preview: true;
  findings?: unknown[];
  triaged?: unknown[];
  [key: string]: unknown;
}

export interface RunResult {
  status: string;
  [key: string]: unknown;
}

// ── Workflow Module ───────────────────────────────────────────────────────────

export interface OpenSlackWorkflow {
  meta: WorkflowMeta;
  preview?: (ctx: WorkflowRuntime, args: Record<string, unknown>) => Promise<PreviewResult>;
  run?: (ctx: WorkflowRuntime, args: Record<string, unknown>) => Promise<RunResult>;
}
```

## Loader (`loader.ts`)

The loader discovers workflow files and detects their format.

### Discovery Paths

1. `.openslack/workflows/*.ts` — project-local workflows
2. `.openslack/workflows/*.js` — project-local workflows (JS)
3. `.claude/workflows/*.js` — Anthropic-compatible workflows (legacy path)
4. `packages/workflows/src/builtins/` — core workflows shipped with OpenSlack

### Format Detection

```typescript
type WorkflowFormat = 'openslack-native' | 'anthropic-compatible' | 'invalid';

function detectFormat(module: Record<string, unknown>): WorkflowFormat {
  const hasMeta = typeof module.meta === 'object' && module.meta !== null;
  const hasPreview = typeof module.preview === 'function';
  const hasRun = typeof module.run === 'function';

  if (hasMeta && (hasPreview || hasRun)) return 'openslack-native';
  if (hasMeta) return 'anthropic-compatible';
  return 'invalid';
}
```

### Loading Flow

```
1. Resolve workflow name to file path
2. Compute file hash (SHA-256 of file contents)
3. Static analysis pass (no execution):
   a. Parse the file as source text (AST or regex extraction)
   b. Extract the `export const meta = { ... }` literal
   c. Verify meta is a pure object literal: no function calls, no computed
      property names, no references to external variables, only JSON-serializable
      values. Applies to both Anthropic-compatible and OpenSlack-native formats.
   d. Parse and validate the extracted manifest against schema rules
4. If static analysis fails (meta is not a pure literal, uses computed keys,
   references external scope, etc.): reject with clear error. Do NOT fall back
   to executing the module to extract meta.
5. Import module (only after static analysis passes)
6. Detect format (openslack-native vs anthropic-compatible)
7. If openslack-native: use directly
8. If anthropic-compatible: wrap with anthropicCompatRunner()
9. Return WorkflowModule with meta, preview, run, format, hash
```

The key invariant: **meta is extracted and validated before any module code
executes.** This prevents a malicious workflow body from running during the
meta extraction phase.

### Nesting Depth Limit

When `ctx.workflow()` is called to nest a child workflow, the runtime checks
nesting depth:

```typescript
const MAX_NESTING_DEPTH = 1;

function assertNestingDepth(currentDepth: number): void {
  if (currentDepth >= MAX_NESTING_DEPTH) {
    throw new Error(
      `Workflow nesting depth limit (${MAX_NESTING_DEPTH}) exceeded. ` +
        'Child workflows cannot call ctx.workflow() again.',
    );
  }
}
```

The nesting depth is tracked in the runtime context and inherited by child
workflows. A child workflow at depth 1 cannot call `ctx.workflow()` again.

## Manifest Parser (`manifest.ts`)

### Validation Rules

| Field         | Required                           | Validation                                              |
| ------------- | ---------------------------------- | ------------------------------------------------------- |
| `name`        | Yes                                | Non-empty string, matches `/^[a-z][a-z0-9-]*$/`         |
| `version`     | No                                 | Semver string if present                                |
| `description` | Yes                                | Non-empty string                                        |
| `phases`      | Yes                                | Array of `{ title, detail }`, at least 1 phase          |
| `permissions` | No (but required for execute mode) | Object with string array values                         |
| `sideEffects` | No                                 | Array of strings matching `*.scope.action` pattern      |
| `forbidden`   | No                                 | Array of strings, validated against hardcoded blocklist |
| `risk`        | No                                 | One of `low`, `medium`, `high`                          |

### Hash Computation

```typescript
function computeManifestHash(meta: WorkflowMeta): string {
  const canonical = JSON.stringify(meta, Object.keys(meta).sort());
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}
```

Used for cache key generation and integrity checks during resume.

## Runtime Engine (`runtime.ts`)

### Constructor

```typescript
function createRuntime(options: {
  runId: string;
  mode: ExecutionMode;
  manifest: WorkflowMeta;
  runStore: RunStore;
  budget?: { tokens: number; costUsd: number };
  permissions?: WorkflowPermissions;
}): WorkflowRuntime;
```

### Phase Tracking

```typescript
phase(name: string): void {
  // 1. Validate name exists in manifest.phases
  const phaseDef = this.manifest.phases.find(p => p.title === name)
  if (!phaseDef) throw new Error(`Unknown phase: ${name}`)

  // 2. Check sequential ordering (phases must execute in declared order)
  const phaseIndex = this.manifest.phases.indexOf(phaseDef)
  if (phaseIndex < this.currentPhaseIndex) {
    throw new Error(`Phase "${name}" already completed`)
  }

  // 3. Update state
  this.currentPhase = name
  this.currentPhaseIndex = phaseIndex

  // 4. Emit progress event
  this.emit('phase', { phase: name, index: phaseIndex, total: this.manifest.phases.length })

  // 5. Checkpoint
  this.runStore.savePhaseStatus(this.runId, name, 'running')
}
```

### Agent Shim

```typescript
async agent<T>(prompt: string, options: AgentOptions): Promise<T> {
  // 1. Permission check
  this.permissionChecker.assertAllowed('agent', options)

  // 2. Budget check
  if (this.budget.tokensRemaining !== null && this.budget.tokensRemaining <= 0) {
    throw new Error('Budget exhausted')
  }

  // 3. Mode-specific behavior
  if (this.mode === 'validate') {
    throw new Error('Agent calls not allowed in validate mode')
  }

  // 4. Check cache
  const cacheKey = computeCacheKey(this.manifestHash, options.phase, options.label, prompt, options)
  const cached = await this.runStore.loadAgentResult(this.runId, cacheKey)
  if (cached) return cached as T

  // 5. Launch agent subtask
  const result = await this.launchAgentSubtask<T>(prompt, options)

  // 6. Schema validation
  if (options.schema) {
    const valid = validateSchema(result, options.schema)
    if (!valid) {
      // Record failure but don't throw — let caller decide
      this.log(`Schema validation failed for ${options.label}`)
      // For standalone calls, the error propagates
      // For fan-out items (parallel/pipeline), caller handles null
      throw new SchemaValidationError(options.label, violations)
    }
  }

  // 7. Cache result
  await this.runStore.saveAgentResult(this.runId, cacheKey, result)

  // 8. Update budget
  this.budget.tokensUsed += result.tokenUsage || 0
  this.budget.agentCalls += 1

  return result
}
```

### Parallel Runner

```typescript
async parallel<T>(
  tasks: Array<() => Promise<T>>,
  options?: ParallelOptions,
): Promise<T[]> {
  const concurrency = options?.concurrency || Infinity

  // Budget partition: divide remaining budget across tasks
  const perTaskBudget = this.budget.tokensRemaining !== null
    ? Math.floor(this.budget.tokensRemaining / tasks.length)
    : null

  // Execute with concurrency limit
  const results: T[] = []
  const executing: Promise<void>[] = []

  for (const [index, task] of tasks.entries()) {
    const promise = task().then(result => {
      results[index] = result
    })

    executing.push(promise)

    if (executing.length >= concurrency) {
      await Promise.race(executing)
      // Remove completed promises
      executing.splice(0, executing.length, ...executing.filter(p => p !== /* settled */))
    }
  }

  await Promise.all(executing)
  return results
}
```

### Pipeline Runner

```typescript
interface PipelineOptions {
  concurrency?: number  // default: 4; set to 1 for sequential MVP fallback
}

async pipeline<T, R>(
  items: T[],
  fn: (item: T, index: number) => Promise<R>,
  options?: PipelineOptions,
): Promise<R[]> {
  const concurrency = options?.concurrency ?? 4
  const results: (R | null)[] = new Array(items.length)
  const inFlight: Promise<void>[] = []
  let nextIndex = 0

  // Phase 1: replay cached items
  for (let i = 0; i < items.length; i++) {
    const cachedKey = computeItemCacheKey(this.runId, this.currentPhase, i)
    const cached = await this.runStore.loadPipelineItem(this.runId, cachedKey)
    if (cached) {
      results[i] = cached as R
      nextIndex = i + 1
    } else {
      break  // cached items must be contiguous from start
    }
  }

  // Phase 2: execute remaining items with bounded concurrency
  const launchItem = (index: number): Promise<void> =>
    fn(items[index], index)
      .then(result => {
        results[index] = result
        const cachedKey = computeItemCacheKey(this.runId, this.currentPhase, index)
        return this.runStore.savePipelineItem(this.runId, cachedKey, result)
      })
      .catch(err => {
        // Schema failure or other error: record as null
        results[index] = null
        this.log(`Pipeline item ${index} failed: ${err.message}`)
      })

  while (nextIndex < items.length || inFlight.length > 0) {
    // Fill up to concurrency limit
    while (inFlight.length < concurrency && nextIndex < items.length) {
      inFlight.push(launchItem(nextIndex))
      nextIndex++
    }

    if (inFlight.length > 0) {
      await Promise.race(inFlight)
      // Remove settled promises
      for (let j = inFlight.length - 1; j >= 0; j--) {
        // Settled promises are safe to remove (result captured by .then)
      }
    }
  }

  return results as R[]
}
```

## Cache System (`cache.ts`)

### Cache Key Computation

```typescript
function computeCacheKey(
  manifestHash: string,
  phase: string,
  label: string,
  prompt: string,
  opts: AgentOptions,
): string {
  const parts = [manifestHash, phase, label, hashString(prompt), hashString(JSON.stringify(opts))];
  return parts.join(':');
}
```

### Cache Storage

Cache entries are stored as JSON files in the run directory:

```
runs/<runId>/agents/<cacheKey>.json
```

Each entry contains:

```typescript
interface CacheEntry {
  key: string;
  timestamp: string;
  result: unknown;
  tokenUsage?: number;
  schemaVersion: string; // For migration support
}
```

## Run Store (`run-store.ts`)

The layout and transitions below document the frozen v1 local-state format. GS9-I preserves those
bytes and readers but removes the public full writer and public writer-shaped projection factory.
Ordinary composition uses `openWorkflowRunReadOnly`; the remaining mutation-capable store is
internal to the sealed Go recovery-projection path and requires Go authority binding.

### Directory Structure

```
.openslack.local/workflows/
  runs/
    <runId>/
      meta.json            # Run metadata
      status.json          # Current status, phase index
      phases/
        <phaseName>.json   # Phase result and checkpoint
      agents/
        <cacheKey>.json    # Agent call result cache
      pipeline/
        <phaseName>/
          <index>.json     # Pipeline item checkpoint
      log.jsonl            # Structured log entries
      output.json          # Final workflow output (on completion)
```

### Status Transitions

```
running → paused    (interrupted, resumable)
running → completed (successful finish)
running → failed    (unrecoverable error)
paused  → running   (resumed)
```

### Log Format

Each log entry is a JSONL line:

```json
{
  "ts": "2026-05-28T12:34:56.789Z",
  "phase": "Scan",
  "message": "Raw findings: 15",
  "runId": "run-abc123"
}
```

## Resume Logic (`resume.ts`)

Current resume uses the immutable Go route and authenticated Workflow Control authority,
then submits a sealed runner-v2 descriptor. TypeScript-owned or unrouted historical records
remain inspectable and exportable but cannot execute.

### Resume Flow

1. Resolve the route and check resumable state. Validate receipt, Go ownership, run and workspace
   once into an opaque context before loading code; the context retains its own canonical receipt.
2. Load the workflow and retain an owned source snapshot. Reject modules without an execution function.
3. Consume that context to compare workflow name/version before hashing, then source and manifest.
   The context proves process-local ownership of a validated copy, not receipt authenticity.
   The source/manifest comparison against the anchored route supplies the identity check.
4. Verify the persisted executable identity and load the completed checkpoint prefix.
5. The CLI reads source again after confirmation. The client compares those fresh bytes
   with loader evidence and rejects drift before authority or descriptor writes.
   Other callers must acquire fresh source evidence at their own confirmation boundary;
   the execution client does not perform this CLI disk read on their behalf.
6. The execution client revalidates the immutable route and authenticated head and submits v2.
7. The sealed worker independently verifies source before and after import, then validates
   persisted arguments, budget and checkpoint bindings before resuming execution.

### Source Identity And Recovery

Raw file SHA-256, domain-separated runner-v2 source SHA-256 and manifest SHA-256 are
three distinct identities. A loaded module retains its raw `hash`; Go execution carries
an explicit verified v2 identity. The historical on-disk `manifestHash` field stores an
executable identity, not the runner descriptor's separate manifest digest.

An older Go projection containing raw SHA-256 can resume only when it matches the exact
source snapshot and that snapshot's v2 source and manifest match the original route.
Authority, input, budget and checkpoint checks still apply. This compatibility read does
not rewrite metadata, convert ownership or migrate records. Weak, missing or unmatched
identity evidence cannot authorize automatic recovery.

Recovery reports distinguish missing or terminal runs, invalid evidence, run/workspace/
workflow/version mismatches, loader/source disagreement, source drift, manifest drift and
unverified historical identity. Use `openslack collaboration workflow runs inspect <runId>`
to inspect evidence. Restore the exact original workflow or follow the applicable governed
recovery/export procedure; there is no force-resume override for changed source.

The routing policy expiry limits initial route selection. An existing immutable route
retains its selection-time evidence after that policy expires; each new execution descriptor
and lease must still satisfy its own expiry checks.

### Source Evidence Boundaries

File loading returns an owned snapshot. CLI/TUI submission and Go resume reject missing
loader snapshots; unsupported embedded builtins cannot be made eligible by hashing an
unrelated file. Snapshot construction is internal, but hiding the constructor is not an
authentication guarantee. The worker and authority still verify their independent anchors.

`checkResumeEligibility` returns `eligible` for state-only preflight. It does not expose
`canResume` or assert a manifest match. Identity-verified resume and the final authority/CAS
checks remain separate requirements. The client retains caller byte/manifest copies before
its first asynchronous lookup; worker pre/post-import validation remains independent.

`createWorkflowResumePreflight(store, runId)` owns one read-only state/metadata observation.
Its `check(identity)` and `prepare(identity)` closures cannot be rebound to another store or
run; returned metadata/status values are copies. They are diagnostic preparation, not an
authorization ticket. Ordinary `checkResumable`/`prepareResume` calls create new observations.
The CLI reuses one observation before confirmation; the execution client still reads the
latest authenticated authority and rejects state/revision drift after that wait.

Loaded-file frontends require loader snapshots. Internal client/descriptor APIs accepting
raw bytes may construct owned snapshots because they independently check route/descriptor
anchors; that construction does not prove an imported module matches those bytes.

Client evidence failures map to control input errors for new runs and recovery-required
errors for existing runs, retaining the typed cause and hash summary. Worker source failures
before lease acceptance retain the frozen `unsupported` rejection; post-lease fatal failures
use bounded reason/domain/digest stderr diagnostics and reconciliation. No wire vocabulary
or authority protocol is extended.

Snapshot verification classifies missing/unrecognized evidence, source drift, manifest
drift and loader/source mismatch with `WORKFLOW_SOURCE_EVIDENCE_INVALID` and a reason code.
File-loader static/runtime manifest validation uses `MANIFEST_INVALID`; divergence of a
valid runtime manifest from its static snapshot uses `MANIFEST_DRIFT`. Arbitrary module
execution exceptions are not relabeled as drift.
Comparison summaries contain hashes only, never workflow source. Manifest-only verification
checks the owned snapshot without copying its source back into a self-comparison.

`checkResumable` and `prepareResume` require the opaque `WorkflowResumeIdentity` returned
by `bindGoWorkflowResumeIdentity`. A plain loaded module, copied object, forced type cast,
or identity bound to another run cannot establish resumability. This process-local binding
does not authenticate a remote receipt or replace final authority checks.

Resume results expose one `storedIdentity` and one `currentIdentity`, each containing
`digest`, `domain`, and `provenance` (`recorded`, `inferred`, or `unknown`). Unknown legacy
domains are not labeled raw. Identity failures from `prepareResume` preserve these objects
in their comparison evidence. Source/manifest binding errors retain their typed comparison
summaries for their distinct hash domains.

New Go projections persist `manifestHashDomain: openslack.workflow-runner.workflow-source.v2`.
Tagged records compare within their declared domain; there is no cross-domain fallback.
Untagged historical raw/v2 records remain read-only compatible only with anchored source
evidence. Reads do not add domain fields. Older readers may reject the new optional field;
rollback must retain a domain-aware reader, never strip metadata to fake compatibility.

New run audit publications use `openslack.workflow_run.v2` with one `workflow_identity`
object (digest, domain, provenance); v1 records remain supported as historical evidence.
Historical `audit-run` reads persisted run metadata without locating or importing the
current Workflow file. Untagged records without an independent domain anchor remain
`unknown`; malformed evidence cannot be published. Existing historical Go export
restrictions are unchanged. TUI finalization uses the repository artifact gate and a
live merged-PR check, updates only the gate-bound governance issue, and does not close
unbound proposal/review/phase issues merely because their Workflow name was supplied.
The shared lifecycle publisher verifies live `merged === true` before any issue write.
Governance publication also requires repository evidence and matching reviewed head/base;
lookup failure or drift rejects the entire write batch. CLI explicitly selected lifecycle
targets remain supported. Dry-run results carry `dryRun: true` and both frontends report
preview, not successful merge verification or lifecycle completion.

## Anthropic Compatibility Shim (`anthropic-compat.ts`)

### Ambient Global Injection

> **Security note:** The `new AsyncFunction()` approach shown below is a
> **illustrative sketch** of the desired API surface. A production
> implementation must NOT use `AsyncFunction` or `eval` to execute arbitrary
> JS from workflow files. The real implementation must:
>
> 1. Complete static analysis of the file before any execution (see Loading Flow)
> 2. Run the workflow body inside a sandboxed execution context (e.g., a
>    dedicated worker thread with restricted globals, or a VM module with
>    a frozen sandbox object)
> 3. Never pass unsanitized file contents to code evaluation primitives
>
> The sketch below shows only the API shape, not the execution mechanism.

```typescript
// ILLUSTRATIVE API shape only. Real implementation uses sandboxed execution.
function anthropicCompatRunner(moduleBody: string, runtime: WorkflowRuntime): Promise<unknown> {
  // The sandbox object defines the ambient globals available to the workflow.
  // In production, this is passed to a sandboxed execution context, not to
  // new AsyncFunction().
  const sandbox = {
    args: runtime.args,
    phase: (name: string) => runtime.phase(name),
    log: (msg: string) => runtime.log(msg),
    parallel: <T>(tasks: Array<() => Promise<T>>) => runtime.parallel(tasks),
    pipeline: <T, R>(items: T[], fn: (item: T, idx: number) => Promise<R>) =>
      runtime.pipeline(items, fn),
    agent: <T>(prompt: string, opts: unknown) => runtime.agent<T>(prompt, opts as AgentOptions),
    budget: runtime.budget,
    workflow: (name: string, args?: Record<string, unknown>) => runtime.workflow(name, args),
  };

  // Production: execute in sandboxed context with restricted globals
  // Unsafe sketch: wrapping the body in an async function is NOT production-safe.
  throw new Error('anthropicCompatRunner: must use sandboxed execution, not AsyncFunction');
}
```

### Limitations

The compatibility shim does NOT provide:

- Permission enforcement (Anthropic format has no permission declarations)
- Preview/dry-run separation (Anthropic format has no mode separation)
- Schema validation for `risk_zone` (must be added by the runtime)

For these reasons, Anthropic-compatible workflows run at `untrusted` trust level
by default. The operator must explicitly upgrade trust.

## Permission Checker (`permission-checker.ts`)

### Hardcoded Forbidden Actions

```typescript
const ALWAYS_FORBIDDEN = new Set([
  'github.pr.approve',
  'github.pr.merge',
  'ruleset.bypass',
  'secrets.read',
  'kernel.constitution.write',
]);
```

### Permission Resolution

```typescript
function resolvePermissions(
  declared: WorkflowPermissions,
  granted: WorkflowPermissions,
  trustLevel: 'untrusted' | 'trusted' | 'core',
): Set<string> {
  if (trustLevel === 'untrusted') {
    // Untrusted workflows get read-only access only
    return new Set(['github.issues.read', 'github.prs.read']);
  }

  // Intersect declared with granted
  const allowed = new Set<string>();
  for (const category of Object.keys(declared)) {
    const declaredActions = declared[category] || [];
    const grantedActions = granted[category] || [];
    for (const action of declaredActions) {
      const key = `${category}.${action}`;
      if (!ALWAYS_FORBIDDEN.has(key) && grantedActions.includes(action)) {
        allowed.add(key);
      }
    }
  }
  return allowed;
}
```

### Nested Workflow Permission Intersection

```typescript
function intersectPermissions(parent: Set<string>, child: Set<string>): Set<string> {
  const result = new Set<string>();
  for (const perm of child) {
    if (parent.has(perm) && !ALWAYS_FORBIDDEN.has(perm)) {
      result.add(perm);
    }
  }
  return result;
}
```

## HTML Renderer (`html-renderer.ts`)

### Generation

```typescript
function renderHtmlArtifact(
  run: RunStatus,
  options: {
    findings?: unknown[];
    triaged?: unknown[];
    issues?: Array<{ url: string; title: string }>;
    validation?: Record<string, 'pass' | 'fail'>;
    prUrl?: string;
    auditLog?: Array<{ ts: string; phase: string; message: string }>;
  },
): string;
```

### CSP Policy

```html
<meta
  http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
/>
```

### Structure

- Summary header with workflow name, run ID, status, duration
- Phase timeline with expand/collapse
- Findings table with sort by severity
- Triage section with priority badges
- Issues section with links
- Validation results table
- PR section with link and metadata
- Audit log with timestamps
- Permissions summary

All CSS and JS are inline. No external resources. No network requests.

## Integration Points

### GS8 Workflow Runner process boundary

The frozen `openslack.workflow_runner.v1` contract defines a future JSONL child-process boundary
between a Go scheduler and the existing TypeScript runner. Go may own only runner jobs, attempts,
leases/fencing, cancel requests, and durable protocol receipts. TypeScript continues to load and
execute JavaScript, call agents, enforce permissions, decide or execute effects, and own RunStore,
checkpoint, resume, approval, and budget state through GS8.

GS8-A provides the immutable schemas, validators, exact-byte vectors, and importable Go mirror.
GS8-B implements a separate, explicit runner-server with PostgreSQL job/attempt/lease/fence/cancel
and receipt ownership. It launches only an externally hash-anchored, closed worker bundle containing
one copied Node executable, one self-contained JavaScript entrypoint, and the exact manifest under
the platform process-tree supervisor. The worker resolves a hash-bound descriptor from an
owner-only store, rejects workflow sources with runtime imports, revalidates the source immediately
before import, and starts JavaScript only after the durable `lease_accept` receipt. This source
closure is specific to the GS8 worker and does not change the legacy CLI loader. See
[`../contracts/workflow-runner.md`](../contracts/workflow-runner.md).

GS8-B remains off by default and does not change the CLI `run` or `resume` paths. Go cannot select
or receive an arbitrary workflow command, module path, raw argument, URL, prompt, or credential and
does not embed another JavaScript runtime. TypeScript continues to own RunStore, checkpoint,
resume, approval, effect execution, agent/provider calls, and budget state until GS9.

### GS9-A Workflow Control authority contract

GS9-A freezes the future authority record under
`packages/workflows/contracts/workflow-control-authority/v2/` and mirrors it in the pure Go
`authoritycontract` package. It keeps run revision/CAS separate from GS8 attempt/lease/fencing,
keeps legacy run-gate and workflow-effect approval v2 separate, defines the durable receipt as the
checkpoint commit point, and freezes resume generation plus cumulative budget decimal/rounding
rules. It also freezes an 18-kind `openslack.workflow_runner.v2` vocabulary with 12 retained v1
kinds and six additions without changing v1 bytes. The immutable authority epoch may select a
writer only before a future record is created.

The six added v2 kinds are `checkpoint_commit`, `budget_reserve_request`, `budget_usage_report`,
`budget_authorization`, `effect_authorization`, and `resume_offer`. Durable budget quantities are
canonical non-negative decimal strings within signed 64-bit `BIGINT`; money uses integer
`nano_usd`, scale 9, and `half_up_nonnegative` conversion. The schemas and vectors freeze these
rules plus the v2 `hello` / `hello_ack` negotiation contract, but GS9-A does not negotiate,
deliver, or apply them to a running workflow.

This is contract-only `LOCAL_PASS`: existing CLI/TUI/MCP paths and every current or new workflow
record remain TypeScript-authoritative. There is no Go Workflow Control PostgreSQL authority,
active route, user-visible read cutover, v2 runtime negotiation/delivery, checkpoint/resume runtime,
approval/effect execution, budget enforcement, canary, or rollback in GS9-A. Organization Graph is
unrelated to this boundary.

### GS9-B default-off authority spine

GS9-B adds a third, isolated PostgreSQL namespace for qualification-only Workflow run heads. Its
six tables own immutable epoch registration, run revision/state/phase/resume CAS, append-only
transition events and exact receipts, same-transaction outbox records, and unresolved
reconciliation evidence. They do not modify or reuse the GS8 runner job/attempt/lease/fence
tables, and they do not persist checkpoint, approval, effect, or budget subdomains.

The `/authority-server` binary exposes mutation routes only in the closed
`local-qualification-v1` mode with fixed workspace, caller, epoch, build, bearer, and loopback
binding. Production defaults remain unregistered and `acceptNewRecords: false`; the image still
starts the observational `/server`. Same-key/same-fingerprint requests return the original receipt
bytes, while stale CAS, route drift, invalid transitions, and fingerprint conflicts return 409.
Unknown commit evidence never advances the run head and a double-unknown outcome fails closed.

This batch does not connect the TypeScript RunStore, JavaScript runner, CLI/TUI/MCP, or MCP client to
Go. It does not negotiate runner protocol v2 or implement checkpoint/resume, approval/effect,
budget, canary routing, rollback, migration, or writer retirement. The evidence ceiling is
`GS9-B LOCAL_PASS / Go authority NOT_CLAIMED` after the reviewed real-PostgreSQL race, restart,
atomicity, migration, OpenAPI, and default-off image gates pass.

### GS9-C checkpoint and resume shadow

GS9-C introduces an explicit awaited `ctx.checkpoint.commit()` for evidence recorded after phase
work. The existing `ctx.phase()` remains a synchronous phase-entry marker for compatibility and
cannot be used as a durable commit claim. The TypeScript `RunStore` persists bounded artifact bytes
and a canonical checkpoint-control head before journaling a hash-only observation.

The control head owns revision, resume generation, source sequence, checkpoint prefix, immutable
workflow/manifest/input identity, and the current runner binding. Resume is allowed only with the
opaque binding minted by `WorkflowRunnerSession` after an advancing lease receipt; public callers
cannot manufacture that authority. Each valid resume uses a new attempt/lease and higher fence and
emits `resume_advance` before the next checkpoint. Artifact and control corruption, phase gaps,
identity drift, and stale bindings fail closed in TypeScript.

An accepted lease may resume before any checkpoint only at the derived `phase-0` identity with a
null prior checkpoint. Consecutive new leases may repeat that state, but the first committed
checkpoint must still be phase 0. Ordinary `createRuntime()` instances expose no checkpoint member;
the required capability exists only on the internal runner-authority runtime subtype.

The optional observer is disabled unless the trusted runner host injects a closed loopback
configuration. Local journal durability is awaited; remote delivery is ordered and asynchronous,
so Go failure cannot delay or roll back the TypeScript checkpoint. Artifact bytes, workflow input,
prompts, results, provider payloads, approval details, credentials, and paths are excluded from the
wire.

The RunStore uses the same owner-safe, deadline-bounded lock primitive as the Workflow Control
shadow journal. Pending observations are journaled from a stable snapshot and only the exact
successful prefix is removed under a second lock, preserving concurrent tail appends for replay.

The isolated Go checkpoint shadow validates `checkpoint_commit` and `resume_advance`, recomputes a
matched prefix, records exact receipts and reconciliation, and never participates in resume. This
does not negotiate runner v2, activate Go Workflow authority, or change CLI/MCP/MCP client reads.

### GS9-D D1/D2 effect-control seam

The effect boundary remains TypeScript-owned. D1 freezes a closed schema/manifest/golden-vector
bundle without implementing the runtime or store. The bundle has exactly six semantic artifact
variants: `effect_intent`, `effect_approval_pending`, `effect_decision_committed`,
`effect_audit_recorded`, `effect_execution_claim`, and `legacy_run_gate_observation`. A stable
occurrence ID prevents two identical operation/detail pairs in one run from sharing a decision or
execution claim.

The D2 TypeScript runtime order is:

```text
durable TypeScript effect_intent
  -> admission/run-continuation gate
  -> exact effect_approval_pending
  -> independently authenticated effect_decision_committed
  -> atomic one-time TypeScript effect_execution_claim:claimed
  -> effect invocation
  -> effect_execution_claim:executed or effect_execution_claim:reconciliation_required
```

The admission gate may still use a callback, manifest, unattended policy, or legacy run state to
pause, cancel, or continue evaluation. It cannot authorize the effect. In particular, changing a
legacy `pending-approvals.json` entry to `approved` may resume an old run, but the re-entered effect
must still present an exact, active v2 decision and win its one-time claim. The legacy record is
never read as an effect grant and its only semantic projection,
`legacy_run_gate_observation`, carries no authority edge.

The v2 decision binds run, workflow ID/version/hash, input hash, stable effect occurrence, effect
ID/hash, required capability, business correlation, expiry, decision revision/hash, workspace,
human principal, and reason hash. The independently authenticated human channel must be current
for that exact decision. The owner-only store rechecks expiry and expected revision under lock,
then atomically binds one claim to an exact `executionId`. An approved revision-1 decision with
audit pending and the same decision's revision-2 `effect_audit_recorded` projection are both valid
inputs to that one claim. Audit-sink success is evidence, not an authorization prerequisite. D1
does not bind job, attempt, lease, or fence; GS9-F1 introduces only the runner-v2 foundation binding.

The stable occurrence identity deliberately excludes the runner descriptor expiry. Descriptor
expiry is checked for every attempt before claim use, so an expired lease cannot execute, while a
new accepted lease can resume the same occurrence without minting a second approval or execution
identity. An immutable occurrence anchor is written before the mutable authority head. Missing,
one-sided, or hash-divergent anchor/head evidence latches reconciliation instead of allowing a
deleted record to look like a first execution.

Pending approvals are generation-bound. Generation zero retains the original deterministic
approval ID. If it expires before claim acquisition, the authority advances an immutable current
generation anchor and creates a new deterministic approval ID; old decisions, attestations, and
views remain historical evidence and cannot authorize the new generation. The host may configure
the approval TTL from one minute through 24 hours; the default remains 15 minutes.

Once claimed, an occurrence cannot be automatically executed again. A crash, cancellation,
timeout, or response loss after claim but before a proved outcome becomes reconciliation. Resume
or a newer lease may inspect that state, but neither can retry the effect until an explicit
reconciliation path proves what happened. Rejection produces no claim and no invocation.
The decision workspace must equal the artifact workspace. Claim acquisition must occur while the
approved decision is active; a terminal execution or reconciliation commit may occur after that
approval expires so long as it is not earlier than the durable claim. Expiry therefore blocks new
claims without invalidating an already consumed one.
An executed JSON result is stored in a separate owner-only replay artifact and bound to the claim
by reference and SHA-256. Its canonical JSON payload is limited to 256 KiB. Missing, modified, or
oversize replay evidence latches reconciliation after the side effect; it never permits a second
invocation. Deterministic replay returns only that hash-verified value and preserves the original
effect source-sequence position.

The effect-control observer is a separate, optional, default-off port. TypeScript commits its
authoritative local record first. The six semantic artifacts map to exactly three future Go
observer operations: `approval_created`, `approval_decided`, and `audit_recorded`. Intent,
execution claim, and legacy gate observations are not Go approval-shadow operations. Go receives
only credential-free hashes, bounded identity, revision, time, and status. Go cannot create a
decision or claim, and its outage, mismatch, receipt, or audit-sink failure cannot change a
TypeScript effect result. Raw detail, input, prompt, provider content, effect payload/result, human
reason, attestation nonce, credential, bearer, endpoint, transcript, stack, command, and local path
remain local and never enter the observer.

Runner v1 remains byte-for-byte frozen. The D1 bundle is not a v1 message extension and does not
activate runner-v2 `effect_authorization`. D2 consumes the bundle to implement and qualify the
TypeScript store plus nominal, non-public authorization/claim composition. D3 adds and qualifies
the default-off Go parity observer over only the three observer operations, including restart,
duplicate, response-loss, concurrency, tamper, expiry, capacity, and disabled/unavailable-Go
cases. Until the D3 exit gates pass, the evidence ceiling remains
`GS9-C LOCAL_PASS / Go authority NOT_CLAIMED`; afterward it may become
`GS9-D LOCAL_PASS / Go effect authority NOT_CLAIMED` and nothing broader.
The pinned runner manifest and golden hashes are source-lock evidence only. The runtime
`controlBuildHash` is a separate deployment identity supplied by trusted composition and is never
learned from, or self-certified by, an incoming receipt.

In D2 the nominal composition is created only by the authenticated worker after the advancing
`lease_accept` receipt. Each current attempt emits and closes its own runner-v1 intent/outcome
pair, while resume reuses the original owner-local occurrence, approval, and one-time execution
claim. The claim is published exclusively and mirrored in the authority head; mismatch, missing
consumption evidence, a live competing owner, or an unknown terminal write fails closed. Pending
approval and reconciliation are run-level latches even when workflow code catches the thrown
error. Public TypeScript callers therefore remain useful for validation and admission, but cannot
execute a governed effect without the private authenticated-host capability.
Manifest `approvedEffects` remains admission metadata only and never replaces the per-occurrence
v2 human decision. Effect pending, decision, and audit persistence use the same optional
observation hook as local execution; observer failure remains fail-open to TypeScript authority.

### GS9-D D3 default-off effect parity shadow

D3 consumes only the three credential-free observer operations frozen by D1 and emitted after the
authoritative D2 TypeScript commits: `approval_created`, `approval_decided`, and
`audit_recorded`. The owner-only TypeScript journal remains append-before-send, ordered per run,
and fail-open to the TypeScript effect result. Intent, execution-claim, replay-result, and legacy
run-gate artifacts never enter this transport.

Local journal locks are hardened, fully written and synced under an exclusive temporary
name before an exclusive hardlink publishes the final lock. Contenders never consume
an unfinished final lock; an existing malformed lock still fails closed. Cleanup verifies
the owned inode and exact content, accounting for Windows link and close timestamp
changes without deleting replacement evidence. Directory validation distinguishes child
entry churn from directory replacement and requires stable metadata across the owner-access
lookup. Metadata drift triggers at most three refresh attempts; exhaustion fails closed.
The effect-authority inventory permits only strictly named lock construction files;
unknown entries and symlinks remain invalid. This changes neither persistent record
formats nor the authority or lease rules.

The separate `effect-shadow-server` registers
`POST /v1/shadow/workflow-control/effect-events` only in explicit
`local-qualification-v1` mode. Its request idempotency keys use the frozen
`openslack.workflow-effect-control-shadow.v1.` prefix and bind the exact canonical envelope plus
workspace, run, occurrence, approval, source sequence, operation, and hashes. It listens on
loopback `127.0.0.1:8084` for qualification and remains health-only when disabled.

PostgreSQL persistence uses only `workflow_control_effect_shadow_*` tables introduced by migration
`000005`. It records immutable observations, byte-identical replay receipts, one matched-prefix
head, mismatch evidence, and unknown-commit reconciliation. A semantic mismatch may advance the
observed source sequence but cannot advance matched parity; a latched mismatch or reconciliation
cannot be hidden by a later observation. Same-key/different-fingerprint, stale sequence, identity
drift, tamper, expiry, and capacity violations fail closed inside the observer.

The local observer retries transient transport failures eight times with bounded exponential
backoff while preserving its append-before-send journal. The Go outbox remains read-only and uses
opaque exact-timestamp keyset pagination; page size does not cap total evidence visibility.

Go never reads human attestation, creates or changes a decision, mints an authorization, claims or
executes an effect, resumes a run, or changes a TypeScript response. Go outage, timeout, invalid
receipt, mismatch, and reconciliation remain observational only. Runner v1 remains byte-identical
and runner-v2 `effect_authorization` is still not negotiated or delivered. The reviewed exact-byte,
real-PostgreSQL race/restart/response-loss, OpenAPI, default-off image, and cross-language gates may
establish only `GS9-D LOCAL_PASS / Go effect authority NOT_CLAIMED`; authenticated-host, live,
release, production, routing, and writer-cutover claims remain separate.

### GS9-E1 budget operational contract and provider evidence seam

GS9-E1 freezes a TypeScript-owned `workflow-budget-authority/v1` bundle and a byte-identical Go
mirror. The Go package is validator-only: it replays the closed schemas, golden vectors, canonical
integer quantities, and pure reserve/reject/settle/reconciliation folds, but owns no runtime state.
The account, reservation, provider usage, settlement, ledger, exact receipt, and reconciliation
records bind tokens, `nano_usd`, and calls without using JavaScript or Go floating point in
authority bytes. Existing TypeScript `BudgetState.costUsd` remains local/UI estimation evidence.

The OpenAI-compatible adapter exposes bounded, domain-separated, hash-only usage evidence for each
real provider turn. A provider turn, rather than an entire potentially multi-turn agent invocation,
is the unit that future authority integration must reserve and settle. Receipt and settlement
bindings contain no prompt, response, endpoint, credential, transcript, or provider-output body.
Failure with trusted usage remains chargeable evidence; missing or untrusted usage fails closed to
provider-outcome reconciliation.

`total_tokens` is the authoritative adapter quantity and must be a non-negative safe integer.
`prompt_tokens` and `completion_tokens` are optional detail only: invalid, null, fractional, or
inconsistent detail is omitted from the receipt without discarding a valid total. Usage is charged
and the budget limit is checked before provider choice or finish-reason validation. Tool calls are
then counted, bounded, validated, and executed in order so an already executed valid prefix remains
observable and a limit breach takes precedence over a malformed call beyond that limit. In v1,
account and run revisions remain separate fields but advance together; a settlement revision may
not predate the reservation revision that opened its encumbrance.

E1 is a contract and evidence seam only. It adds no database, migration, repository, HTTP route,
server, runner-v2 delivery, production budget client, canary, routing, or authority cutover. Its Go
mirror cannot authorize or persist a budget operation. GS9-E2 consumes the mirror only inside an
isolated qualification process.

### GS9-E2 default-off durable budget qualification authority

GS9-E2 creates the independent PostgreSQL account, reservation, ledger, receipt, and
reconciliation namespace under migration 6. It uses the existing GS9-B immutable route and running
run head as the global CAS boundary while maintaining an independent account revision. Every
reserve, durable rejection, and settlement advances both revisions exactly once and writes a
budget ledger entry as the source for the accepted run revision; it does not write a transition
event or reuse runner/checkpoint/effect state.

If another writer advances a running run without advancing the E2 account, the account/run
revision mismatch is a conflict and E2 does not rebase it. GS9-F2b must explicitly coordinate that
future writer after the F1 transport foundation.

The account preserves a canonical genesis anchor. Restart recovery folds every closed ledger kind
from that anchor, verifies each provider-attempt ledger entry against its exact provider-usage
receipt, and requires the rebuilt account bytes/hash to match the current head.

E1's exact records remain TypeScript-owned, `validator_only` operational projections. Each E2
database and HTTP record wraps one unchanged projection in the Go-owned
`openslack.workflow_control_budget_durable_record.v1` companion envelope. That envelope fixes the
qualification authority/writer/mode, `productionAuthority=false`, E1 manifest hash, authority build
hash, closed record kind, projection, and projection domain hash. Neither layer can be cross-spliced
without an integrity failure.

The operation order is closed: canonical request/fingerprint, ordered idempotency and run locks,
exact receipt lookup, open database-reconciliation rejection, run-head lock, stable account and
reservation locks, route/state/revision/policy/limit checks, reservation plus ledger, account and
run CAS, exact receipt/response, then commit. Same-key replay is byte-identical and mutation-free;
that replay is returned before the active build and policy checks;
same-key fingerprint drift and new-key semantic provider-turn duplication conflict. Unprovable
database commit recovery rereads the run under the shared lock and atomically latches it at the
next revision in `reconciliation_required` only when the original mutation is absent and the run
still matches the request. Its receipt keeps accepted revisions null; drift or a second unknown
commit leaves no unproved latch.

The first qualification account is initialized from a fixed, non-secret process `BudgetSeed`
(policy hash and three canonical limits), never from an HTTP request. A production initial-policy
source is not delivered.

The `/budget-authority-server` process is health-only by default and opens data routes only under
an exact loopback `local-qualification-v1` workspace/caller/build/epoch/bearer binding. Existing
binaries support schema heads through 6 without raising their minimums; the budget binary requires
exactly 6. The default container entry point remains `/server`.

The qualification interface proves cache-hit zero mutation, durable reserve before provider
execution, and durable settlement before cache visibility. The sealed Runner v2 uses this authority
in local qualification. Schema 12 accepts generation one only after committed resume with an exact
F2 budget binding. It continues a fully settled account or opens the first account on that
generation. Older schemas and later generations reject resumed mutations. The evidence ceiling is `GS9-E LOCAL_PASS / Go durable budget
qualification authority / Go production Workflow budget authority NOT_CLAIMED / Runner v2
NOT_DELIVERED / routing / canary / cutover NOT_ACTIVATED`.
`WORKFLOW_BUDGET_PRODUCTION_INITIAL_POLICY_SOURCE NOT_DELIVERED` is explicit.
Provider reconciliation leaves the unresolved reservation open and latches the run; a settled
reservation closes at its terminal ledger time. The shared GS9-B writer honors any open budget
database-commit reconciliation under the common run lock.

Public CLI and TUI execution submit to the loopback Workflow Runner control service rather than
calling `executeRun` or `executeResume` directly. The client seals a descriptor, submits only the
canonical hash-bound JobSpec, polls the strict JobView, and accepts a completed result only when
its hash matches the Go recovery-projection output artifact and the durable Workflow Control head
agrees. Resume creates a new job and descriptor but reuses
the workflow run ID. Project/user workflow sources remain single-file and self-contained; reviewed
builtins may use transitive product modules because the exact builtin source hash and the sealed
runner build hash jointly bind those bytes. Missing transport configuration fails before execution
and never falls back to the legacy in-process route.

GS9-E1 freezes the budget contract and evidence seam; E2 adds only its durable qualification
authority. GS9-F1 lays the transport foundation, F2a freezes the companion contract, and F2b
completes runtime delivery. GS9-G owns new-record routing,
canary, PostgreSQL single-writer cutover, and higher-epoch rollback. GS9-H makes TypeScript a
read-only recovery path. GS9-I deletes the TypeScript writer only after external qualification and
drain. D1 makes no live, release, production, external-host, or Go-authority claim.

### GS9-F1 default-off runner v2 foundation binding

GS9-F1 composes only the admission/storage and negotiation foundation for the frozen v2 runner
vocabulary. The job, worker hello, lease, and stored event/receipt bind the same workspace,
route/build/epoch, run revision, resume generation, attempt, lease, and fence. The worker advertises
the ordered `[v1, v2]` set, but a v2-required foundation job cannot select or fall back to v1.

The transport enforces receipt-before-decision: a later adapter cannot advance until the current
event and exact runner receipt are durable and the receipt is delivered. GS9-F1 intentionally has
no real checkpoint, effect, budget, or resume adapter and makes no claim about their end-to-end
decisions, runtime delivery, or crash-after-authority recovery. GS9-F2b must add and qualify those
bindings before complete runner-v2 delivery can be claimed. Existing v1 bytes remain exact.

The F1 session serializes heartbeat and workflow events through one receiptable lane. Cancellation
aborts execution without overtaking an existing event; cancel acknowledgement drains before the
sealed terminal is sent. A terminal already accepted in PostgreSQL stays terminal if only delivery
of its own event receipt is uncertain. A resume decision's `newAttemptId` is a separate workflow
resume identity, while the active runner lease attempt remains stable for envelope and receipt
binding. Total-token reservation and provider output limiting are also separate quantities.

The foundation remains off unless its qualification profile is selected. The default image does
not submit or route v2 work. TypeScript remains the sole production Workflow state-machine,
checkpoint/resume, approval/effect, budget-policy, provider, RunStore, and user-visible read
authority; F1 makes no routing, canary, cutover, release, live, or production claim.

### GS9-F2a authority-binding companion boundary

F2a is contract-only. The generated [authority-binding manifest](../../../packages/workflows/contracts/workflow-runner-authority-binding/v1/manifest.json)
is the sole normative source for phase ordering, operation facts, source locks, framing, evidence,
and the complete authority ceiling. Runtime code and supporting documents must consume or link to
that record rather than maintain parallel matrices or negative-claim lists.

F2a itself adds no runtime that emits or consumes these frames. At that boundary the GS9-F1 profile
and source manifest remained active, TypeScript remained the production Workflow authority, and Go
`runnerbindingcontract` remained a pure validator. GS9-F2b owns every capability in the manifest's
`notDelivered` inventory and must qualify it independently before any boundary item can change.

### GS9-F2b runtime composition

The F2b-only worker composition constructs the owner-local authority-binding journal, loopback
companion client, closed six-operation source resolver, and the checkpoint, effect, budget, and
resume execution ports before accepting work. The host injects those bindings only for the
explicit v2 runtime-delivery profile; bundle environment cannot supply or override them. RunStore
state, rather than descriptor generation alone, distinguishes an initial run from the first resume.

Each runtime port first freezes and stages the exact future runner event. Checkpoint, effect, and
resume lanes then commit or point-read the existing C checkpoint control, D TypeScript effect
authority, or RunStore resume control before binding that evidence in the resolution. The budget
lane instead binds its exact prepared E1 request in the resolution, waits for the resolution ACK,
and only then commits or point-reads the isolated E2 budget ledger. Only the acknowledged
resolution plus any required post-resolution E2 result permits the exact event to cross stdout.
Execution cannot pass the event receipt or a required decision until each exact control frame is
durably acknowledged. Restart with an unclosed local binding fails closed until the preserved Go
coordinator evidence is reconciled.

F2b did not change the public CLI/TUI submission path or choose new-record ownership. GS9-G later
established routing and the Go single-writer canary; GS9-H retired TypeScript mutation composition.
GS9-I subsequently deletes the remaining TypeScript writer implementation.

GS9-H keeps GS9-G's process-immutable Go routing composition but makes an explicit Go authority route
mandatory for every new execution. With no mode, residual settings are diagnostic-only and execution
fails before descriptor submission or route mutation. The former TypeScript rollback mode is retained
only as a recognized retired value and cannot construct a writer. Runner v1 job admission and v2
TypeScript-route admission return 410 after authentication without reaching their stores. Existing
active or closed TypeScript receipts are read-only evidence and cannot resume through package, CLI, or
TUI composition.

Go-owned run status, resume, execution, and runtime-delivery all resolve the same recovery-projection
root. The projection store point-reads the authority head, rebuilds only provable created/running state,
and propagates authority transition failures instead of allowing the generic best-effort TypeScript
transition helper to swallow them. Remote terminal state with missing or inconsistent output is
reconciliation-required and cannot enter fresh execution. Operators can inspect and close only
provably terminal route receipts with `openslack collaboration workflow routes repair [--apply]`;
paused and incomplete receipts remain active.

The default Go resume source commits before `lease_accept`. It reads checkpoint control from
`go-recovery-projections`, validates the exact accepted companion stage, persists and syncs an
immutable source intent, and advances the Workflow Control head to `resuming` with the next
generation before updating the local checkpoint binding. The intent binds the prior checkpoint
revision and binding to the complete Go CAS request. A stage-derived mutation correlation separates
receipts for competing attempts; the checkpoint and F2 evidence retain the original run correlation.
Recovery requires the exact authority receipt, never an inferred increment in the observed head.
Checkpoint, runner-binding, and lifecycle revisions remain independent. Fences increase within a
job; a newly admitted resume job may start at fence 1. With no committed checkpoint, the only valid
resume destination is `phase-0` with null prior-checkpoint evidence.

Recovery reads `GET /v2/runner/runs/{runId}/recovery-evidence` from the authenticated runner
service. Default requests keep v1 (schema 9) or v2 (schema 10+). An explicit
`Accept: application/vnd.openslack.workflow-run-recovery-evidence.v3+json` negotiates v3
only at schema 11; new clients accept all three versions. Other profile minima stay unchanged.
A `bindingId` selects one historical operation. V3 continuations send `afterBindingId`,
`snapshot`, `recoveryVersion` and `readAt` together. Each page uses a read-only repeatable-read
transaction; the first database read time fixes lease-expiry interpretation. A version change
discards collected pages and restarts the query. This historical view never authorizes execution.

Schema 11 backfills derived per-run version, route and keyset metadata, with database triggers
covering existing write paths. Before installing it, upgrade every writer to a compatible build
with metadata-rollback retries while still on schema 10, or stop all older writers for the
migration and replace them before allowing writes again. After migration, restart `runner-server`
on the compatible build and pass startup capability checks before enabling v3; a process started
on schema 10 retains its v2 read capability until restart. A transaction-free migration window alone does not make a live old binary compatible
with the new serialization failure. Heartbeat timestamps that do not change evidence leave the version
unchanged. A busy migration refuses before creating derived objects; retry through the existing
migration dirty-state procedure. Trigger functions retain their schema binding and deferred
metadata updates avoid waiting with business locks. A positively identified metadata rollback
retries only its exact database operation within the caller and commit-recovery deadlines.
New execution operations also retain their lease deadline; historical evidence persistence and
expired-owner cleanup remain possible after expiry. In every retry the original state and identity
checks run again;
unknown commits keep their existing exact-receipt recovery. Source CAS and message sends are
outside that retry closure.

Keyset reads decode only returned batches. Attempts with expired but unreconciled leases can
still require a scan of that attempt range; later binding cursors exclude it. Each record is
encoded once, and the envelope, cursor, separators and final newline count toward the existing
2 MiB response limit. A single oversized record fails explicitly. Reconciliation preview shares
the bounded page builder and joined binding/settlement reads. Historical binding, settlement,
event, ACK and receipt bytes remain unchanged.

Checkpoint source revisions and resume generations must form a contiguous chain. The committed
checkpoint frontier determines the next phase, and the current Workflow Control head must agree;
legacy null phase fields require sufficient checkpoint evidence. A source-only resume commit
also requires its immutable v2 intent to match the exact source request, record hash and receipt.
Local cache availability never overturns a historical commit.

Version 2 resume intents freeze both checkpoint states and the original source evidence. New writes
derive the resume correlation from the immutable stage hash; readers still validate the derived field
when present in older v1/v2 intents. They use
the local checkpoint file limit, checked before atomic publication, because two states can exceed
the old 1 MiB intent reader limit. The checkpoint lock only validates and reserves local state;
receipt queries and CAS execute outside it, and all writers respect the durable reservation. The
cache is committed only after rechecking the reserved state. Historical operation proof and its
original resolution survive later progress and journal reconstruction; they do not grant a current
lease. Cancellation and lease expiry bound authority calls. Transport failures, 429, and 5xx retain
the same frozen operation for the existing retry tick; identity and integrity conflicts require
reconciliation.

`openslack collaboration workflow runs repair-checkpoints <runId>` diagnoses without writing.
`--apply` revalidates exact Go evidence, route identity, current head, active leases, and local file
identity under a durable repair reservation. It preserves original bytes, including invalid UTF-8,
before reconstructing only the provable local checkpoint cache. Torn or inconsistent intents can
be removed only after a committed cache resolution or a durable not-committed source fence is proven
and their original bytes are preserved.
Insufficient history, conflicting leases, or a generation rewind are rejected. Repair never changes
Go history, starts a workflow, or runs automatically; repeating a completed repair is a no-op.

`openslack collaboration workflow runs reconcile-bindings <runId> [--binding-id <id>]` previews
explicit binding closure without business writes. `--apply` closes each provable binding and
reports every committed item even if a later item fails. Exact request keys replay original
receipts. Committed resolutions, precise source receipts and durable budget results prove
positive conclusions. Missing receipts or expired leases alone do not prove non-commit: a
negative resume conclusion also installs a persistent source fence under the source CAS lock
order. No old event, ACK, binding or resolution is rewritten or invented.

Apply requires one verifiable writable PostgreSQL. A fresh transient advisory-lock challenge
runs through the actual source writer pool before business locks are taken. The proof compares
current database OID, actual table OIDs, the same supported clean schema (10 or 11) and enabled database guards; lock
observation includes database OID because `pg_locks` is cluster-wide. Separate databases,
clones, schemas, replicas and unavailable identity proofs cannot authorize reconciliation.
The migration adds immutable settlements, source fences and recovery-pause receipts. Database
guards prevent late source writes, old lease revival and late staging after closure.

Only after every related operation is closed, old ownership is inactive and no budget or effect
remains pending can a separate exact-head CAS converge `running` or `resuming` to `paused`.
It preserves phase, generation and identity and increments authority revision once. The user
then resumes normally with a new execution identity. Unknown evidence remains blocked.
Rollback retains schema 11 metadata plus schema 10 fence/closure evidence and uses a compatible build; a
migration downgrade refuses to discard any such record. Neither command runs automatically.

Fatal session termination synchronously rejects new work and waiters, cancels authority calls
and retry scheduling, then reports and closes once. Every asynchronous continuation checks the
terminal state. Integrity, identity and unsafe-path failures require reconciliation; ordinary
local I/O is retryable, and cancellation has its own stable code. Public output excludes causes.

The additive first-phase wire change refreshes upstream budget manifest locks without changing
budget record schemas. The append-only
[`compatibility.json`](../../../packages/workflows/contracts/workflow-budget-authority/compatibility.json)
ledger is the single acceptance inventory. Its generator produces the TypeScript and Go
acceptance sets and every durable OpenAPI manifest enum. Rotation appends a reviewed digest;
the generator refuses removal or reordering of accepted digests. Existing durable
envelopes, response bytes, and receipt hashes remain unchanged on read, replay, and F2 acknowledgement;
new budget records use the current manifest. Unknown manifests remain invalid.

A list query or TUI refresh owns its cache. Root, ancestor and selection proofs are reused only
while their filesystem identities and namespace revisions remain valid. Logical multi-file reads
verify directory identity before and after reading; nested reads share that boundary, while file
no-follow, strict UTF-8 and byte limits remain active. Failed quarantine enumeration is retried,
and readable historical quarantine directories are accepted without relaxing writer permissions.
Healthy runs are filtered before their diagnostics are collected. Runs whose status cannot be
read, and backend failures, remain diagnostic regardless of the filter. Display grouping retains
backend and affected runs; machine diagnostics retain individual identity and scope. Query results
are caller-owned copies. Cost configuration and workflow discovery are shared only within the query.
Authority-binding schemas use explicit field rules, including nullable IDs, receipt lifecycle
hashes, positive revisions, and canonical timestamps. Schema consumers must enable format assertions
and register the dedicated formats described under Maintenance recovery and compatibility guards. The shared boundary corpus runs
against the schema and the independent TypeScript and Go validators. Runtime validators also check
cross-record identity, hashes, and sequence relationships.

Logical run IDs retain the wire contract's ASCII ID alphabet, including colon in historical POSIX
names. Filesystem entrypoints share the same validator and reject Windows ADS syntax, trailing dots,
and reserved device basenames (including extensions). POSIX keeps those legal historical names. These
run-ID rules do not reject verified Windows workspace paths that use equivalent long and 8.3 names.
TUI projections derive their data fields from the workflow package types while
retaining explicit support for incomplete historical summaries.

Run list, show, progress, and save-run probe the immutable route's selected local directory before
reading it. A missing routed directory or unavailable journal may leave a readable comparison copy;
the view preserves its provenance and route diagnostic without changing the execution authority.
Conflicting unrouted copies require inspection or an explicit save-run evidence-source selection.
Lists retain healthy roots and runs while reporting backend permission/path failures separately from
malformed records, missing projections, route conflicts, and internal reader failures. List diagnostics
are enumerable, and protocol/export DTOs serialize them explicitly alongside the array. Go statuses
remain recovery snapshots, including a diagnostic when their route receipt is absent. TUI warnings
retain partial-read failures. CLI async failures and MCP reads expose stable diagnostic codes.

Each list request or TUI load creates one `createWorkflowRunReadQuery` context. It enumerates each
backend and the route quarantine once, indexes quarantined receipt names, and shares verified
locations between the lifecycle list and progress reads. The context is discarded after that load;
it does not cache file contents or survive a refresh. Reads still check the selected directory's
identity before and after loading evidence, including Windows reparse components and safe 8.3
aliases. A replaced directory is diagnosed rather than followed. Quarantine work grows with the
number of quarantine entries plus the number of runs, instead of their product.
These reads never initialize, repair, or write route journals or run projections.

Read outcomes select a terminal primary code independently of diagnostic ordering. Reconciliation
outranks route-read precursors; all diagnostics retain their scope and source identity. CLI messages
and MCP errors expose safe descriptions only. Actual MCP read failures include a structured error
and blocker with `isError: true`, including blocked integrity/path/permission failures. Normal
not-found and ordinary governance blocks keep their existing protocol semantics.

Read DTOs carry `provenance` (backend, routed/legacy/comparison/explicit selection, and
`authorityVerified: false`), `degraded`, and `readDiagnostics`. Comparison-only MCP reads preserve
historical data but return blocked, never a successful top-level result. Explicit selection probes
only the selected backend, and a valid route hit does not inspect unrelated copies. Fallback requires
a definitely missing routed directory; an unreadable unselected backend cannot establish uniqueness.

Local metadata and status use the existing 2 MiB progress bound, strict UTF-8 decoding, no-follow
path checks, and file identity checks before and after reading. Oversize evidence is diagnosed without
truncation. The independent 256 KiB Go observation and argument-encoding contracts are unchanged.
Save-run extracts only a valid workflow name and checks a stored run ID when present; unrelated legacy
fields do not prevent script salvage. Discovery and module loading still select and validate the script.
The result includes source diagnostics and does not alter the original run evidence.

Within a read query, status filters are applied before collecting readable-run diagnostics.
Unreadable runs remain diagnosed because their status is unknown. Presentation groups duplicate
reasons by scope and backend and names affected runs; machine diagnostics preserve each original
run identity and scope. TUI collects list and progress diagnostics before rendering those groups.

The GS9-H inspection surface uses a non-initializing journal point-read. For Go-owned records it reports
the durable Workflow Control head as authority only after receipt/head identity comparison; local
RunStore-shaped recovery projections are comparison evidence and never become a writer or authority
record. Safe rollback raises the Go epoch, sets `acceptNewRecords=false`, stops admission, and drains
existing Go routes. TypeScript reactivation requires a separately governed batch.

GS9-I removes `RunStore` and its writer options from the package root and replaces the public
writer-shaped projection factory with `openWorkflowRunReadOnly`. The returned surface contains only
bounded reads, and its filesystem adapter rejects mutation. The internal execute and resume functions
now require a Go recovery-projection store plus checkpoint and effect authority ports; they are loaded
only by the sealed runner-v2 Go-authority worker. There is no ordinary TypeScript execute/resume path.

The runner-v1 execution branch and the GS9-F1 qualification-only worker mode and enablement are also
deleted. The only executable worker configuration requires both complete runtime delivery and Go run
authority. Frozen v1 contract files and old `ts-local` route receipts remain parseable historical
evidence; neither can select a writer. This deletion performs no migration or data conversion, selects
no new routing epoch, and does not establish production, release, or live readiness. Authenticated
external regression, hosted checks, review, and merge remain independent gates.

### Operator Module

The Operator module provides the CLI commands that interface with the runtime. `run` and `resume`
submit only sealed Go-authority runner-v2 work; `inspect` and run-listing commands use the read-only
surface for Go recovery projections or TypeScript-historical evidence:

```typescript
// In apps/cli/src/commands/collaboration.ts (Collaboration module owns workflow commands)
export function registerWorkflowCommands(collab: Command): void {
  const wf = collab.command('workflow');
  wf.command('list').action(listWorkflows);
  wf.command('show <name>').action(showWorkflow);
  wf.command('validate <name>').action(validateWorkflow);
  wf.command('preview <name>').action(previewWorkflow);
  wf.command('dry-run <name>').action(dryRunWorkflow);
  wf.command('run <name>').action(runWorkflow);
  wf.command('resume <runId>').action(resumeWorkflow);
  wf.command('inspect <runId>').action(inspectWorkflow);
  wf.command('cache clear').action(clearCache);
}
```

### Runtime Package

The `@openslack/runtime` package provides worktree isolation:

```typescript
import { createWorktree, checkDirty, cleanupWorktree } from '@openslack/runtime';
```

### Workspace Package

The `@openslack/workspace` package provides module registry for scope validation:

```typescript
import { readModules, getModuleById } from '@openslack/workspace';
```

## Testing Strategy

### Unit Tests

- Loader: format detection, path resolution, hash computation
- Manifest: validation rules, required fields, invalid inputs
- Runtime: phase tracking, budget enforcement, mode restrictions
- Cache: key computation, invalidation, hit/miss
- Run store: read-only enforcement plus internal Go recovery-projection persistence
- Resume: cached replay, manifest mismatch, historical-record rejection, and Go-authority routing
- Permission checker: forbidden actions, intersection, trust levels
- Anthropic compat: global injection, mode mapping

### Integration Tests

- End-to-end preview with a test workflow (no side effects)
- End-to-end dry-run with simulated side effects
- Resume after simulated interruption
- Nested workflow permission intersection
- HTML artifact generation and CSP validation

### Test Workflow

A minimal test workflow at `packages/workflows/src/__fixtures__/test-scan.ts`:

```typescript
export const meta: WorkflowMeta = {
  name: 'test-scan',
  description: 'Minimal test workflow for integration tests',
  phases: [
    { title: 'Scan', detail: 'Single dimension scan' },
    { title: 'Verify', detail: 'Single verifier' },
  ],
  permissions: { github: ['issues:read'] },
  risk: 'low',
};

export async function preview(ctx: WorkflowRuntime, args: Record<string, unknown>) {
  ctx.phase('Scan');
  ctx.log('Test scan starting');
  const result = await ctx.agent('Scan for test findings', {
    label: 'scan:test',
    phase: 'Scan',
    schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  });
  return { preview: true, result };
}

export async function run(ctx: WorkflowRuntime, args: Record<string, unknown>) {
  const previewResult = await preview(ctx, args);
  ctx.phase('Verify');
  return { status: 'complete', ...previewResult };
}
```

### Maintenance recovery and compatibility guards

New run creation requires a logical ID portable across Linux, macOS and Windows. The Go authority checks exact replay and existing-run identity under its transaction locks before applying this policy to a new acceptance. Invalid logical IDs retain their input error; legal nonportable new IDs return `WORKFLOW_RUN_PLATFORM_UNSUPPORTED` (Go: `WORKFLOW_CONTROL_AUTHORITY_PLATFORM_UNSUPPORTED`, HTTP 422). POSIX historical IDs retain read, exact replay and resume semantics; Windows requires a compatible platform for unsupported historical paths. Projection reconstruction requires verified authority identity, route, source and input evidence; a descriptor alone cannot authorize it. Missing journal data is not proof of a new run: historical authority or local evidence without a valid route requires explicit reconciliation and does not recreate routing evidence.

Resume intent writers retain the derived `correlationId` required by deployed v2 readers. Readers accept v1, complete v2 and previously persisted compact v2. Historical receipt identity is derived by one helper and remains independent of current execution authorization.

External strict Ajv 2020 consumers must call `registerWorkflowRunnerAuthorityBindingSchemaFormats(ajv)` from `@openslack/workflows` before compiling authority-binding schemas. The entrypoint registers `openslack-canonical-utc` and the existing `openslack-utf8-512` format (512 UTF-8 bytes). It never overwrites Ajv standard `date-time`, regardless of registration order. Canonical UTC uses a valid Gregorian date with a four-digit year, UTC `Z` and exactly three millisecond digits. Extended years, offsets, missing milliseconds, hour 24, leap seconds and invalid dates are rejected. Keep format validation enabled: standard `maxLength` counts Unicode code points and cannot enforce a byte ceiling. Omitting a required format intentionally causes strict compilation to fail.

```typescript
import { Ajv2020 } from 'ajv/dist/2020.js';
import { registerWorkflowRunnerAuthorityBindingSchemaFormats } from '@openslack/workflows';

const ajv = registerWorkflowRunnerAuthorityBindingSchemaFormats(new Ajv2020({ strict: true }));
const validate = ajv.compile(authorityBindingSchema);
```

Budget OpenAPI manifest enums are projected into declared YAML nodes with the current digest first, followed by history in reverse order; missing or undeclared consumers stop generation. Durable decoding rejects unsupported manifest identities before reconstruction writes, leaving business records unchanged.

Control delivery receipts use companion sequence 3 for `event_receipt` and 4 for every other control kind. Standalone TS/Go validators, stage validation and generated schemas enforce the same rule. The shared boundary corpus exercises each kind independently and with its stage evidence.

Budget compatibility is ordered oldest first. `OriginalManifestSHA256` names its first entry and `PreviousManifestSHA256` names the entry immediately preceding the current digest. Rotation preserves every historical digest. PostgreSQL restart qualification replays each historical digest alongside current writes and checks exact response, receipt and rebuilt account bytes.

Restart qualification initializes one source schema, run and reserve during seed,
then reads that source for each uniquely named historical target schema. Verification
returns stage-specific errors to its test entrypoint, creates no source schema and
closes its pool before dropping its target on success or failure. Successful seed
targets remain across the required PostgreSQL process restart. Schema creation
never reuses an unknown namespace. Cleanup is idempotent for explicitly owned
namespaces; process termination such as SIGKILL cannot execute Go defers, so the
qualification runner also cleans its dedicated database resources. It must not
scan or delete unrelated schemas.
Shared TS and Go golden-context helpers resolve the same budget special case and
prior delivery, with fixture errors owned by the active test. Corpus mutation
order applies `set` paths by ascending depth, then ASCII lexical order, followed
by `remove`. Both implementations reject non-ASCII and dangerous path segments
before mutation. Any future Unicode extension requires a new ordering agreement.

ACK timing tests use Go's virtual clock for fixtures, injected time and timers,
including just-before/after lease expiry and simultaneous process-exit/ACK
completion. Production waits retain absolute lease deadlines.

Run-path validation distinguishes invalid logical IDs from historical IDs unsupported by the host filesystem. The latter returns `WORKFLOW_RUN_PLATFORM_UNSUPPORTED` and requires inspection on a compatible platform; checkpoint repair cannot rename evidence. Worker admission checks run-path support before local access or authority mutations. Resume completion preserves typed path and identity failures instead of promising cache repair. Indexed RunStore lists retain healthy rows and enumerable per-run diagnostics.

The budget compatibility ledger remains the generation input. Its non-generated `compatibility-history.json` safety baseline must be explicitly extended with each reviewed rotation. Generation requires matching complete history and rejects conflicting inputs under a separate output root before emitting projections. The PR check independently verifies the historical prefix against the exact target-base commit, including the original source constant and manifest bytes on the first migration; deleting generated outputs cannot erase compatibility.

### Source-evidence recovery and lifecycle compatibility

File execution requires the loader's original source snapshot. Embedded builtin
modules remain available for inspection and preview, but have no file-loader
proof and cannot be submitted to the sealed runner. Their execution reports
`SOURCE_KIND_UNSUPPORTED`; reading a later compiled file does not repair that
proof. Profile-sync approval cards do not recommend an unsupported execution
command.

Go resume callers first validate the observed run/workspace route with
`validateGoWorkflowResumeContext`, bind the loaded file and fresh bytes with
`bindGoWorkflowResumeIdentity`, and call the run-owned preflight's `prepare`.
Unbound, copied and cross-run identities remain rejected. The preflight captures
inert private observations and returns copies at public boundaries. Missing
metadata is an evidence failure, distinct from a weak historical identity.
Execution still rereads source after confirmation and independently rechecks
current authority; a prior eligibility result grants no execution permission.

Historical audit publication uses `runMetaWorkflowIdentity` and the persisted
run identifier, never today's source file. Strong identities use the v2 audit;
weak untagged history uses the compatible v1 record with an explicit
`Legacy/unverified` notice. Neither audit authorizes execution or resume. Older
audit hashes remain historical producer observations and are correlated by run
ID, without rewriting the original metadata or claiming the hashes are equal.

Workflow finalization has an explicit credential-free preview before live PR
queries. The live publisher checks merged status and the reviewed head/base
before any Issue write. A changed base requires fresh gate evaluation, not an
automatic substitution. TUI finalization selects only the verified governance
Issue. Governance N/A returns an explicit no-write result; proposal, review and
phase targets continue to require explicit CLI selection.

Each confirmed lifecycle write retains its receipt, including when a later
write fails. Completion comments carry a stable target/evidence key, and a
repeat queries existing matching comments before posting. An unknown comment
POST result stops further writes and requires reconciliation before retrying.
This is not a claim of cross-process exactly-once GitHub publication. CLI and TUI
retain partial receipts and typed failures instead of reporting completion.
Source diagnostics use fixed reason messages, validated digest fields and safe
loader path/field details; source text and raw exception causes are not rendered.
