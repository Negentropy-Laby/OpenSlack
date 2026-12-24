package hostmodulecontrol

import (
	"context"
	"reflect"
	"sort"
	"sync"
	"time"
)

type MemoryStore struct {
	mu          sync.Mutex
	catalog     map[string]CatalogEntry
	transitions map[string]TransitionRecord
	desired     map[string]DesiredRecord
	now         func() time.Time
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		catalog:     make(map[string]CatalogEntry),
		transitions: make(map[string]TransitionRecord),
		desired:     make(map[string]DesiredRecord),
		now:         func() time.Time { return time.Now().UTC() },
	}
}

func (s *MemoryStore) Ping(context.Context) error { return nil }

func (s *MemoryStore) PutCatalog(_ context.Context, entry CatalogEntry) (CatalogEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := CatalogKey(entry)
	if existing, ok := s.catalog[key]; ok {
		if !reflect.DeepEqual(existing, entry) {
			return CatalogEntry{}, ErrConflict
		}
		return existing, nil
	}
	s.catalog[key] = entry
	return entry, nil
}

func (s *MemoryStore) ListCatalog(context.Context) ([]CatalogEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	result := make([]CatalogEntry, 0, len(s.catalog))
	for _, entry := range s.catalog {
		result = append(result, entry)
	}
	sort.Slice(result, func(i, j int) bool {
		left := CatalogKey(result[i])
		right := CatalogKey(result[j])
		return left < right
	})
	return result, nil
}

func (s *MemoryStore) CreateTransition(_ context.Context, request TransitionRequest) (TransitionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing, ok := s.transitions[request.TransitionID]; ok {
		if !RequestMatches(TransitionRequest{
			TransitionID:   existing.TransitionID,
			ModuleID:       existing.ModuleID,
			Version:        existing.Version,
			Action:         existing.Action,
			WorkflowRunID:  existing.WorkflowRunID,
			WorkflowStepID: existing.WorkflowStepID,
			Reason:         existing.Reason,
			HostID:         existing.HostID,
		}, request) {
			return TransitionRecord{}, ErrConflict
		}
		return existing, nil
	}
	if _, ok := s.catalog[CatalogKey(CatalogEntry{ModuleID: request.ModuleID, Version: request.Version})]; !ok {
		return TransitionRecord{}, NewError(404, "HOST_MODULE_NOT_FOUND", "module version is not in the approved catalog")
	}
	now := s.now()
	record := TransitionRecord{
		TransitionID:   request.TransitionID,
		ModuleID:       request.ModuleID,
		Version:        request.Version,
		Action:         request.Action,
		Status:         StatusPendingApproval,
		WorkflowRunID:  request.WorkflowRunID,
		WorkflowStepID: request.WorkflowStepID,
		Reason:         request.Reason,
		HostID:         NormalizeHostID(request.HostID),
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	s.transitions[record.TransitionID] = record
	return record, nil
}

func (s *MemoryStore) GetTransition(_ context.Context, transitionID string) (TransitionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, ok := s.transitions[transitionID]
	if !ok {
		return TransitionRecord{}, ErrNotFound
	}
	return record, nil
}

func (s *MemoryStore) ListPendingTransitions(_ context.Context, hostID string) ([]TransitionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	hostID = NormalizeHostID(hostID)
	result := make([]TransitionRecord, 0)
	for _, record := range s.transitions {
		if record.HostID == hostID &&
			(record.Status == StatusPendingApproval ||
				record.Status == StatusApproved ||
				(record.Status == StatusClaimed &&
					!record.LeaseExpiresAt.IsZero() &&
					!s.now().Before(record.LeaseExpiresAt))) {
			result = append(result, record)
		}
	}
	sort.Slice(result, func(i, j int) bool {
		return result[i].CreatedAt.Before(result[j].CreatedAt)
	})
	return result, nil
}

func (s *MemoryStore) DecideTransition(_ context.Context, transitionID string, approved bool, approvalRef string) (TransitionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, ok := s.transitions[transitionID]
	if !ok {
		return TransitionRecord{}, ErrNotFound
	}
	if record.Status != StatusPendingApproval {
		if (approved && record.Status == StatusApproved && record.ApprovalRef == approvalRef) ||
			(!approved && record.Status == StatusRejected) {
			return record, nil
		}
		return TransitionRecord{}, ErrInvalidState
	}
	if approved {
		record.Status = StatusApproved
		record.ApprovalRef = approvalRef
	} else {
		record.Status = StatusRejected
		record.ErrorCode = SafeErrorCode(approvalRef, "HOST_MODULE_APPROVAL_DENIED")
	}
	record.UpdatedAt = s.now()
	s.transitions[transitionID] = record
	return record, nil
}

func (s *MemoryStore) ClaimTransition(_ context.Context, transitionID, hostID string, leaseUntil time.Time) (TransitionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, ok := s.transitions[transitionID]
	if !ok {
		return TransitionRecord{}, ErrNotFound
	}
	hostID = NormalizeHostID(hostID)
	claimable := record.Status == StatusApproved ||
		(record.Status == StatusClaimed &&
			!record.LeaseExpiresAt.IsZero() &&
			!s.now().Before(record.LeaseExpiresAt))
	if record.HostID != hostID || !claimable {
		return TransitionRecord{}, ErrInvalidState
	}
	record.Status = StatusClaimed
	record.HostID = hostID
	record.FencingToken++
	record.LeaseExpiresAt = leaseUntil
	record.UpdatedAt = s.now()
	s.transitions[transitionID] = record
	return record, nil
}

func (s *MemoryStore) CompleteTransition(_ context.Context, transitionID, hostID string, fencingToken int64, outcome string, generation int, observedState, errorCode string) (TransitionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, ok := s.transitions[transitionID]
	if !ok {
		return TransitionRecord{}, ErrNotFound
	}
	hostID = NormalizeHostID(hostID)
	if outcome != "applied" && outcome != "failed" {
		return TransitionRecord{}, NewError(400, "HOST_MODULE_RESULT_INVALID", "result outcome must be applied or failed")
	}
	errorCode = NormalizeCompletionError(outcome, errorCode)
	if record.Status == StatusApplied || record.Status == StatusFailed {
		if CompletionMatches(record, hostID, fencingToken, outcome, generation, observedState, errorCode) {
			return record, nil
		}
		return TransitionRecord{}, ErrInvalidState
	}
	if record.Status != StatusClaimed || record.HostID != hostID || record.FencingToken != fencingToken {
		return TransitionRecord{}, ErrInvalidState
	}
	now := s.now()
	record.Outcome = outcome
	record.Generation = generation
	record.ObservedState = observedState
	record.ErrorCode = errorCode
	record.UpdatedAt = now
	if outcome == "applied" {
		record.Status = StatusApplied
		state := "active"
		if record.Action == "deactivate" {
			state = "inactive"
		}
		s.desired[record.HostID+"\x00"+record.ModuleID] = DesiredRecord{
			HostID:       record.HostID,
			ModuleID:     record.ModuleID,
			Version:      record.Version,
			State:        state,
			TransitionID: record.TransitionID,
			UpdatedAt:    now,
		}
	} else {
		record.Status = StatusFailed
	}
	s.transitions[transitionID] = record
	return record, nil
}

func (s *MemoryStore) DesiredState(context.Context) ([]DesiredRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	result := make([]DesiredRecord, 0, len(s.desired))
	for _, record := range s.desired {
		result = append(result, record)
	}
	sort.Slice(result, func(i, j int) bool {
		left := result[i].HostID + "\x00" + result[i].ModuleID
		right := result[j].HostID + "\x00" + result[j].ModuleID
		return left < right
	})
	return result, nil
}
