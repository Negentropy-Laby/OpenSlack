package hostmodulecontrol

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestMemoryStoreLeaseReclaimFencingAndResultIdempotency(t *testing.T) {
	ctx := context.Background()
	store := NewMemoryStore()
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	store.now = func() time.Time { return now }
	entry := CatalogEntry{
		ModuleID: "test.feature", Version: "1.0.0", Description: "Test feature",
		Digest: "sha256:" + strings.Repeat("d", 64), Replaceable: true, RequiresApproval: true,
		RequiredCapabilities: []string{}, Effects: []string{}, Risk: "medium",
	}
	if _, err := store.PutCatalog(ctx, entry); err != nil {
		t.Fatal(err)
	}
	request := TransitionRequest{
		TransitionID: "lease-1", ModuleID: "test.feature", Version: "1.0.0",
		Action: "replace", HostID: "host-a",
	}
	if _, err := store.CreateTransition(ctx, request); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DecideTransition(ctx, request.TransitionID, true, "approval-1"); err != nil {
		t.Fatal(err)
	}
	leaseUntil := now.Add(time.Minute)
	first, err := store.ClaimTransition(ctx, request.TransitionID, "host-a", leaseUntil)
	if err != nil || first.FencingToken != 1 {
		t.Fatalf("first claim=%+v err=%v", first, err)
	}
	if pending, err := store.ListPendingTransitions(ctx, "host-a"); err != nil || len(pending) != 0 {
		t.Fatalf("active lease was listed as pending: %+v err=%v", pending, err)
	}
	if _, err := store.ClaimTransition(ctx, request.TransitionID, "host-a", leaseUntil); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("active lease was reclaimed: %v", err)
	}

	now = leaseUntil
	pending, err := store.ListPendingTransitions(ctx, "host-a")
	if err != nil || len(pending) != 1 || pending[0].Status != StatusClaimed {
		t.Fatalf("expired lease not listed: %+v err=%v", pending, err)
	}
	second, err := store.ClaimTransition(ctx, request.TransitionID, "host-a", now.Add(time.Minute))
	if err != nil || second.FencingToken != 2 || second.Status != StatusClaimed {
		t.Fatalf("reclaim=%+v err=%v", second, err)
	}
	if _, err := store.CompleteTransition(ctx, request.TransitionID, "host-a", 1, "applied", 2, "active", ""); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("stale fencing token accepted: %v", err)
	}
	failed, err := store.CompleteTransition(ctx, request.TransitionID, "host-a", 2, "failed", 1, "failed", "not-a-code")
	if err != nil || failed.Status != StatusFailed || failed.ErrorCode != "HOST_MODULE_TRANSITION_FAILED" {
		t.Fatalf("failed transition=%+v err=%v", failed, err)
	}
	replayed, err := store.CompleteTransition(ctx, request.TransitionID, "host-a", 2, "failed", 1, "failed", "not-a-code")
	if err != nil || !replayed.UpdatedAt.Equal(failed.UpdatedAt) || replayed.Status != StatusFailed {
		t.Fatalf("idempotent failed result=%+v err=%v", replayed, err)
	}
	if _, err := store.CompleteTransition(ctx, request.TransitionID, "host-a", 2, "failed", 2, "failed", "not-a-code"); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("conflicting result replay accepted: %v", err)
	}
	if desired, err := store.DesiredState(ctx); err != nil || len(desired) != 0 {
		t.Fatalf("failed transition changed desired state: %+v err=%v", desired, err)
	}
}

func TestValidateCatalogEntryRequiresArrays(t *testing.T) {
	entry := CatalogEntry{
		ModuleID: "test.feature", Version: "1.0.0", Description: "Test feature",
		Digest: "sha256:" + strings.Repeat("d", 64), Risk: "low",
	}
	if err := ValidateCatalogEntry(entry); err == nil {
		t.Fatal("catalog entry without capability/effect arrays was accepted")
	}
	entry.RequiredCapabilities = []string{}
	entry.Effects = []string{}
	if err := ValidateCatalogEntry(entry); err != nil {
		t.Fatalf("valid empty arrays rejected: %v", err)
	}
}
