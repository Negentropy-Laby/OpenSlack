package hostmodulecontrol_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/hostmodulecontrol"
	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/testsupport"
)

func TestPostgresStoreLifecycleIdempotencyAndFencing(t *testing.T) {
	pool := testsupport.OpenPostgres(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	store := hostmodulecontrol.NewPostgresStore(pool, "workspace.host.control.test")
	other := hostmodulecontrol.NewPostgresStore(pool, "workspace.host.control.other")
	entry := hostmodulecontrol.CatalogEntry{
		ModuleID: "test.feature", Version: "1.0.0", Description: "Test feature",
		Digest: "sha256:" + strings.Repeat("e", 64), Replaceable: true, RequiresApproval: true,
		RequiredCapabilities: []string{"test.capability"}, Effects: []string{"host_module.transition"}, Risk: "medium",
	}
	if _, err := store.PutCatalog(ctx, entry); err != nil {
		t.Fatalf("put catalog: %v", err)
	}
	if _, err := store.PutCatalog(ctx, entry); err != nil {
		t.Fatalf("idempotent put catalog: %v", err)
	}
	changed := entry
	changed.Description = "Changed feature"
	if _, err := store.PutCatalog(ctx, changed); !errors.Is(err, hostmodulecontrol.ErrConflict) {
		t.Fatalf("conflicting catalog write: %v", err)
	}
	if items, err := store.ListCatalog(ctx); err != nil || len(items) != 1 || items[0].ModuleID != entry.ModuleID {
		t.Fatalf("listed catalog=%+v err=%v", items, err)
	}
	if items, err := other.ListCatalog(ctx); err != nil || len(items) != 0 {
		t.Fatalf("other workspace saw catalog=%+v err=%v", items, err)
	}

	active := hostmodulecontrol.TransitionRequest{
		TransitionID: "txn-active", ModuleID: "test.feature", Version: "1.0.0",
		Action: "activate", HostID: "host-a", WorkflowRunID: "run-1", WorkflowStepID: "step-1",
	}
	created, err := store.CreateTransition(ctx, active)
	if err != nil || created.Status != hostmodulecontrol.StatusPendingApproval {
		t.Fatalf("create=%+v err=%v", created, err)
	}
	if replay, err := store.CreateTransition(ctx, active); err != nil || !replay.CreatedAt.Equal(created.CreatedAt) {
		t.Fatalf("idempotent create=%+v err=%v", replay, err)
	}
	conflict := active
	conflict.Action = "replace"
	if _, err := store.CreateTransition(ctx, conflict); !errors.Is(err, hostmodulecontrol.ErrConflict) {
		t.Fatalf("conflicting create: %v", err)
	}
	if _, err := other.GetTransition(ctx, active.TransitionID); !errors.Is(err, hostmodulecontrol.ErrNotFound) {
		t.Fatalf("other workspace saw transition: %v", err)
	}
	approved, err := store.DecideTransition(ctx, active.TransitionID, true, "approval-1")
	if err != nil || approved.Status != hostmodulecontrol.StatusApproved || approved.ApprovalRef != "approval-1" {
		t.Fatalf("approve=%+v err=%v", approved, err)
	}
	if replay, err := store.DecideTransition(ctx, active.TransitionID, true, "approval-1"); err != nil || replay.Status != hostmodulecontrol.StatusApproved {
		t.Fatalf("idempotent approve=%+v err=%v", replay, err)
	}
	if _, err := store.DecideTransition(ctx, active.TransitionID, true, "approval-2"); !errors.Is(err, hostmodulecontrol.ErrInvalidState) {
		t.Fatalf("conflicting approval: %v", err)
	}
	if _, err := store.ClaimTransition(ctx, active.TransitionID, "host-b", time.Now().Add(time.Minute)); !errors.Is(err, hostmodulecontrol.ErrInvalidState) {
		t.Fatalf("approval claimed by wrong host: %v", err)
	}
	claimed, err := store.ClaimTransition(ctx, active.TransitionID, "host-a", time.Now().Add(time.Minute))
	if err != nil || claimed.Status != hostmodulecontrol.StatusClaimed || claimed.FencingToken != 1 {
		t.Fatalf("claim=%+v err=%v", claimed, err)
	}
	applied, err := store.CompleteTransition(ctx, active.TransitionID, "host-a", claimed.FencingToken, "applied", 1, "active", "")
	if err != nil || applied.Status != hostmodulecontrol.StatusApplied || applied.Outcome != "applied" {
		t.Fatalf("complete=%+v err=%v", applied, err)
	}
	replayed, err := store.CompleteTransition(ctx, active.TransitionID, "host-a", claimed.FencingToken, "applied", 1, "active", "")
	if err != nil || replayed.Status != hostmodulecontrol.StatusApplied || !replayed.UpdatedAt.Equal(applied.UpdatedAt) {
		t.Fatalf("idempotent complete=%+v err=%v", replayed, err)
	}
	if _, err := store.CompleteTransition(ctx, active.TransitionID, "host-a", claimed.FencingToken, "failed", 1, "failed", ""); !errors.Is(err, hostmodulecontrol.ErrInvalidState) {
		t.Fatalf("conflicting terminal replay accepted: %v", err)
	}
	desired, err := store.DesiredState(ctx)
	if err != nil || len(desired) != 1 || desired[0].State != "active" || desired[0].HostID != "host-a" ||
		desired[0].TransitionID != active.TransitionID {
		t.Fatalf("desired state=%+v err=%v", desired, err)
	}
	if desired, err := other.DesiredState(ctx); err != nil || len(desired) != 0 {
		t.Fatalf("other workspace saw desired state=%+v err=%v", desired, err)
	}

	lease := hostmodulecontrol.TransitionRequest{
		TransitionID: "txn-lease", ModuleID: "test.feature", Version: "1.0.0",
		Action: "replace", HostID: "host-b",
	}
	if _, err := store.CreateTransition(ctx, lease); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DecideTransition(ctx, lease.TransitionID, true, "approval-lease"); err != nil {
		t.Fatal(err)
	}
	first, err := store.ClaimTransition(ctx, lease.TransitionID, "host-b", time.Now().Add(time.Minute))
	if err != nil || first.FencingToken != 1 {
		t.Fatalf("first lease claim=%+v err=%v", first, err)
	}
	if _, err := pool.Exec(ctx, `
		UPDATE host_module_control_transitions
		SET lease_expires_at = clock_timestamp() - interval '1 second'
		WHERE workspace_id=$1 AND transition_id=$2`,
		"workspace.host.control.test", lease.TransitionID); err != nil {
		t.Fatalf("expire lease: %v", err)
	}
	pending, err := store.ListPendingTransitions(ctx, "host-b")
	if err != nil || len(pending) != 1 || pending[0].TransitionID != lease.TransitionID ||
		pending[0].Status != hostmodulecontrol.StatusClaimed {
		t.Fatalf("expired lease pending=%+v err=%v", pending, err)
	}
	second, err := store.ClaimTransition(ctx, lease.TransitionID, "host-b", time.Now().Add(time.Minute))
	if err != nil || second.FencingToken != 2 || second.Status != hostmodulecontrol.StatusClaimed {
		t.Fatalf("reclaim=%+v err=%v", second, err)
	}
	if _, err := store.CompleteTransition(ctx, lease.TransitionID, "host-b", first.FencingToken, "applied", 2, "active", ""); !errors.Is(err, hostmodulecontrol.ErrInvalidState) {
		t.Fatalf("stale fencing token accepted: %v", err)
	}
	failed, err := store.CompleteTransition(ctx, lease.TransitionID, "host-b", second.FencingToken, "failed", 1, "failed", "not-a-code")
	if err != nil || failed.Status != hostmodulecontrol.StatusFailed || failed.ErrorCode != "HOST_MODULE_TRANSITION_FAILED" {
		t.Fatalf("failed result=%+v err=%v", failed, err)
	}
	if replay, err := store.CompleteTransition(ctx, lease.TransitionID, "host-b", second.FencingToken, "failed", 1, "failed", "not-a-code"); err != nil ||
		!replay.UpdatedAt.Equal(failed.UpdatedAt) {
		t.Fatalf("idempotent failed result=%+v err=%v", replay, err)
	}
	desired, err = store.DesiredState(ctx)
	if err != nil || len(desired) != 1 || desired[0].TransitionID != active.TransitionID || desired[0].State != "active" {
		t.Fatalf("failed replacement changed desired state=%+v err=%v", desired, err)
	}

	rejected := hostmodulecontrol.TransitionRequest{
		TransitionID: "txn-rejected", ModuleID: "test.feature", Version: "1.0.0",
		Action: "activate", HostID: "host-c",
	}
	if _, err := store.CreateTransition(ctx, rejected); err != nil {
		t.Fatal(err)
	}
	decision, err := store.DecideTransition(ctx, rejected.TransitionID, false, "HOST_MODULE_APPROVAL_DENIED_BY_TEST")
	if err != nil || decision.Status != hostmodulecontrol.StatusRejected ||
		decision.ErrorCode != "HOST_MODULE_APPROVAL_DENIED_BY_TEST" {
		t.Fatalf("reject=%+v err=%v", decision, err)
	}
	if replay, err := store.DecideTransition(ctx, rejected.TransitionID, false, "another-ref"); err != nil ||
		replay.Status != hostmodulecontrol.StatusRejected {
		t.Fatalf("idempotent reject=%+v err=%v", replay, err)
	}
}
