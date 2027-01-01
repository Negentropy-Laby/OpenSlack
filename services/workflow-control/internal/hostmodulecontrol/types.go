package hostmodulecontrol

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	StatusPendingApproval = "pending_approval"
	StatusApproved        = "approved"
	StatusRejected        = "rejected"
	StatusClaimed         = "claimed"
	StatusApplied         = "applied"
	StatusFailed          = "failed"
	MaxGeneration         = 1<<31 - 1
)

var (
	moduleIDPattern = regexp.MustCompile(`^[a-z][a-zA-Z0-9]*(?:[.:-][a-zA-Z0-9]+)*$`)
	versionPattern  = regexp.MustCompile(`^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)
	digestPattern   = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	transitionIDRe  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$`)
	safeCodePattern = regexp.MustCompile(`^[A-Z][A-Z0-9_]{1,95}$`)
)

type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return e.Code
}

func NewError(status int, code, message string) error {
	return &Error{Status: status, Code: code, Message: message}
}

var (
	ErrNotFound       = NewError(404, "HOST_MODULE_NOT_FOUND", "host module resource not found")
	ErrConflict       = NewError(409, "HOST_MODULE_CONFLICT", "host module request conflicts with existing state")
	ErrInvalidState   = NewError(409, "HOST_MODULE_INVALID_STATE", "host module transition is not in a valid state for this operation")
	ErrNotReplaceable = NewError(409, "HOST_MODULE_NOT_REPLACEABLE", "module version is not replaceable")
)

type CatalogEntry struct {
	ModuleID             string   `json:"moduleId"`
	Version              string   `json:"version"`
	Description          string   `json:"description"`
	Digest               string   `json:"digest"`
	Replaceable          bool     `json:"replaceable"`
	RequiresApproval     bool     `json:"requiresApproval"`
	RequiredCapabilities []string `json:"requiredCapabilities"`
	Effects              []string `json:"effects"`
	Risk                 string   `json:"risk"`
}

type CatalogEntryInput struct {
	ModuleID             string   `json:"moduleId"`
	Version              string   `json:"version"`
	Description          string   `json:"description"`
	Digest               string   `json:"digest"`
	Replaceable          *bool    `json:"replaceable"`
	RequiresApproval     *bool    `json:"requiresApproval"`
	RequiredCapabilities []string `json:"requiredCapabilities"`
	Effects              []string `json:"effects"`
	Risk                 string   `json:"risk"`
}

func (input CatalogEntryInput) CatalogEntry() (CatalogEntry, error) {
	if input.Replaceable == nil || input.RequiresApproval == nil {
		return CatalogEntry{}, NewError(400, "HOST_MODULE_CATALOG_INVALID", "catalog entry requires replaceable and requiresApproval")
	}
	entry := CatalogEntry{
		ModuleID:             input.ModuleID,
		Version:              input.Version,
		Description:          input.Description,
		Digest:               input.Digest,
		Replaceable:          *input.Replaceable,
		RequiresApproval:     *input.RequiresApproval,
		RequiredCapabilities: input.RequiredCapabilities,
		Effects:              input.Effects,
		Risk:                 input.Risk,
	}
	if err := ValidateCatalogEntry(entry); err != nil {
		return CatalogEntry{}, err
	}
	return entry, nil
}

type TransitionRequest struct {
	TransitionID   string `json:"transitionId"`
	ModuleID       string `json:"moduleId"`
	Version        string `json:"version"`
	Action         string `json:"action"`
	WorkflowRunID  string `json:"workflowRunId,omitempty"`
	WorkflowStepID string `json:"workflowStepId,omitempty"`
	Reason         string `json:"reason,omitempty"`
	HostID         string `json:"hostId,omitempty"`
}

type TransitionRecord struct {
	TransitionID   string     `json:"transitionId"`
	ModuleID       string     `json:"moduleId"`
	Version        string     `json:"version"`
	Action         string     `json:"action"`
	Status         string     `json:"status"`
	Outcome        string     `json:"outcome,omitempty"`
	WorkflowRunID  string     `json:"workflowRunId,omitempty"`
	WorkflowStepID string     `json:"workflowStepId,omitempty"`
	Reason         string     `json:"reason,omitempty"`
	HostID         string     `json:"hostId"`
	ApprovalRef    string     `json:"approvalRef,omitempty"`
	FencingToken   int64      `json:"fencingToken,omitempty"`
	Generation     int        `json:"generation,omitempty"`
	ObservedState  string     `json:"observedState,omitempty"`
	ErrorCode      string     `json:"errorCode,omitempty"`
	LeaseExpiresAt *time.Time `json:"leaseExpiresAt,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
	UpdatedAt      time.Time  `json:"updatedAt"`
}

type DesiredRecord struct {
	HostID       string    `json:"hostId"`
	ModuleID     string    `json:"moduleId"`
	Version      string    `json:"version"`
	State        string    `json:"state"`
	Generation   int       `json:"generation"`
	TransitionID string    `json:"transitionId"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

type ApprovalInput struct {
	Approved    *bool  `json:"approved"`
	ApprovalRef string `json:"approvalRef"`
}

type ClaimInput struct {
	HostID       string `json:"hostId"`
	LeaseSeconds int    `json:"leaseSeconds,omitempty"`
}

type ResultInput struct {
	HostID        string `json:"hostId"`
	FencingToken  int64  `json:"fencingToken"`
	Outcome       string `json:"outcome"`
	Generation    *int   `json:"generation"`
	ObservedState string `json:"observedState,omitempty"`
	ErrorCode     string `json:"errorCode,omitempty"`
}

type Store interface {
	Ping(ctx context.Context) error
	PutCatalog(ctx context.Context, entry CatalogEntry) (CatalogEntry, error)
	ListCatalog(ctx context.Context) ([]CatalogEntry, error)
	CreateTransition(ctx context.Context, request TransitionRequest) (TransitionRecord, error)
	GetTransition(ctx context.Context, transitionID string) (TransitionRecord, error)
	ListPendingTransitions(ctx context.Context, hostID string) ([]TransitionRecord, error)
	DecideTransition(ctx context.Context, transitionID string, approved bool, approvalRef string) (TransitionRecord, error)
	ClaimTransition(ctx context.Context, transitionID, hostID string, leaseSeconds int) (TransitionRecord, error)
	CompleteTransition(ctx context.Context, transitionID, hostID string, fencingToken int64, outcome string, generation int, observedState, errorCode string) (TransitionRecord, error)
	DesiredState(ctx context.Context) ([]DesiredRecord, error)
}

func NormalizeHostID(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "local"
	}
	return value
}

func ValidateCatalogEntry(entry CatalogEntry) error {
	if !moduleIDPattern.MatchString(entry.ModuleID) || len(entry.ModuleID) > 96 ||
		!versionPattern.MatchString(entry.Version) || len(entry.Version) > 80 ||
		len(entry.Description) == 0 || !validMultilineText(entry.Description, 2000) ||
		!digestPattern.MatchString(entry.Digest) ||
		entry.RequiredCapabilities == nil || entry.Effects == nil ||
		(entry.Risk != "low" && entry.Risk != "medium" && entry.Risk != "high") {
		return NewError(400, "HOST_MODULE_CATALOG_INVALID", "catalog entry is invalid")
	}
	for _, capability := range entry.RequiredCapabilities {
		if len(capability) == 0 || !validText(capability, 160) {
			return NewError(400, "HOST_MODULE_CATALOG_INVALID", "required capability is invalid")
		}
	}
	for _, effect := range entry.Effects {
		if len(effect) == 0 || !validText(effect, 160) {
			return NewError(400, "HOST_MODULE_CATALOG_INVALID", "effect is invalid")
		}
	}
	return nil
}

func ValidateTransitionRequest(request TransitionRequest) (TransitionRequest, error) {
	if !validTransitionID(request.TransitionID) ||
		!moduleIDPattern.MatchString(request.ModuleID) || len(request.ModuleID) > 96 ||
		!versionPattern.MatchString(request.Version) || len(request.Version) > 80 ||
		(request.Action != "activate" && request.Action != "replace" && request.Action != "deactivate") ||
		!validMultilineText(request.Reason, 500) || !validText(request.WorkflowRunID, 160) ||
		!validText(request.WorkflowStepID, 160) {
		return request, NewError(400, "HOST_MODULE_REQUEST_INVALID", "transition request is invalid")
	}
	hostID, ok := normalizeOptionalHostID(request.HostID)
	if !ok {
		return request, NewError(400, "HOST_MODULE_REQUEST_INVALID", "hostId is invalid")
	}
	request.HostID = hostID
	return request, nil
}

func RequestMatches(a, b TransitionRequest) bool {
	return a.TransitionID == b.TransitionID &&
		a.ModuleID == b.ModuleID &&
		a.Version == b.Version &&
		a.Action == b.Action &&
		a.WorkflowRunID == b.WorkflowRunID &&
		a.WorkflowStepID == b.WorkflowStepID &&
		a.Reason == b.Reason &&
		NormalizeHostID(a.HostID) == NormalizeHostID(b.HostID)
}

func SafeErrorCode(value, fallback string) string {
	if safeCodePattern.MatchString(value) {
		return value
	}
	return fallback
}

func NormalizeCompletionError(outcome, errorCode string) string {
	if outcome != "failed" {
		return ""
	}
	return SafeErrorCode(errorCode, "HOST_MODULE_TRANSITION_FAILED")
}

func CompletionMatches(record TransitionRecord, hostID string, fencingToken int64, outcome string, generation int, observedState, errorCode string) bool {
	return (record.Status == StatusApplied || record.Status == StatusFailed) &&
		record.HostID == NormalizeHostID(hostID) &&
		record.FencingToken == fencingToken &&
		record.Outcome == outcome &&
		record.Generation == generation &&
		record.ObservedState == observedState &&
		record.ErrorCode == errorCode
}

func CatalogKey(entry CatalogEntry) string {
	return fmt.Sprintf("%s@%s", entry.ModuleID, entry.Version)
}

func validTransitionID(value string) bool {
	return utf8.ValidString(value) && value != "pending" && transitionIDRe.MatchString(value)
}

func normalizeRequiredHostID(value string) (string, bool) {
	if value == "" || !validText(value, 160) {
		return "", false
	}
	normalized := strings.TrimSpace(value)
	if normalized == "" {
		return "", false
	}
	return normalized, true
}

func normalizeOptionalHostID(value string) (string, bool) {
	if value == "" {
		return "local", true
	}
	if !validText(value, 160) {
		return "", false
	}
	normalized := strings.TrimSpace(value)
	if normalized == "" {
		return "", false
	}
	return normalized, true
}

func hasControlCharacter(value string) bool {
	for _, character := range value {
		if unicode.IsControl(character) {
			return true
		}
	}
	return false
}

func validText(value string, maximumRunes int) bool {
	return utf8.ValidString(value) && !hasControlCharacter(value) && utf8.RuneCountInString(value) <= maximumRunes
}

func validMultilineText(value string, maximumRunes int) bool {
	if !utf8.ValidString(value) || utf8.RuneCountInString(value) > maximumRunes {
		return false
	}
	for _, character := range value {
		if character != '\t' && character != '\n' && character != '\r' && unicode.IsControl(character) {
			return false
		}
	}
	return true
}

func IsNotFound(err error) bool {
	var target *Error
	return errors.As(err, &target) && target.Status == 404
}
