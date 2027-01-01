package hostmodulecontrol

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type PostgresStore struct {
	pool        *pgxpool.Pool
	workspaceID string
}

func NewPostgresStore(pool *pgxpool.Pool, workspaceID string) *PostgresStore {
	return &PostgresStore{pool: pool, workspaceID: workspaceID}
}

func (s *PostgresStore) Ping(ctx context.Context) error {
	return s.pool.Ping(ctx)
}

func (s *PostgresStore) PutCatalog(ctx context.Context, entry CatalogEntry) (CatalogEntry, error) {
	caps, err := json.Marshal(entry.RequiredCapabilities)
	if err != nil {
		return CatalogEntry{}, NewError(400, "HOST_MODULE_CATALOG_INVALID", "capabilities are invalid")
	}
	effects, err := json.Marshal(entry.Effects)
	if err != nil {
		return CatalogEntry{}, NewError(400, "HOST_MODULE_CATALOG_INVALID", "effects are invalid")
	}
	tag, err := s.pool.Exec(ctx, `
		INSERT INTO host_module_control_catalog
			(workspace_id, module_id, version, description, digest, replaceable, requires_approval, required_capabilities, effects, risk)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
		ON CONFLICT (workspace_id, module_id, version) DO NOTHING`,
		s.workspaceID, entry.ModuleID, entry.Version, entry.Description, entry.Digest,
		entry.Replaceable, entry.RequiresApproval, string(caps), string(effects), entry.Risk,
	)
	if err != nil {
		return CatalogEntry{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "catalog write failed")
	}
	if tag.RowsAffected() == 1 {
		return entry, nil
	}
	existing, err := s.getCatalog(ctx, entry.ModuleID, entry.Version)
	if err != nil {
		return CatalogEntry{}, err
	}
	if !reflect.DeepEqual(existing, entry) {
		return CatalogEntry{}, ErrConflict
	}
	return existing, nil
}

func (s *PostgresStore) ListCatalog(ctx context.Context) ([]CatalogEntry, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT module_id, version, description, digest, replaceable, requires_approval, required_capabilities, effects, risk
		FROM host_module_control_catalog WHERE workspace_id=$1
		ORDER BY module_id COLLATE "C", version COLLATE "C"`, s.workspaceID)
	if err != nil {
		return nil, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "catalog read failed")
	}
	defer rows.Close()
	result := make([]CatalogEntry, 0)
	for rows.Next() {
		entry, err := scanCatalog(rows)
		if err != nil {
			return nil, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "catalog read failed")
		}
		result = append(result, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "catalog read failed")
	}
	return result, nil
}

func (s *PostgresStore) getCatalog(ctx context.Context, moduleID, version string) (CatalogEntry, error) {
	row := s.pool.QueryRow(ctx, `
		SELECT module_id, version, description, digest, replaceable, requires_approval, required_capabilities, effects, risk
		FROM host_module_control_catalog WHERE workspace_id=$1 AND module_id=$2 AND version=$3`,
		s.workspaceID, moduleID, version)
	entry, err := scanCatalog(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return CatalogEntry{}, NewError(404, "HOST_MODULE_NOT_FOUND", "module version is not in the approved catalog")
	}
	if err != nil {
		return CatalogEntry{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "catalog read failed")
	}
	return entry, nil
}

type rowScanner interface {
	Scan(...any) error
}

func scanCatalog(row rowScanner) (CatalogEntry, error) {
	var entry CatalogEntry
	var capsRaw, effectsRaw string
	if err := row.Scan(
		&entry.ModuleID, &entry.Version, &entry.Description, &entry.Digest,
		&entry.Replaceable, &entry.RequiresApproval, &capsRaw, &effectsRaw, &entry.Risk,
	); err != nil {
		return CatalogEntry{}, err
	}
	if err := json.Unmarshal([]byte(capsRaw), &entry.RequiredCapabilities); err != nil {
		return CatalogEntry{}, err
	}
	if err := json.Unmarshal([]byte(effectsRaw), &entry.Effects); err != nil {
		return CatalogEntry{}, err
	}
	return entry, nil
}

func (s *PostgresStore) CreateTransition(ctx context.Context, request TransitionRequest) (TransitionRecord, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition write failed")
	}
	defer func() { _ = tx.Rollback(context.Background()) }()

	entry, err := s.getCatalogTx(ctx, tx, request.ModuleID, request.Version)
	if err != nil {
		return TransitionRecord{}, err
	}
	if request.Action == "replace" && !entry.Replaceable {
		return TransitionRecord{}, ErrNotReplaceable
	}
	status := StatusApproved
	if entry.RequiresApproval {
		status = StatusPendingApproval
	}
	tag, err := tx.Exec(ctx, `
		INSERT INTO host_module_control_transitions
			(workspace_id, transition_id, module_id, version, action, workflow_run_id, workflow_step_id, reason, host_id, status)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
		ON CONFLICT (workspace_id, transition_id) DO NOTHING`,
		s.workspaceID, request.TransitionID, request.ModuleID, request.Version, request.Action,
		request.WorkflowRunID, request.WorkflowStepID, request.Reason, NormalizeHostID(request.HostID), status,
	)
	if err != nil {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition write failed")
	}
	if tag.RowsAffected() == 1 {
		record, err := s.getTransitionTx(ctx, tx, request.TransitionID)
		if err != nil {
			return TransitionRecord{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition commit failed")
		}
		return record, nil
	}
	existing, err := s.getTransitionTx(ctx, tx, request.TransitionID)
	if err != nil {
		return TransitionRecord{}, err
	}
	if !RequestMatches(TransitionRequest{
		TransitionID: existing.TransitionID, ModuleID: existing.ModuleID, Version: existing.Version,
		Action: existing.Action, WorkflowRunID: existing.WorkflowRunID,
		WorkflowStepID: existing.WorkflowStepID, Reason: existing.Reason, HostID: existing.HostID,
	}, request) {
		return TransitionRecord{}, ErrConflict
	}
	return existing, nil
}

func (s *PostgresStore) getCatalogTx(ctx context.Context, tx pgx.Tx, moduleID, version string) (CatalogEntry, error) {
	row := tx.QueryRow(ctx, `
		SELECT module_id, version, description, digest, replaceable, requires_approval, required_capabilities, effects, risk
		FROM host_module_control_catalog WHERE workspace_id=$1 AND module_id=$2 AND version=$3`,
		s.workspaceID, moduleID, version)
	entry, err := scanCatalog(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return CatalogEntry{}, NewError(404, "HOST_MODULE_NOT_FOUND", "module version is not in the approved catalog")
	}
	if err != nil {
		return CatalogEntry{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "catalog read failed")
	}
	return entry, nil
}

const transitionColumns = `transition_id, module_id, version, action, status, COALESCE(outcome,''), workflow_run_id,
	workflow_step_id, reason, host_id, approval_ref, fencing_token, generation, observed_state, error_code,
	lease_expires_at, created_at, updated_at`

func scanTransition(row rowScanner) (TransitionRecord, error) {
	var record TransitionRecord
	var leaseExpiresAt *time.Time
	if err := row.Scan(
		&record.TransitionID, &record.ModuleID, &record.Version, &record.Action,
		&record.Status, &record.Outcome, &record.WorkflowRunID, &record.WorkflowStepID,
		&record.Reason, &record.HostID, &record.ApprovalRef, &record.FencingToken,
		&record.Generation, &record.ObservedState, &record.ErrorCode,
		&leaseExpiresAt, &record.CreatedAt, &record.UpdatedAt,
	); err != nil {
		return TransitionRecord{}, err
	}
	record.LeaseExpiresAt = leaseExpiresAt
	return record, nil
}

func (s *PostgresStore) getTransitionTx(ctx context.Context, tx pgx.Tx, transitionID string) (TransitionRecord, error) {
	row := tx.QueryRow(ctx, `SELECT `+transitionColumns+` FROM host_module_control_transitions WHERE workspace_id=$1 AND transition_id=$2`, s.workspaceID, transitionID)
	record, err := scanTransition(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return TransitionRecord{}, ErrNotFound
	}
	if err != nil {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition read failed")
	}
	return record, nil
}

func (s *PostgresStore) GetTransition(ctx context.Context, transitionID string) (TransitionRecord, error) {
	row := s.pool.QueryRow(ctx, `SELECT `+transitionColumns+` FROM host_module_control_transitions WHERE workspace_id=$1 AND transition_id=$2`, s.workspaceID, transitionID)
	record, err := scanTransition(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return TransitionRecord{}, ErrNotFound
	}
	if err != nil {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition read failed")
	}
	return record, nil
}

func (s *PostgresStore) ListPendingTransitions(ctx context.Context, hostID string) ([]TransitionRecord, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+transitionColumns+` FROM host_module_control_transitions
		WHERE workspace_id=$1 AND host_id=$2 AND (
			status IN ('pending_approval', 'approved') OR
			(status='claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp())
		) ORDER BY created_at, transition_id COLLATE "C"`,
		s.workspaceID, NormalizeHostID(hostID))
	if err != nil {
		return nil, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition read failed")
	}
	defer rows.Close()
	result := make([]TransitionRecord, 0)
	for rows.Next() {
		record, err := scanTransition(rows)
		if err != nil {
			return nil, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition read failed")
		}
		result = append(result, record)
	}
	if err := rows.Err(); err != nil {
		return nil, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition read failed")
	}
	return result, nil
}

func (s *PostgresStore) DecideTransition(ctx context.Context, transitionID string, approved bool, approvalRef string) (TransitionRecord, error) {
	rejectionCode := ""
	if !approved {
		rejectionCode = "HOST_MODULE_APPROVAL_DENIED"
	}
	row := s.pool.QueryRow(ctx, `
		UPDATE host_module_control_transitions
		SET status = CASE WHEN $3 THEN 'approved' ELSE 'rejected' END,
		    approval_ref = $4,
		    error_code = CASE WHEN $3 THEN error_code ELSE $5 END,
		    updated_at = clock_timestamp()
		WHERE workspace_id=$1 AND transition_id=$2 AND status='pending_approval'
		RETURNING `+transitionColumns,
		s.workspaceID, transitionID, approved, approvalRef, rejectionCode)
	record, err := scanTransition(row)
	if err == nil {
		return record, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition approval failed")
	}
	existing, getErr := s.GetTransition(ctx, transitionID)
	if getErr != nil {
		return TransitionRecord{}, getErr
	}
	if approved && existing.Status == StatusApproved && existing.ApprovalRef == approvalRef {
		return existing, nil
	}
	if !approved && existing.Status == StatusRejected && existing.ApprovalRef == approvalRef {
		return existing, nil
	}
	return TransitionRecord{}, ErrInvalidState
}

func (s *PostgresStore) ClaimTransition(ctx context.Context, transitionID, hostID string, leaseSeconds int) (TransitionRecord, error) {
	hostID = NormalizeHostID(hostID)
	row := s.pool.QueryRow(ctx, `
		UPDATE host_module_control_transitions
		SET status='claimed', host_id=$3, fencing_token=fencing_token+1,
		    lease_expires_at=clock_timestamp() + make_interval(secs => $4), updated_at=clock_timestamp()
		WHERE workspace_id=$1 AND transition_id=$2 AND host_id=$3 AND (
			status='approved' OR
			(status='claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp())
		)
		RETURNING `+transitionColumns, s.workspaceID, transitionID, hostID, float64(leaseSeconds))
	record, err := scanTransition(row)
	if errors.Is(err, pgx.ErrNoRows) {
		if _, getErr := s.GetTransition(ctx, transitionID); getErr != nil {
			return TransitionRecord{}, getErr
		}
		return TransitionRecord{}, ErrInvalidState
	}
	if err != nil {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition claim failed")
	}
	return record, nil
}

func (s *PostgresStore) CompleteTransition(ctx context.Context, transitionID, hostID string, fencingToken int64, outcome string, generation int, observedState, errorCode string) (TransitionRecord, error) {
	if outcome != "applied" && outcome != "failed" {
		return TransitionRecord{}, NewError(400, "HOST_MODULE_RESULT_INVALID", "result outcome must be applied or failed")
	}
	errorCode = NormalizeCompletionError(outcome, errorCode)
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition result failed")
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	hostID = NormalizeHostID(hostID)
	status := StatusApplied
	if outcome == "failed" {
		status = StatusFailed
	}
	row := tx.QueryRow(ctx, `
		UPDATE host_module_control_transitions
		SET status=$5, outcome=$6, generation=$7, observed_state=$8, error_code=$9, updated_at=clock_timestamp()
		WHERE workspace_id=$1 AND transition_id=$2 AND status='claimed' AND host_id=$3 AND fencing_token=$4
		RETURNING `+transitionColumns,
		s.workspaceID, transitionID, hostID, fencingToken, status, outcome, generation, observedState, errorCode)
	record, err := scanTransition(row)
	if errors.Is(err, pgx.ErrNoRows) {
		existing, getErr := s.getTransitionTx(ctx, tx, transitionID)
		if getErr != nil {
			return TransitionRecord{}, getErr
		}
		if CompletionMatches(existing, hostID, fencingToken, outcome, generation, observedState, errorCode) {
			return existing, nil
		}
		return TransitionRecord{}, ErrInvalidState
	}
	if err != nil {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition result failed")
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO host_module_control_receipts (workspace_id, transition_id, outcome, generation, observed_state, error_code)
		VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (workspace_id, transition_id) DO NOTHING`,
		s.workspaceID, transitionID, outcome, generation, observedState, errorCode); err != nil {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "receipt write failed")
	}
	if outcome == "applied" {
		state := "active"
		if record.Action == "deactivate" {
			state = "inactive"
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO host_module_control_desired_state
				(workspace_id, host_id, module_id, version, state, generation, transition_id, updated_at)
			VALUES ($1,$2,$3,$4,$5,$7,$6,clock_timestamp())
			ON CONFLICT (workspace_id, host_id, module_id) DO UPDATE
			SET version=EXCLUDED.version, state=EXCLUDED.state, generation=EXCLUDED.generation,
			    transition_id=EXCLUDED.transition_id, updated_at=clock_timestamp()
			WHERE EXCLUDED.generation > host_module_control_desired_state.generation`,
			s.workspaceID, hostID, record.ModuleID, record.Version, state, transitionID, generation); err != nil {
			return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "desired state write failed")
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return TransitionRecord{}, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "transition result commit failed")
	}
	return record, nil
}

func (s *PostgresStore) DesiredState(ctx context.Context) ([]DesiredRecord, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT host_id, module_id, version, state, generation, transition_id, updated_at
		FROM host_module_control_desired_state WHERE workspace_id=$1
		ORDER BY host_id COLLATE "C", module_id COLLATE "C"`, s.workspaceID)
	if err != nil {
		return nil, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "desired state read failed")
	}
	defer rows.Close()
	result := make([]DesiredRecord, 0)
	for rows.Next() {
		var record DesiredRecord
		if err := rows.Scan(&record.HostID, &record.ModuleID, &record.Version, &record.State, &record.Generation, &record.TransitionID, &record.UpdatedAt); err != nil {
			return nil, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "desired state read failed")
		}
		result = append(result, record)
	}
	if err := rows.Err(); err != nil {
		return nil, NewError(500, "HOST_MODULE_CONTROL_INTERNAL", "desired state read failed")
	}
	return result, nil
}
