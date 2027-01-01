package hostmodulecontrol

import (
	"context"
	"encoding/json"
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
	first, err := store.ClaimTransition(ctx, request.TransitionID, "host-a", 60)
	if err != nil || first.FencingToken != 1 {
		t.Fatalf("first claim=%+v err=%v", first, err)
	}
	if pending, err := store.ListPendingTransitions(ctx, "host-a"); err != nil || len(pending) != 0 {
		t.Fatalf("active lease was listed as pending: %+v err=%v", pending, err)
	}
	if _, err := store.ClaimTransition(ctx, request.TransitionID, "host-a", 60); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("active lease was reclaimed: %v", err)
	}

	now = leaseUntil
	pending, err := store.ListPendingTransitions(ctx, "host-a")
	if err != nil || len(pending) != 1 || pending[0].Status != StatusClaimed {
		t.Fatalf("expired lease not listed: %+v err=%v", pending, err)
	}
	second, err := store.ClaimTransition(ctx, request.TransitionID, "host-a", 60)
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
	now = now.Add(time.Minute)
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

func TestMemoryStoreCatalogPoliciesNormalizationAndRejectionReference(t *testing.T) {
	ctx := context.Background()
	store := NewMemoryStore()
	now := time.Date(2026, 2, 3, 4, 5, 6, 0, time.UTC)
	store.now = func() time.Time { return now }
	entry := CatalogEntry{
		ModuleID: "test.auto", Version: "1.0.0", Description: "Automatic module",
		Digest: "sha256:" + strings.Repeat("a", 64), Replaceable: false, RequiresApproval: false,
		RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
	}
	if _, err := store.PutCatalog(ctx, entry); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateTransition(ctx, TransitionRequest{
		TransitionID: "replace-forbidden", ModuleID: entry.ModuleID, Version: entry.Version,
		Action: "replace", HostID: "host-a",
	}); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("non-replaceable module accepted replace: %v", err)
	}
	if _, err := store.GetTransition(ctx, "replace-forbidden"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("rejected replace was persisted: %v", err)
	}

	created, err := store.CreateTransition(ctx, TransitionRequest{
		TransitionID: "auto-1", ModuleID: entry.ModuleID, Version: entry.Version,
		Action: "activate", HostID: "  host-a  ",
	})
	if err != nil || created.Status != StatusApproved || created.HostID != "host-a" {
		t.Fatalf("automatic transition=%+v err=%v", created, err)
	}
	encoded, err := json.Marshal(created)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), `"leaseExpiresAt"`) {
		t.Fatalf("unleased transition serialized leaseExpiresAt: %s", encoded)
	}
	pending, err := store.ListPendingTransitions(ctx, " host-a ")
	if err != nil || len(pending) != 1 || pending[0].TransitionID != "auto-1" {
		t.Fatalf("trimmed pending lookup=%+v err=%v", pending, err)
	}
	claimed, err := store.ClaimTransition(ctx, "auto-1", " host-a ", 30)
	if err != nil || claimed.HostID != "host-a" || claimed.LeaseExpiresAt == nil ||
		!claimed.LeaseExpiresAt.Equal(now.Add(30*time.Second)) {
		t.Fatalf("canonical claim=%+v err=%v", claimed, err)
	}
	generation := 1
	if applied, err := store.CompleteTransition(ctx, "auto-1", " host-a ", claimed.FencingToken, "applied", generation, "active", ""); err != nil ||
		applied.Status != StatusApplied {
		t.Fatalf("canonical result=%+v err=%v", applied, err)
	}

	approvalEntry := CatalogEntry{
		ModuleID: "test.approval", Version: "1.0.0", Description: "Approval-required module",
		Digest: "sha256:" + strings.Repeat("b", 64), Replaceable: true, RequiresApproval: true,
		RequiredCapabilities: []string{}, Effects: []string{}, Risk: "medium",
	}
	if _, err := store.PutCatalog(ctx, approvalEntry); err != nil {
		t.Fatal(err)
	}
	for index, reference := range []string{"approval-reject", "HOST_MODULE_APPROVAL_UNAVAILABLE"} {
		transitionID := "rejected-" + string(rune('a'+index))
		if _, err := store.CreateTransition(ctx, TransitionRequest{
			TransitionID: transitionID, ModuleID: approvalEntry.ModuleID, Version: approvalEntry.Version,
			Action: "activate", HostID: "host-a",
		}); err != nil {
			t.Fatal(err)
		}
		rejected, err := store.DecideTransition(ctx, transitionID, false, reference)
		if err != nil || rejected.Status != StatusRejected || rejected.ApprovalRef != reference ||
			rejected.ErrorCode != "HOST_MODULE_APPROVAL_DENIED" {
			t.Fatalf("rejected reference %q: record=%+v err=%v", reference, rejected, err)
		}
		if replay, err := store.DecideTransition(ctx, transitionID, false, reference); err != nil ||
			replay.Status != StatusRejected || replay.ApprovalRef != reference {
			t.Fatalf("idempotent rejected reference %q: record=%+v err=%v", reference, replay, err)
		}
		if _, err := store.DecideTransition(ctx, transitionID, false, "different-reference"); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("different rejection reference accepted: %v", err)
		}
	}
}

func TestMemoryStoreDesiredStateGenerationIsMonotonic(t *testing.T) {
	ctx := context.Background()
	store := NewMemoryStore()
	now := time.Date(2026, 2, 3, 4, 5, 6, 0, time.UTC)
	store.now = func() time.Time { return now }
	for index, version := range []string{"1.0.0", "1.1.0", "2.0.0"} {
		if _, err := store.PutCatalog(ctx, CatalogEntry{
			ModuleID: "test.generation", Version: version, Description: "Generation module",
			Digest: "sha256:" + strings.Repeat(string(rune('c'+index)), 64), Replaceable: true, RequiresApproval: false,
			RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
		}); err != nil {
			t.Fatal(err)
		}
	}
	type completion struct {
		id         string
		version    string
		action     string
		generation int
	}
	completions := []completion{
		{id: "generation-new", version: "2.0.0", action: "replace", generation: 2},
		{id: "generation-old", version: "1.0.0", action: "activate", generation: 1},
		{id: "generation-equal", version: "1.1.0", action: "replace", generation: 2},
		{id: "generation-latest", version: "2.0.0", action: "replace", generation: 3},
	}
	for _, item := range completions {
		created, err := store.CreateTransition(ctx, TransitionRequest{
			TransitionID: item.id, ModuleID: "test.generation", Version: item.version,
			Action: item.action, HostID: "host-a",
		})
		if err != nil || created.Status != StatusApproved {
			t.Fatalf("create %s=%+v err=%v", item.id, created, err)
		}
		claimed, err := store.ClaimTransition(ctx, item.id, "host-a", 60)
		if err != nil {
			t.Fatalf("claim %s: %v", item.id, err)
		}
		completed, err := store.CompleteTransition(ctx, item.id, "host-a", claimed.FencingToken, "applied", item.generation, "active", "")
		if err != nil || completed.Status != StatusApplied || completed.Generation != item.generation {
			t.Fatalf("complete %s=%+v err=%v", item.id, completed, err)
		}
	}
	desired, err := store.DesiredState(ctx)
	if err != nil || len(desired) != 1 {
		t.Fatalf("desired=%+v err=%v", desired, err)
	}
	if desired[0].TransitionID != "generation-latest" || desired[0].Generation != 3 ||
		desired[0].Version != "2.0.0" || desired[0].State != "active" {
		t.Fatalf("stale generation regressed desired state: %+v", desired[0])
	}
}

func TestMemoryStoreOrderingMatchesCanonicalTuple(t *testing.T) {
	ctx := context.Background()
	store := NewMemoryStore()
	store.now = func() time.Time { return time.Date(2026, 2, 3, 4, 5, 6, 0, time.UTC) }
	for _, entry := range []CatalogEntry{
		{ModuleID: "a.b", Version: "1.0.0"},
		{ModuleID: "a", Version: "1.1.0"},
		{ModuleID: "a", Version: "1.0.0"},
		{ModuleID: "order.mod", Version: "1.0.0"},
	} {
		entry.Description = "Ordering module"
		entry.Digest = "sha256:" + strings.Repeat("d", 64)
		entry.Replaceable = true
		entry.RequiresApproval = entry.ModuleID == "order.mod"
		entry.RequiredCapabilities = []string{}
		entry.Effects = []string{}
		entry.Risk = "low"
		if _, err := store.PutCatalog(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	catalog, err := store.ListCatalog(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var catalogKeys []string
	for _, entry := range catalog {
		catalogKeys = append(catalogKeys, CatalogKey(entry))
	}
	if got, want := strings.Join(catalogKeys, ","), "a@1.0.0,a@1.1.0,a.b@1.0.0,order.mod@1.0.0"; got != want {
		t.Fatalf("catalog ordering=%s, want %s", got, want)
	}
	for _, transitionID := range []string{"pending-z", "pending-a"} {
		if _, err := store.CreateTransition(ctx, TransitionRequest{
			TransitionID: transitionID, ModuleID: "order.mod", Version: "1.0.0",
			Action: "activate", HostID: "host-a",
		}); err != nil {
			t.Fatal(err)
		}
	}
	pending, err := store.ListPendingTransitions(ctx, "host-a")
	if err != nil || len(pending) != 2 || pending[0].TransitionID != "pending-a" || pending[1].TransitionID != "pending-z" {
		t.Fatalf("pending ordering=%+v err=%v", pending, err)
	}
}

func TestMemoryStoreValidationOrderMatchesPostgresContract(t *testing.T) {
	ctx := context.Background()
	store := NewMemoryStore()
	if _, err := store.CompleteTransition(ctx, "missing", "host-a", 1, "invalid", 0, "", ""); err == nil {
		t.Fatal("invalid outcome for missing transition was accepted")
	} else {
		var domain *Error
		if !errors.As(err, &domain) || domain.Status != 400 || domain.Code != "HOST_MODULE_RESULT_INVALID" {
			t.Fatalf("invalid outcome did not win validation order: %v", err)
		}
	}
	entry := CatalogEntry{
		ModuleID: "test.order", Version: "1.0.0", Description: "Ordering",
		Digest: "sha256:" + strings.Repeat("a", 64), Replaceable: false, RequiresApproval: false,
		RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
	}
	if _, err := store.PutCatalog(ctx, entry); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateTransition(ctx, TransitionRequest{
		TransitionID: "order-existing", ModuleID: entry.ModuleID, Version: entry.Version,
		Action: "activate", HostID: "host-a",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateTransition(ctx, TransitionRequest{
		TransitionID: "order-existing", ModuleID: entry.ModuleID, Version: entry.Version,
		Action: "replace", HostID: "host-a",
	}); !errors.Is(err, ErrNotReplaceable) {
		t.Fatalf("catalog policy did not take precedence over transition conflict: %v", err)
	}
}

func TestNormalizeCompletionErrorOnlyAppliesToFailedTransitions(t *testing.T) {
	for _, applied := range []string{"", "ok", "HOST_MODULE_SAFE_CODE"} {
		if got := NormalizeCompletionError("applied", applied); got != "" {
			t.Fatalf("applied errorCode %q normalized to %q", applied, got)
		}
	}
	for input, want := range map[string]string{
		"":                      "HOST_MODULE_TRANSITION_FAILED",
		"not-a-safe-code":       "HOST_MODULE_TRANSITION_FAILED",
		"HOST_MODULE_SAFE_CODE": "HOST_MODULE_SAFE_CODE",
	} {
		if got := NormalizeCompletionError("failed", input); got != want {
			t.Fatalf("failed errorCode %q normalized to %q want %q", input, got, want)
		}
	}
}
