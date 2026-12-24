package hostmodulecontrol

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const testToken = "host-module-control-test-token"

func testConfig() Config {
	sum := sha256.Sum256([]byte(testToken))
	return Config{
		Mode:             ModeLocalQualification,
		WorkspaceID:      "workspace.test",
		CallerID:         "typescript:host-module-test",
		BuildSHA:         strings.Repeat("a", 64),
		TokenSHA256:      hex.EncodeToString(sum[:]),
		HTTPBind:         "127.0.0.1:8085",
		ShutdownDeadline: time.Second,
	}
}

func authedRequest(method, path string, body any) *http.Request {
	var reader *bytes.Reader
	if body == nil {
		reader = bytes.NewReader(nil)
	} else {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	request := httptest.NewRequest(method, path, reader)
	request.Header.Set("Authorization", "Bearer "+testToken)
	request.Header.Set("X-OpenSlack-Service-Build", strings.Repeat("a", 64))
	request.Header.Set("X-OpenSlack-Workspace", "workspace.test")
	request.Header.Set("X-OpenSlack-Caller", "typescript:host-module-test")
	request.Header.Set("Content-Type", "application/json")
	return request
}

func decodeBody(t *testing.T, recorder *httptest.ResponseRecorder, target any) {
	t.Helper()
	if err := json.Unmarshal(recorder.Body.Bytes(), target); err != nil {
		t.Fatalf("decode response: %v body=%s", err, recorder.Body.String())
	}
}

func TestHostModuleControlHTTPFlow(t *testing.T) {
	store := NewMemoryStore()
	handler := NewHandler(testConfig(), store)
	entry := CatalogEntry{
		ModuleID:             "test.feature",
		Version:              "1.0.0",
		Description:          "Test feature",
		Digest:               "sha256:" + strings.Repeat("b", 64),
		Replaceable:          true,
		RequiresApproval:     true,
		RequiredCapabilities: []string{"test.capability"},
		Effects:              []string{"host_module.transition"},
		Risk:                 "medium",
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/catalog", entry))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("catalog create status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	request := TransitionRequest{
		TransitionID:   "transition-1",
		ModuleID:       "test.feature",
		Version:        "1.0.0",
		Action:         "activate",
		WorkflowRunID:  "run-1",
		WorkflowStepID: "step-1",
		Reason:         "enable feature",
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", request))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("transition create status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var created TransitionRecord
	decodeBody(t, recorder, &created)
	if created.Status != StatusPendingApproval || created.HostID != "local" {
		t.Fatalf("unexpected transition: %+v", created)
	}

	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/transition-1/approval", ApprovalInput{Approved: true, ApprovalRef: "approval-1"}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("approval status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var approved TransitionRecord
	decodeBody(t, recorder, &approved)
	if approved.Status != StatusApproved || approved.ApprovalRef != "approval-1" {
		t.Fatalf("unexpected approval: %+v", approved)
	}

	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/transition-1/claim", ClaimInput{HostID: "local", LeaseSeconds: 30}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("claim status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var claimed TransitionRecord
	decodeBody(t, recorder, &claimed)
	if claimed.Status != StatusClaimed || claimed.FencingToken != 1 {
		t.Fatalf("unexpected claim: %+v", claimed)
	}

	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/transition-1/result", ResultInput{
		HostID: "local", FencingToken: claimed.FencingToken, Outcome: "applied", Generation: 1, ObservedState: "active",
	}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("result status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var applied TransitionRecord
	decodeBody(t, recorder, &applied)
	if applied.Status != StatusApplied || applied.Outcome != "applied" {
		t.Fatalf("unexpected result: %+v", applied)
	}
	replay := authedRequest(http.MethodPost, "/v1/transitions/transition-1/result", ResultInput{
		HostID: "local", FencingToken: claimed.FencingToken, Outcome: "applied", Generation: 1, ObservedState: "active",
	})
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, replay)
	if recorder.Code != http.StatusOK {
		t.Fatalf("idempotent result status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var replayed TransitionRecord
	decodeBody(t, recorder, &replayed)
	if replayed.Status != StatusApplied || !replayed.UpdatedAt.Equal(applied.UpdatedAt) {
		t.Fatalf("unexpected replayed result: %+v", replayed)
	}
	conflictingResult := authedRequest(http.MethodPost, "/v1/transitions/transition-1/result", ResultInput{
		HostID: "local", FencingToken: claimed.FencingToken, Outcome: "failed", Generation: 2,
	})
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, conflictingResult)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("conflicting result replay status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodGet, "/v1/desired-state", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("desired state status=%d", recorder.Code)
	}
	var desired struct {
		Records []DesiredRecord `json:"records"`
	}
	decodeBody(t, recorder, &desired)
	if len(desired.Records) != 1 || desired.Records[0].State != "active" || desired.Records[0].ModuleID != "test.feature" {
		t.Fatalf("unexpected desired state: %+v", desired.Records)
	}
}

func TestHostModuleControlAuthAndClosedRoutes(t *testing.T) {
	handler := NewHandler(testConfig(), NewMemoryStore())
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/v1/catalog", nil)
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status=%d", recorder.Code)
	}
	recorder = httptest.NewRecorder()
	request = authedRequest(http.MethodGet, "/v1/catalog", nil)
	request.Header.Set("X-OpenSlack-Caller", "wrong")
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("wrong caller status=%d", recorder.Code)
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", map[string]any{"transitionId": "bad", "path": "./x.js"}))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("unknown field status=%d", recorder.Code)
	}
	disabled := testConfig()
	disabled.Mode = ""
	handler = NewHandler(disabled, nil)
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/health/live", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("health live status=%d", recorder.Code)
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/v1/catalog", nil))
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled data status=%d", recorder.Code)
	}
}

func TestHostModuleControlRejectsConflictsAndInvalidClaim(t *testing.T) {
	store := NewMemoryStore()
	handler := NewHandler(testConfig(), store)
	entry := CatalogEntry{
		ModuleID: "test.feature", Version: "1.0.0", Description: "Test feature",
		Digest: "sha256:" + strings.Repeat("c", 64), Replaceable: true, RequiresApproval: true,
		Risk: "low", RequiredCapabilities: []string{}, Effects: []string{},
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/catalog", entry))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("catalog status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	request := TransitionRequest{TransitionID: "conflict-1", ModuleID: "test.feature", Version: "1.0.0", Action: "activate"}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", request))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", request))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("idempotent status=%d", recorder.Code)
	}
	conflict := request
	conflict.Action = "replace"
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", conflict))
	if recorder.Code != http.StatusConflict {
		t.Fatalf("conflict status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/conflict-1/claim", ClaimInput{HostID: "local"}))
	if recorder.Code != http.StatusConflict {
		t.Fatalf("unapproved claim status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/conflict-1/approval", ApprovalInput{Approved: false, ApprovalRef: "approval-reject"}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("reject status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var rejected TransitionRecord
	decodeBody(t, recorder, &rejected)
	if rejected.Status != StatusRejected {
		t.Fatalf("unexpected rejected: %+v", rejected)
	}
	if rejected.ErrorCode != "HOST_MODULE_APPROVAL_DENIED" {
		t.Fatalf("unexpected rejection code: %+v", rejected)
	}
}
