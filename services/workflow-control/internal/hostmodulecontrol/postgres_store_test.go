package hostmodulecontrol_test

import (
	"context"
	"errors"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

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
	if _, err := store.ClaimTransition(ctx, active.TransitionID, "host-b", 60); !errors.Is(err, hostmodulecontrol.ErrInvalidState) {
		t.Fatalf("approval claimed by wrong host: %v", err)
	}
	claimed, err := store.ClaimTransition(ctx, active.TransitionID, "host-a", 60)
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
		desired[0].TransitionID != active.TransitionID || desired[0].Generation != 1 {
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
	first, err := store.ClaimTransition(ctx, lease.TransitionID, "host-b", 60)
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
	second, err := store.ClaimTransition(ctx, lease.TransitionID, "host-b", 60)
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
	decision, err := store.DecideTransition(ctx, rejected.TransitionID, false, "approval-reject")
	if err != nil || decision.Status != hostmodulecontrol.StatusRejected ||
		decision.ErrorCode != "HOST_MODULE_APPROVAL_DENIED" || decision.ApprovalRef != "approval-reject" {
		t.Fatalf("reject=%+v err=%v", decision, err)
	}
	if replay, err := store.DecideTransition(ctx, rejected.TransitionID, false, "approval-reject"); err != nil ||
		replay.Status != hostmodulecontrol.StatusRejected || replay.ApprovalRef != "approval-reject" {
		t.Fatalf("idempotent reject=%+v err=%v", replay, err)
	}
	if _, err := store.DecideTransition(ctx, rejected.TransitionID, false, "another-ref"); !errors.Is(err, hostmodulecontrol.ErrInvalidState) {
		t.Fatalf("different rejection reference accepted: %v", err)
	}
}

func TestPostgresStoreCatalogPolicyGenerationAndCanonicalOrdering(t *testing.T) {
	pool := testsupport.OpenPostgres(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	workspace := "workspace.host.control.invariants"
	store := hostmodulecontrol.NewPostgresStore(pool, workspace)
	entries := []hostmodulecontrol.CatalogEntry{
		{
			ModuleID: "a", Version: "1.0.0", Description: "Non-replaceable",
			Digest: "sha256:" + strings.Repeat("1", 64), Replaceable: false, RequiresApproval: false,
			RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
		},
		{
			ModuleID: "a.b", Version: "1.0.0", Description: "Replaceable",
			Digest: "sha256:" + strings.Repeat("2", 64), Replaceable: true, RequiresApproval: false,
			RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
		},
		{
			ModuleID: "order.mod", Version: "1.0.0", Description: "Approval required",
			Digest: "sha256:" + strings.Repeat("3", 64), Replaceable: true, RequiresApproval: true,
			RequiredCapabilities: []string{}, Effects: []string{}, Risk: "medium",
		},
	}
	for index, version := range []string{"1.0.0", "1.1.0", "2.0.0"} {
		entries = append(entries, hostmodulecontrol.CatalogEntry{
			ModuleID: "test.generation", Version: version, Description: "Generation module",
			Digest: "sha256:" + strings.Repeat(string(rune('4'+index)), 64), Replaceable: true, RequiresApproval: false,
			RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
		})
	}
	for _, entry := range entries {
		if _, err := store.PutCatalog(ctx, entry); err != nil {
			t.Fatalf("put catalog %s: %v", hostmodulecontrol.CatalogKey(entry), err)
		}
	}
	catalog, err := store.ListCatalog(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var catalogKeys []string
	for _, entry := range catalog {
		catalogKeys = append(catalogKeys, hostmodulecontrol.CatalogKey(entry))
	}
	if got, want := strings.Join(catalogKeys, ","),
		"a@1.0.0,a.b@1.0.0,order.mod@1.0.0,test.generation@1.0.0,test.generation@1.1.0,test.generation@2.0.0"; got != want {
		t.Fatalf("catalog ordering=%s, want %s", got, want)
	}
	if _, err := store.CreateTransition(ctx, hostmodulecontrol.TransitionRequest{
		TransitionID: "replace-forbidden", ModuleID: "a", Version: "1.0.0",
		Action: "replace", HostID: "host-a",
	}); !errors.Is(err, hostmodulecontrol.ErrNotReplaceable) {
		t.Fatalf("non-replaceable module accepted replace: %v", err)
	}
	if _, err := store.GetTransition(ctx, "replace-forbidden"); !errors.Is(err, hostmodulecontrol.ErrNotFound) {
		t.Fatalf("rejected replace was persisted: %v", err)
	}

	automatic, err := store.CreateTransition(ctx, hostmodulecontrol.TransitionRequest{
		TransitionID: "auto-approved", ModuleID: "a", Version: "1.0.0",
		Action: "activate", HostID: "  host-a  ",
	})
	if err != nil || automatic.Status != hostmodulecontrol.StatusApproved || automatic.HostID != "host-a" {
		t.Fatalf("automatic transition=%+v err=%v", automatic, err)
	}
	if _, err := store.CreateTransition(ctx, hostmodulecontrol.TransitionRequest{
		TransitionID: automatic.TransitionID, ModuleID: "a", Version: "1.0.0",
		Action: "replace", HostID: "host-a",
	}); !errors.Is(err, hostmodulecontrol.ErrNotReplaceable) {
		t.Fatalf("catalog policy did not take precedence over transition conflict: %v", err)
	}
	if _, err := store.CompleteTransition(ctx, "missing", "host-a", 1, "invalid", 0, "", ""); err == nil {
		t.Fatal("invalid outcome for missing transition was accepted")
	} else {
		var domain *hostmodulecontrol.Error
		if !errors.As(err, &domain) || domain.Status != 400 || domain.Code != "HOST_MODULE_RESULT_INVALID" {
			t.Fatalf("invalid outcome did not win validation order: %v", err)
		}
	}
	claimed, err := store.ClaimTransition(ctx, automatic.TransitionID, " host-a ", 60)
	if err != nil || claimed.Status != hostmodulecontrol.StatusClaimed || claimed.HostID != "host-a" ||
		claimed.LeaseExpiresAt == nil {
		t.Fatalf("canonical claim=%+v err=%v", claimed, err)
	}

	for _, transitionID := range []string{"pending-z", "pending-a"} {
		if _, err := store.CreateTransition(ctx, hostmodulecontrol.TransitionRequest{
			TransitionID: transitionID, ModuleID: "order.mod", Version: "1.0.0",
			Action: "activate", HostID: "host-order",
		}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `
		UPDATE host_module_control_transitions
		SET created_at = '2026-02-03T04:05:06Z'
		WHERE workspace_id=$1 AND transition_id IN ('pending-z','pending-a')`, workspace); err != nil {
		t.Fatal(err)
	}
	pending, err := store.ListPendingTransitions(ctx, " host-order ")
	if err != nil || len(pending) != 2 || pending[0].TransitionID != "pending-a" || pending[1].TransitionID != "pending-z" {
		t.Fatalf("pending ordering=%+v err=%v", pending, err)
	}

	type completion struct {
		id, version, action string
		generation          int
	}
	completions := []completion{
		{"generation-new", "2.0.0", "replace", 2},
		{"generation-old", "1.0.0", "activate", 1},
		{"generation-equal", "1.1.0", "replace", 2},
		{"generation-latest", "2.0.0", "replace", 3},
	}
	for _, item := range completions {
		created, err := store.CreateTransition(ctx, hostmodulecontrol.TransitionRequest{
			TransitionID: item.id, ModuleID: "test.generation", Version: item.version,
			Action: item.action, HostID: "host-generation",
		})
		if err != nil || created.Status != hostmodulecontrol.StatusApproved {
			t.Fatalf("create %s=%+v err=%v", item.id, created, err)
		}
		lease, err := store.ClaimTransition(ctx, item.id, "host-generation", 60)
		if err != nil {
			t.Fatalf("claim %s: %v", item.id, err)
		}
		completed, err := store.CompleteTransition(ctx, item.id, "host-generation", lease.FencingToken, "applied", item.generation, "active", "")
		if err != nil || completed.Status != hostmodulecontrol.StatusApplied || completed.Generation != item.generation {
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

	for index, reference := range []string{"approval-reject", "HOST_MODULE_APPROVAL_UNAVAILABLE"} {
		transitionID := "rejected-" + string(rune('a'+index))
		if _, err := store.CreateTransition(ctx, hostmodulecontrol.TransitionRequest{
			TransitionID: transitionID, ModuleID: "order.mod", Version: "1.0.0",
			Action: "activate", HostID: "host-rejected",
		}); err != nil {
			t.Fatal(err)
		}
		rejected, err := store.DecideTransition(ctx, transitionID, false, reference)
		if err != nil || rejected.Status != hostmodulecontrol.StatusRejected || rejected.ApprovalRef != reference ||
			rejected.ErrorCode != "HOST_MODULE_APPROVAL_DENIED" {
			t.Fatalf("rejected reference %q: record=%+v err=%v", reference, rejected, err)
		}
		if replay, err := store.DecideTransition(ctx, transitionID, false, reference); err != nil ||
			replay.ApprovalRef != reference || replay.ErrorCode != "HOST_MODULE_APPROVAL_DENIED" {
			t.Fatalf("idempotent rejected reference %q: record=%+v err=%v", reference, replay, err)
		}
		if _, err := store.DecideTransition(ctx, transitionID, false, "different-reference"); !errors.Is(err, hostmodulecontrol.ErrInvalidState) {
			t.Fatalf("different rejection reference accepted: %v", err)
		}
	}
}

type cancelHostModuleCompletionTracer struct {
	cancel context.CancelFunc
}

func (tracer *cancelHostModuleCompletionTracer) TraceQueryStart(
	ctx context.Context,
	_ *pgx.Conn,
	data pgx.TraceQueryStartData,
) context.Context {
	if tracer.cancel != nil && strings.Contains(data.SQL, "UPDATE host_module_control_transitions") &&
		strings.Contains(data.SQL, "SET status=$5") {
		tracer.cancel()
		tracer.cancel = nil
	}
	return ctx
}

func (*cancelHostModuleCompletionTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {
}

func TestPostgresStoreCancelledCompletionRollsBackAndKeepsPoolUsable(t *testing.T) {
	tracer := &cancelHostModuleCompletionTracer{}
	pool := testsupport.OpenPostgresWithTracer(t, tracer)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	store := hostmodulecontrol.NewPostgresStore(pool, "workspace.host.control.cancel")
	entry := hostmodulecontrol.CatalogEntry{
		ModuleID: "test.cancel", Version: "1.0.0", Description: "Cancellation rollback",
		Digest: "sha256:" + strings.Repeat("a", 64), Replaceable: true, RequiresApproval: false,
		RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
	}
	if _, err := store.PutCatalog(ctx, entry); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateTransition(ctx, hostmodulecontrol.TransitionRequest{
		TransitionID: "cancel-complete", ModuleID: entry.ModuleID, Version: entry.Version,
		Action: "activate", HostID: "host-cancel",
	}); err != nil {
		t.Fatal(err)
	}
	claimed, err := store.ClaimTransition(ctx, "cancel-complete", "host-cancel", 60)
	if err != nil {
		t.Fatal(err)
	}
	requestCtx, requestCancel := context.WithCancel(ctx)
	tracer.cancel = requestCancel
	if _, err := store.CompleteTransition(
		requestCtx, "cancel-complete", "host-cancel", claimed.FencingToken, "applied", 1, "active", "",
	); err == nil {
		t.Fatal("cancelled completion unexpectedly succeeded")
	}
	unchanged, err := store.GetTransition(ctx, "cancel-complete")
	if err != nil || unchanged.Status != hostmodulecontrol.StatusClaimed || unchanged.Outcome != "" {
		t.Fatalf("cancelled completion was not rolled back: %+v err=%v", unchanged, err)
	}
	completed, err := store.CompleteTransition(
		ctx, "cancel-complete", "host-cancel", claimed.FencingToken, "applied", 1, "active", "",
	)
	if err != nil || completed.Status != hostmodulecontrol.StatusApplied {
		t.Fatalf("pool unusable after cancelled completion: %+v err=%v", completed, err)
	}
}

func TestPostgresStoreClaimWorksWithDefaultPgxProtocol(t *testing.T) {
	simplePool := testsupport.OpenPostgres(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var schema string
	if err := simplePool.QueryRow(ctx, "SELECT current_schema()").Scan(&schema); err != nil {
		t.Fatalf("resolve test schema: %v", err)
	}
	baseDatabaseURL := os.Getenv("DATABASE_URL")
	parsedURL, err := url.Parse(baseDatabaseURL)
	if err != nil {
		t.Fatal(err)
	}
	query := parsedURL.Query()
	query.Set("search_path", schema)
	parsedURL.RawQuery = query.Encode()
	config, err := pgxpool.ParseConfig(parsedURL.String())
	if err != nil {
		t.Fatal(err)
	}
	if config.ConnConfig.DefaultQueryExecMode == pgx.QueryExecModeSimpleProtocol {
		t.Fatal("default protocol regression pool must not force SimpleProtocol")
	}
	defaultPool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(defaultPool.Close)
	store := hostmodulecontrol.NewPostgresStore(defaultPool, "workspace.host.control.default-protocol")
	entry := hostmodulecontrol.CatalogEntry{
		ModuleID: "test.protocol", Version: "1.0.0", Description: "Default pgx protocol",
		Digest: "sha256:" + strings.Repeat("a", 64), Replaceable: true, RequiresApproval: false,
		RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
	}
	if _, err := store.PutCatalog(ctx, entry); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateTransition(ctx, hostmodulecontrol.TransitionRequest{
		TransitionID: "default-protocol-claim", ModuleID: entry.ModuleID, Version: entry.Version,
		Action: "activate", HostID: "host-default",
	}); err != nil {
		t.Fatal(err)
	}
	claimed, err := store.ClaimTransition(ctx, "default-protocol-claim", "host-default", 60)
	if err != nil || claimed.Status != hostmodulecontrol.StatusClaimed || claimed.FencingToken != 1 ||
		claimed.LeaseExpiresAt == nil {
		t.Fatalf("default pgx protocol claim failed: %+v err=%v", claimed, err)
	}
	if _, err := store.ClaimTransition(ctx, "default-protocol-claim", "host-default", 60); !errors.Is(err, hostmodulecontrol.ErrInvalidState) {
		t.Fatalf("active lease reclaim did not return invalid state: %v", err)
	}
}
