---
schema: openslack.document.v1
id: architecture-adr-task-claim-v2-single-host
status: Approved
authority: canonical
audience:
  - contributors
  - reviewers
owner: architecture
updated: 2026-12-26
sources:
  - design/cdd/modules/github-task-loop.md
  - docs/architecture/contracts/task-claim-v2-c0.md
  - docs/architecture/control-manifest.md
---

# ADR-0005: Separate single-host Claim authority from exact Cleanup permission

## Status

**Accepted.** This is the C0 single-host architecture decision, accepted for the
exact byte-bound candidate recorded below. The acceptance covers that
architecture decision only; it does not accept or close the review gates for the
C0 contract, reference schema or data vectors, which remain In Review/Proposed.
It authorizes no Task Control service, action grant, migration, installation,
deployment or activation; C1-C3 retain their own separate gates. Current Cleanup
Permit-only qualification proceeds independently and is not blocked by this ADR.

The frontmatter `Approved` value is the document-schema status for this accepted
ADR; it is not a GitHub `APPROVE` review or permission to approve the PR.

## Acceptance Record

The requesting OpenSlack maintainer (WSMAN), acting as the decision authority,
explicitly accepted the retained Proposed ADR-0005 for C0 single-host
architecture with no additional exceptions. The accepted material is the
byte-bound candidate described below, not this file's current bytes.

- Accepted Proposed SHA-256: `4f4a4b47d3f23285d450c2be0b17d17fc3eafd4f78654e74db11d5101e05a0d5`.
- Accepted size: 13,578 bytes; raw Git blob `b0c39f758f9bdb101f791ec7a7ad4046aee29512`.
- Retained bytes: unchanged at R6 `7041cb15a3a86c963279b54c08f7d8bb26c86c2b` and on
  `a6cf3f3a09b1d857f5514dcbabfe701d551a70a0`. The C0 contract, schema and vectors
  were byte-compared to the same revision during acceptance.
- Decision recorded `2026-11-30T05:21:10.918Z` and relayed to
  [the #428 decision receipt](https://github.com/Negentropy-Laby/OpenSlack/issues/428#issuecomment-7269619598).
  This is a maintainer decision in session, not an authenticated GitHub review or
  an inferred human account identity.
- Scope: the C0 single-host architecture decision only. Additional exceptions:
  none. The C0 contract, reference schema and data vectors were byte-compared at
  the same revision, but this decision does not accept them as final normative
  bytes or close their full-mode review gate.
- Not granted: C1 state kernel, C2 PostgreSQL authority and session installation,
  C3 claimed-cleanup action grants, deployment and activation. TS/Go state-machine
  execution remains `NOT_RUN`.
- Preservation: the retained Proposed bytes stay recoverable from the commits
  above. Recording acceptance changes this file's bytes, so this document is no
  longer byte-identical to the accepted artifact; the digest and blob above
  identify that artifact. The dated R6 attestation in the QA ledger describes
  those same bytes and is not rewritten.

## Date

2026-11-03 (Asia/Shanghai), candidate drafting date. The decision acceptance time
is recorded above and is not changed by later edits to this document.

## Technology Compatibility

| Input               | Observation and limit                                                                                                                                                                                                               |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline            | Drafting began at `b8b11ed64238c3b622d110e5d2d11944a342609e`; retained R5 and revised R6 evidence are indexed in the QA ledger.                                                                                                     |
| Product domain      | Task orchestration, authorization, durable leases and external effects; not a game module                                                                                                                                           |
| Source pins         | Node >=22, Bun/bun-types 1.4.0; existing Go services pin Go 1.26.5 and PostgreSQL 18.4                                                                                                                                              |
| First server target | Linux/WSL2 single host, Unix pathname socket, PostgreSQL; no TCP, remote authentication or native Windows server                                                                                                                    |
| Knowledge risk      | Incomplete: no project `docs/reference/<stack>/VERSION.md` original. Source pins do not prove compatibility or qualification                                                                                                        |
| Verified references | [Linux Unix sockets](https://man7.org/linux/man-pages/man7/unix.7.html), [PostgreSQL authority-time semantics](https://www.postgresql.org/docs/current/functions-datetime.html), [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) |
| Required validation | Session revocation/UID reuse, slot-lock timing, transactional single winner, independent TS/Go canonical vectors, old-writer denial, unknown-effect reconciliation and restored-generation refusal                                  |

## ADR Dependencies

| Field                  | Candidate constraint                                                                                                                                                                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Depends On             | No Accepted predecessor establishes this new Claim authority. ADR-0002 is still In Review and is context, not Accepted permission. Its independent-module/build constraints remain the current repository convention         |
| Enables                | C1 state kernel, then C2 authenticated PostgreSQL authority, then C3 independently governed Claim-required cleanup; each has separate readiness and delivery gates                                                           |
| Blocks                 | Those new Claim implementations until this exact decision is accepted and the C0 contract, reference schema and vectors complete their required review and acceptance, or an exact existing-governance exception is recorded |
| Does not block         | Existing `pr.cleanup_branch_scoped.v1`, Cleanup real qualification, #411 preparation, or legacy Task Loop operation                                                                                                          |
| Related accepted scope | ADR-0003/0004 govern Harness and RunStore repairs, not task-slot authentication or a Claim cutover                                                                                                                           |

## Context

The legacy GitHub protocol has real claim refs, comments, heartbeat, repair and
delivery. They do not jointly prove that a particular authenticated run holds a
current, unrevoked generation/revision-bound lease at an effect boundary. The
local `FileClaimBroker` has a lease identity but is not the remote task authority.
Treating either as v2 verified would reinterpret historical evidence.

Merged Cleanup already has exact Permit binding, single consumption and a
controlled send boundary. Its `taskRef` is administrative scope, not Claim proof.
Requiring the source development task to remain claimed would conflict with
Cleanup's correct refusal to delete a branch still needed by that task.

## Decision

1. Keep current Cleanup **Permit-only**. A future **separate** action,
   `pr.cleanup_branch_claimed.v1`, will require Permit plus a Claim on an
   independent cleanup task. This ADR neither registers nor enables that action.
2. Select `services/task-control/` as a future independent Go/PostgreSQL
   authority. GitHub owns task business facts; PostgreSQL owns the admitted
   Claim slot, epochs/revisions, receipts, reservations and outbox. Comments,
   labels, Graph and TUI are projections, never a second current authority.
3. First deployment is one Linux/WSL2 host. Kernel peer credentials must match
   an administrator-controlled immutable run-session mapping. Every admission
   checks current session/generation, expiry and revocation. A connection UID
   alone, request body or local file cannot establish runtime/run identity.
4. Agents and effect Brokers authenticate as different principals. A Broker
   acts for an Agent only through an authority-stored scoped delegation and
   one-use reservation; it cannot manufacture an Agent from request fields.
5. Claim ID, task reassignment epoch, transition revision and authority/routing
   generation remain distinct. Preserve terminal slot history. Idempotent
   operations return the original request-bound receipt; conflicts never
   automatically retry against a newly read revision.
6. Use the C0 [authority-time and recovery contract](../contracts/task-claim-v2-c0.md#authority-time-and-recovery)
   as the single specification for lock-time admission and restored-authority fencing.
7. Preserve `issue_task_snapshot.v1`; introduce a separate definition identity
   under the C0 [definition and byte profile](../contracts/task-claim-v2-c0.md#definition-digest-and-execution-admission).
   Historical ownership is never upgraded by inference.
8. Keep high-privilege external credentials in the controlled effect Broker.
   Before cutover, disable every old producer and credential route for that
   scope and prove denial. New namespaces, version fields and UI warnings do
   not fence old writers. Rollback closes admission and drains v2; it never
   re-enables a bypass or deletes unresolved history.

### Key interfaces and limits

The [C0 contract](../contracts/task-claim-v2-c0.md) owns request/receipt shapes,
admission predicates, authority time, definition digests and the final controlled
send boundary. Its [Reference schema](../../reference/schemas/task-claim/task-claim-v2-c0.schema.json)
and [data vectors](../../reference/vectors/task-claim/task-claim-v2-c0-vectors.json)
are the machine authorities. This ADR records why that authority split was
selected; it does not define a second version of those mechanisms.

External GitHub effects remain outside the PostgreSQL transaction. Unknown
results require reconciliation. Expected-SHA deletion retains its documented
same-name/same-SHA ABA limitation.

## Alternatives Considered

| Alternative                                         | Benefit                                                     | Reason not selected for this workstream                                                                                                     |
| --------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Extend legacy comments/ref presence as strong proof | Small apparent change, existing Task Loop remains available | Cannot supply current exact run/generation authentication or execution-side fencing; would overclaim historical evidence                    |
| Git record commits plus expected-head CAS           | Useful state-chain primitive; avoids initial service        | Still needs trusted sessions/time, rollback generation and effect fencing; Go/PostgreSQL is the approved long-term authority                |
| Remote authenticated Claim service immediately      | Broader deployment                                          | Adds unreviewed network/session/control-plane scope. First version deliberately single-host; remote support needs a later accepted decision |
| Make #418 wait for Claim v2 or change its action    | One apparent authorization concept                          | Conflates Permit and Claim, changes a delivered contract and delays independent qualification                                               |

## Consequences and Performance

Positive: explicit subject/run binding, durable generations, one transactional
winner, recoverable operation receipts and a truthful separation of Claim from
permission. Negative: administrator session/credential setup, database and Broker
availability, per-operation authority reads, migration coordination and retained
history. No latency/throughput claim is qualified; C2 must measure lock waits,
receipt/outbox size and admission budgets before deployment. Bound all requests,
reads, connection lifetime and lock waits; never extend an expired lease to meet
an availability target.

The trust model does not protect against root, sudo/Docker access, shared service
UIDs or a malicious process inside the same authorized run. Those are deployment
violations, not reasons to downgrade checks. No auto-failover or cloned active
authority is supported. Restored state cannot self-activate.

## CDD Requirements Addressed

| Project-owned CDD requirement                         | Response                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| GitHub Task Loop: identity-bound single winner        | Authenticated session, transactional slot CAS and distinct run/epoch/revision             |
| Work outside canonical checkout, observable ownership | Separate runtime session and honest legacy/v2 projection; checkout alone is not authority |
| Completion reconciles Issue and PR evidence           | Authoritative receipts/outbox and precise delivery binding, not automatic Issue closure   |
| PR review/merge: controlled destructive effect        | Independent claimed action; retain Permit-only action and source-task/dependency blockers |

This project uses Issues, not an assigned Story/TR registry. No synthetic TR IDs,
Source framework registry or implementation readiness is created by this ADR.

## Migration Plan

Use the C0 [implementation sequence](../contracts/task-claim-v2-c0.md#implementation-sequence-and-ownership)
and [migration/writer-fence protocol](../contracts/task-claim-v2-c0.md#migration-and-writer-fence)
for the complete consumer inventory, cutover conditions and rollback behavior.
Acceptance of this architectural direction does not authorize those later
implementation or deployment steps.

## Validation and Review Gates

- Full-mode independent technical-director and architecture/security review is a
  separate gate from decision acceptance. The QA ledger records those full
  reviews for the R5 four-file input set only, and states that they do not
  accept ADR-0005. R6 records an independent read-only source review
  (`ADEQUATE`) and a read-only BOM follow-up review, not a full-mode
  technical-director and architecture/security review of the exact R6 retained
  bytes. The 2026-11-30 acceptance above is the separate decision record for
  the C0 single-host architecture decision only. It does not accept the C0
  contract, schema or vectors or close their full-mode review gate. No
  full-mode review of the exact R6 retained bytes is recorded, and this gate
  is not closed.
- C1–C3 remain blocked backlog tasks until their predecessors, review
  obligations and scopes close.
- Independent TS/Go vectors, concurrency/ABA, lock-wait expiry, response loss,
  stale/delegated subject denial, restart and old-backup refusal.
- Actual OS/credential fencing and GitHub qualification distinct from local
  regression, hosted CI, human GitHub review, merge and release.

No C1 service code, SQL migration, new action registration, identity or live
effect was performed as part of this accepted architecture decision.
