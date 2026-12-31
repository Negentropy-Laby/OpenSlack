package hostmodulecontrol

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/getkin/kin-openapi/openapi3"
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
		HTTPBind:         "127.0.0.1:8086",
		ShutdownDeadline: time.Second,
	}
}

func boolPointer(value bool) *bool { return &value }

func intPointer(value int) *int { return &value }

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

func assertOpenAPISchema(t *testing.T, recorder *httptest.ResponseRecorder, schemaName string) {
	t.Helper()
	_, filename, _, _ := runtime.Caller(0)
	path := filepath.Join(filepath.Dir(filename), "..", "..", "docs", "api", "host-module-control-openapi.yaml")
	document, err := openapi3.NewLoader().LoadFromFile(path)
	if err != nil {
		t.Fatalf("load host-module-control OpenAPI: %v", err)
	}
	reference := document.Components.Schemas[schemaName]
	if reference == nil || reference.Value == nil {
		t.Fatalf("host-module-control OpenAPI has no schema %s", schemaName)
	}
	var instance any
	if err := json.Unmarshal(recorder.Body.Bytes(), &instance); err != nil {
		t.Fatalf("decode response for %s: %v", schemaName, err)
	}
	if err := reference.Value.VisitJSON(instance); err != nil {
		t.Fatalf("response failed OpenAPI schema %s: %v body=%s", schemaName, err, recorder.Body.String())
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
	assertOpenAPISchema(t, recorder, "CatalogEntry")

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
	assertOpenAPISchema(t, recorder, "TransitionRecord")
	var created TransitionRecord
	decodeBody(t, recorder, &created)
	if created.Status != StatusPendingApproval || created.HostID != "local" {
		t.Fatalf("unexpected transition: %+v", created)
	}

	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/transition-1/approval", ApprovalInput{Approved: boolPointer(true), ApprovalRef: "approval-1"}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("approval status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	assertOpenAPISchema(t, recorder, "TransitionRecord")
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
	assertOpenAPISchema(t, recorder, "TransitionRecord")
	var claimed TransitionRecord
	decodeBody(t, recorder, &claimed)
	if claimed.Status != StatusClaimed || claimed.FencingToken != 1 {
		t.Fatalf("unexpected claim: %+v", claimed)
	}

	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/transition-1/result", ResultInput{
		HostID: "local", FencingToken: claimed.FencingToken, Outcome: "applied", Generation: intPointer(1), ObservedState: "active",
	}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("result status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	assertOpenAPISchema(t, recorder, "TransitionRecord")
	var applied TransitionRecord
	decodeBody(t, recorder, &applied)
	if applied.Status != StatusApplied || applied.Outcome != "applied" {
		t.Fatalf("unexpected result: %+v", applied)
	}
	replay := authedRequest(http.MethodPost, "/v1/transitions/transition-1/result", ResultInput{
		HostID: "local", FencingToken: claimed.FencingToken, Outcome: "applied", Generation: intPointer(1), ObservedState: "active",
	})
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, replay)
	if recorder.Code != http.StatusOK {
		t.Fatalf("idempotent result status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	assertOpenAPISchema(t, recorder, "TransitionRecord")
	var replayed TransitionRecord
	decodeBody(t, recorder, &replayed)
	if replayed.Status != StatusApplied || !replayed.UpdatedAt.Equal(applied.UpdatedAt) {
		t.Fatalf("unexpected replayed result: %+v", replayed)
	}
	conflictingResult := authedRequest(http.MethodPost, "/v1/transitions/transition-1/result", ResultInput{
		HostID: "local", FencingToken: claimed.FencingToken, Outcome: "failed", Generation: intPointer(2),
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
	assertOpenAPISchema(t, recorder, "DesiredState")
	var desired struct {
		Records []DesiredRecord `json:"records"`
	}
	decodeBody(t, recorder, &desired)
	if len(desired.Records) != 1 || desired.Records[0].State != "active" || desired.Records[0].ModuleID != "test.feature" ||
		desired.Records[0].Generation != 1 {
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
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/conflict-1/approval", ApprovalInput{Approved: boolPointer(false), ApprovalRef: "approval-reject"}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("reject status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var rejected TransitionRecord
	decodeBody(t, recorder, &rejected)
	if rejected.Status != StatusRejected {
		t.Fatalf("unexpected rejected: %+v", rejected)
	}
	if rejected.ApprovalRef != "approval-reject" || rejected.ErrorCode != "HOST_MODULE_APPROVAL_DENIED" {
		t.Fatalf("unexpected rejection code: %+v", rejected)
	}
}

func TestHostModuleControlHealthContract(t *testing.T) {
	handler := NewHandler(testConfig(), NewMemoryStore())
	for _, expected := range []struct {
		method, path string
		status       int
		body         string
	}{
		{http.MethodGet, "/health/live", http.StatusOK, "{\"status\":\"live\"}\n"},
		{http.MethodGet, "/health/ready", http.StatusOK, "{\"status\":\"ready\"}\n"},
	} {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(expected.method, expected.path, nil))
		if recorder.Code != expected.status || recorder.Body.String() != expected.body {
			t.Fatalf("%s status=%d body=%q", expected.path, recorder.Code, recorder.Body.String())
		}
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/health/version", nil))
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"service":"host-module-control"`) {
		t.Fatalf("health version status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/version", nil))
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("retired version route status=%d", recorder.Code)
	}

	disabled := testConfig()
	disabled.Mode = ModeDisabled
	handler = NewHandler(disabled, nil)
	for _, expected := range []struct {
		path, body string
		status     int
	}{
		{"/health/live", "{\"status\":\"live\"}\n", http.StatusOK},
		{"/health/ready", "{\"status\":\"ready\"}\n", http.StatusOK},
	} {
		recorder = httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, expected.path, nil))
		if recorder.Code != expected.status || recorder.Body.String() != expected.body {
			t.Fatalf("disabled %s status=%d body=%q", expected.path, recorder.Code, recorder.Body.String())
		}
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/v1/catalog", nil))
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled data status=%d", recorder.Code)
	}
	handler = NewHandler(testConfig(), nil)
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	if recorder.Code != http.StatusServiceUnavailable || recorder.Body.String() != "{\"status\":\"not_ready\"}\n" {
		t.Fatalf("unavailable store ready status=%d body=%q", recorder.Code, recorder.Body.String())
	}
}

func TestHostModuleControlRequiresEveryDeclaredAuthHeader(t *testing.T) {
	handler := NewHandler(testConfig(), NewMemoryStore())
	for _, header := range []string{headerServiceBuild, headerWorkspace, headerCaller} {
		for _, mutate := range []string{"wrong", "missing"} {
			request := authedRequest(http.MethodGet, "/v1/catalog", nil)
			if mutate == "wrong" {
				request.Header.Set(header, "wrong")
			} else {
				request.Header.Del(header)
			}
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, request)
			if recorder.Code != http.StatusForbidden {
				t.Fatalf("%s %s status=%d body=%s", header, mutate, recorder.Code, recorder.Body.String())
			}
		}
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodGet, "/v1/catalog", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("valid declared headers status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestHostModuleControlRejectsMissingOrOutOfRangeRequiredFields(t *testing.T) {
	store := NewMemoryStore()
	handler := NewHandler(testConfig(), store)
	entry := CatalogEntry{
		ModuleID: "test.required", Version: "1.0.0", Description: "Required fields",
		Digest: "sha256:" + strings.Repeat("e", 64), Replaceable: true, RequiresApproval: true,
		RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/catalog", entry))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("catalog status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", TransitionRequest{
		TransitionID: "required-1", ModuleID: entry.ModuleID, Version: entry.Version,
		Action: "activate", HostID: "  host-a  ",
	}))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("transition create status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	for _, body := range []json.RawMessage{
		json.RawMessage(`{"approvalRef":"approval-1"}`),
		json.RawMessage(`{"approved":null,"approvalRef":"approval-1"}`),
	} {
		recorder = httptest.NewRecorder()
		handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/required-1/approval", body))
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("invalid approval status=%d body=%s", recorder.Code, recorder.Body.String())
		}
	}
	pending, err := store.GetTransition(t.Context(), "required-1")
	if err != nil || pending.Status != StatusPendingApproval || pending.ApprovalRef != "" || pending.HostID != "host-a" {
		t.Fatalf("invalid approval mutated transition: %+v err=%v", pending, err)
	}
	recorder = httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/v1/transitions/pending?hostId=%20host-a%20", nil)
	request.Header.Set("Authorization", "Bearer "+testToken)
	request.Header.Set(headerServiceBuild, strings.Repeat("a", 64))
	request.Header.Set(headerWorkspace, "workspace.test")
	request.Header.Set(headerCaller, "typescript:host-module-test")
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"transitionId":"required-1"`) {
		t.Fatalf("trimmed pending query status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/required-1/approval", ApprovalInput{
		Approved: boolPointer(true), ApprovalRef: "approval-1",
	}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("approval status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/required-1/claim", ClaimInput{HostID: "   "}))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("blank claim host status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	assertOpenAPISchema(t, recorder, "ErrorEnvelope")
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/required-1/claim", ClaimInput{HostID: " host-a ", LeaseSeconds: 30}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("claim status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	for _, body := range []json.RawMessage{
		json.RawMessage(`{"hostId":"host-a","fencingToken":1,"outcome":"applied"}`),
		json.RawMessage(`{"hostId":"host-a","fencingToken":1,"outcome":"applied","generation":null}`),
		json.RawMessage(`{"hostId":"host-a","fencingToken":1,"outcome":"applied","generation":-1}`),
		json.RawMessage(`{"hostId":"host-a","fencingToken":1,"outcome":"applied","generation":2147483648}`),
		json.RawMessage(`{"hostId":"   ","fencingToken":1,"outcome":"applied","generation":1}`),
	} {
		recorder = httptest.NewRecorder()
		handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/required-1/result", body))
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("invalid result %s status=%d body=%s", body, recorder.Code, recorder.Body.String())
		}
	}
	claimed, err := store.GetTransition(t.Context(), "required-1")
	if err != nil || claimed.Status != StatusClaimed || claimed.FencingToken != 1 || claimed.Generation != 0 {
		t.Fatalf("invalid result mutated transition: %+v err=%v", claimed, err)
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/required-1/result", ResultInput{
		HostID: " host-a ", FencingToken: 1, Outcome: "applied", Generation: intPointer(MaxGeneration), ObservedState: "active",
	}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("max generation result status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var completed TransitionRecord
	decodeBody(t, recorder, &completed)
	if completed.Status != StatusApplied || completed.Generation != MaxGeneration || completed.HostID != "host-a" {
		t.Fatalf("max generation result=%+v", completed)
	}
}

func TestHostModuleControlAppliesCatalogPolicyAndDocumentsErrors(t *testing.T) {
	store := NewMemoryStore()
	handler := NewHandler(testConfig(), store)
	entry := CatalogEntry{
		ModuleID: "test.automatic", Version: "1.0.0", Description: "Automatic module",
		Digest: "sha256:" + strings.Repeat("f", 64), Replaceable: false, RequiresApproval: false,
		RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/catalog", entry))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("catalog status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", TransitionRequest{
		TransitionID: "replace-forbidden", ModuleID: entry.ModuleID, Version: entry.Version, Action: "replace",
	}))
	if recorder.Code != http.StatusConflict || !strings.Contains(recorder.Body.String(), `"code":"HOST_MODULE_NOT_REPLACEABLE"`) {
		t.Fatalf("non-replaceable status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if _, err := store.GetTransition(t.Context(), "replace-forbidden"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("rejected replace was persisted: %v", err)
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", TransitionRequest{
		TransitionID: "automatic-1", ModuleID: entry.ModuleID, Version: entry.Version, Action: "activate",
	}))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("automatic transition status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var automatic TransitionRecord
	decodeBody(t, recorder, &automatic)
	if automatic.Status != StatusApproved || automatic.ApprovalRef != "" {
		t.Fatalf("automatic transition=%+v", automatic)
	}
}

type blockingPingStore struct {
	Store
}

func (s *blockingPingStore) Ping(ctx context.Context) error {
	<-ctx.Done()
	return ctx.Err()
}

type deadlineObservingStore struct {
	Store
	deadline time.Time
	observed bool
}

func (s *deadlineObservingStore) GetTransition(ctx context.Context, _ string) (TransitionRecord, error) {
	s.deadline, s.observed = ctx.Deadline()
	return TransitionRecord{}, ErrNotFound
}

func TestHostModuleControlStrictHeadersAndRequestDeadlines(t *testing.T) {
	handler := NewHandler(testConfig(), NewMemoryStore())
	for _, testCase := range []struct {
		name   string
		mutate func(*http.Request)
		status int
	}{
		{"duplicate authorization", func(r *http.Request) { r.Header.Add("Authorization", "Bearer another") }, http.StatusUnauthorized},
		{"leading token whitespace", func(r *http.Request) { r.Header.Set("Authorization", "Bearer  "+testToken) }, http.StatusUnauthorized},
		{"trailing token whitespace", func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+testToken+" ") }, http.StatusUnauthorized},
		{"oversized token", func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+strings.Repeat("x", 4097)) }, http.StatusUnauthorized},
		{"duplicate build header", func(r *http.Request) { r.Header.Add(headerServiceBuild, strings.Repeat("a", 64)) }, http.StatusForbidden},
		{"duplicate workspace header", func(r *http.Request) { r.Header.Add(headerWorkspace, "workspace.test") }, http.StatusForbidden},
		{"duplicate caller header", func(r *http.Request) { r.Header.Add(headerCaller, "typescript:host-module-test") }, http.StatusForbidden},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			request := authedRequest(http.MethodGet, "/v1/catalog", nil)
			testCase.mutate(request)
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, request)
			if recorder.Code != testCase.status {
				t.Fatalf("status=%d want=%d body=%s", recorder.Code, testCase.status, recorder.Body.String())
			}
		})
	}

	handler = NewHandler(testConfig(), &blockingPingStore{})
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/health/ready", nil).WithContext(ctx))
	if recorder.Code != http.StatusServiceUnavailable || recorder.Body.String() != "{\"status\":\"not_ready\"}\n" {
		t.Fatalf("bounded readiness status=%d body=%q", recorder.Code, recorder.Body.String())
	}

	observing := &deadlineObservingStore{}
	handler = NewHandler(testConfig(), observing)
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodGet, "/v1/transitions/missing", nil))
	if recorder.Code != http.StatusNotFound || !observing.observed || time.Until(observing.deadline) <= 0 {
		t.Fatalf("data store did not receive a live deadline: status=%d observed=%v deadline=%v", recorder.Code, observing.observed, observing.deadline)
	}
}

func TestHostModuleControlRequiresExplicitCatalogBooleansAndRejectsNullFields(t *testing.T) {
	store := NewMemoryStore()
	handler := NewHandler(testConfig(), store)
	baseCatalog := func() map[string]any {
		return map[string]any{
			"moduleId": "test.explicit", "version": "1.0.0", "description": "Explicit booleans",
			"digest": "sha256:" + strings.Repeat("a", 64), "replaceable": true,
			"requiresApproval": false, "requiredCapabilities": []string{}, "effects": []string{}, "risk": "low",
		}
	}
	for _, field := range []string{"replaceable", "requiresApproval"} {
		for _, mode := range []string{"missing", "null"} {
			body := baseCatalog()
			if mode == "missing" {
				delete(body, field)
			} else {
				body[field] = nil
			}
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/catalog", body))
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("%s %s catalog status=%d body=%s", mode, field, recorder.Code, recorder.Body.String())
			}
		}
	}
	if items, err := store.ListCatalog(t.Context()); err != nil || len(items) != 0 {
		t.Fatalf("invalid catalog entries were stored: %+v err=%v", items, err)
	}
	validCatalog := baseCatalog()
	validCatalog["replaceable"] = false
	validCatalog["requiresApproval"] = false
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/catalog", validCatalog))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("valid explicit false catalog status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	for _, field := range []string{"hostId", "workflowRunId", "workflowStepId", "reason"} {
		body := map[string]any{
			"transitionId": "null-" + strings.ToLower(field), "moduleId": "test.explicit",
			"version": "1.0.0", "action": "activate", field: nil,
		}
		recorder = httptest.NewRecorder()
		handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", body))
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("null %s accepted: status=%d body=%s", field, recorder.Code, recorder.Body.String())
		}
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", map[string]any{
		"transitionId": "pending", "moduleId": "test.explicit", "version": "1.0.0", "action": "activate",
	}))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("reserved pending transition id status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	transition := map[string]any{
		"transitionId": "null-fields", "moduleId": "test.explicit", "version": "1.0.0", "action": "activate",
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", transition))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("transition create status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/null-fields/claim", map[string]any{
		"hostId": "local", "leaseSeconds": nil,
	}))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("null leaseSeconds status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/null-fields/claim", ClaimInput{HostID: "local"}))
	if recorder.Code != http.StatusOK {
		t.Fatalf("claim status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	for _, field := range []string{"observedState", "errorCode"} {
		body := map[string]any{
			"hostId": "local", "fencingToken": 1, "outcome": "applied", "generation": 1, field: nil,
		}
		recorder = httptest.NewRecorder()
		handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions/null-fields/result", body))
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("null %s accepted: status=%d body=%s", field, recorder.Code, recorder.Body.String())
		}
	}
}

func TestHostModuleControlRejectsControlsAndCountsUnicodeCodePoints(t *testing.T) {
	store := NewMemoryStore()
	handler := NewHandler(testConfig(), store)
	entry := map[string]any{
		"moduleId": "test.unicode", "version": "1.0.0", "description": "bad\u0000description",
		"digest": "sha256:" + strings.Repeat("a", 64), "replaceable": true,
		"requiresApproval": false, "requiredCapabilities": []string{}, "effects": []string{}, "risk": "low",
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/catalog", entry))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("NUL description status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	entry["description"] = strings.Repeat("猫", 2000)
	entry["requiredCapabilities"] = []string{strings.Repeat("能", 160)}
	entry["effects"] = []string{strings.Repeat("效", 160)}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/catalog", entry))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("max-rune catalog status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	tooLong := map[string]any{
		"moduleId": "test.unicode", "version": "1.0.1", "description": strings.Repeat("猫", 2001),
		"digest": "sha256:" + strings.Repeat("b", 64), "replaceable": true,
		"requiresApproval": false, "requiredCapabilities": []string{}, "effects": []string{}, "risk": "low",
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/catalog", tooLong))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("over-rune description status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	controlRequest := TransitionRequest{
		TransitionID: "control-host", ModuleID: "test.unicode", Version: "1.0.0", Action: "activate",
		HostID: "host\u0000name", Reason: "valid",
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", controlRequest))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("control hostId status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	validRequest := TransitionRequest{
		TransitionID: "unicode-fields", ModuleID: "test.unicode", Version: "1.0.0", Action: "activate",
		HostID: strings.Repeat("宿", 160), WorkflowRunID: strings.Repeat("跑", 160),
		WorkflowStepID: strings.Repeat("步", 160), Reason: strings.Repeat("因", 500),
	}
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", validRequest))
	if recorder.Code != http.StatusCreated {
		t.Fatalf("max-rune transition status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	overRequest := validRequest
	overRequest.TransitionID = "unicode-too-long"
	overRequest.Reason = strings.Repeat("因", 501)
	recorder = httptest.NewRecorder()
	handler.ServeHTTP(recorder, authedRequest(http.MethodPost, "/v1/transitions", overRequest))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("over-rune reason status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}
