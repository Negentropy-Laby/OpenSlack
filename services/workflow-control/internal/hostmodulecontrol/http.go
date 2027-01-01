package hostmodulecontrol

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"time"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/strictjson"
)

const maxBodyBytes = 1 << 20

const (
	headerServiceBuild = "X-OpenSlack-Service-Build"
	headerWorkspace    = "X-OpenSlack-Workspace"
	headerCaller       = "X-OpenSlack-Caller"
	readinessTimeout   = 2 * time.Second
	requestDeadline    = 30 * time.Second
)

type Server struct {
	config Config
	store  Store
	mux    *http.ServeMux
}

func NewHandler(config Config, store Store) http.Handler {
	server := &Server{config: config, store: store, mux: http.NewServeMux()}
	server.mux.HandleFunc("GET /health/live", server.handleLive)
	server.mux.HandleFunc("GET /health/ready", server.handleReady)
	server.mux.HandleFunc("GET /health/version", server.handleVersion)
	server.mux.HandleFunc("GET /v1/catalog", server.auth(server.handleListCatalog))
	server.mux.HandleFunc("POST /v1/catalog", server.auth(server.handlePutCatalog))
	server.mux.HandleFunc("GET /v1/desired-state", server.auth(server.handleDesiredState))
	server.mux.HandleFunc("POST /v1/transitions", server.auth(server.handleCreateTransition))
	server.mux.HandleFunc("GET /v1/transitions/pending", server.auth(server.handlePending))
	server.mux.HandleFunc("GET /v1/transitions/{transitionID}", server.auth(server.handleGetTransition))
	server.mux.HandleFunc("POST /v1/transitions/{transitionID}/approval", server.auth(server.handleApproval))
	server.mux.HandleFunc("POST /v1/transitions/{transitionID}/claim", server.auth(server.handleClaim))
	server.mux.HandleFunc("POST /v1/transitions/{transitionID}/result", server.auth(server.handleResult))
	return server.mux
}

func (s *Server) handleLive(w http.ResponseWriter, _ *http.Request) {
	writeHealth(w, http.StatusOK, "live")
}

func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) {
	if !s.config.Enabled() {
		writeHealth(w, http.StatusOK, "ready")
		return
	}
	if s.store == nil {
		writeHealth(w, http.StatusServiceUnavailable, "not_ready")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), readinessTimeout)
	defer cancel()
	if s.store.Ping(ctx) != nil {
		writeHealth(w, http.StatusServiceUnavailable, "not_ready")
		return
	}
	writeHealth(w, http.StatusOK, "ready")
}

func (s *Server) handleVersion(w http.ResponseWriter, _ *http.Request) {
	buildSHA := s.config.BuildSHA
	if !s.config.Enabled() {
		buildSHA = zeroBuildSHA
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"service":  "host-module-control",
		"mode":     s.config.Mode,
		"buildSha": buildSHA,
	})
}

func (s *Server) auth(next func(http.ResponseWriter, *http.Request)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.config.Enabled() {
			writeError(w, NewError(503, "HOST_MODULE_CONTROL_DISABLED", "host module control data routes are disabled"))
			return
		}
		if s.store == nil {
			writeError(w, NewError(503, "HOST_MODULE_CONTROL_NOT_READY", "store is unavailable"))
			return
		}
		if !s.validBearer(r) {
			writeError(w, NewError(401, "HOST_MODULE_CONTROL_UNAUTHORIZED", "request is not authenticated"))
			return
		}
		build, buildOK := oneHeader(r, headerServiceBuild)
		workspace, workspaceOK := oneHeader(r, headerWorkspace)
		caller, callerOK := oneHeader(r, headerCaller)
		if !buildOK || !workspaceOK || !callerOK || build != s.config.BuildSHA ||
			workspace != s.config.WorkspaceID || caller != s.config.CallerID {
			writeError(w, NewError(403, "HOST_MODULE_CONTROL_FORBIDDEN", "request binding does not match"))
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), requestDeadline)
		defer cancel()
		next(w, r.WithContext(ctx))
	}
}

func (s *Server) validBearer(request *http.Request) bool {
	values := request.Header.Values("Authorization")
	if len(values) != 1 {
		return false
	}
	const prefix = "Bearer "
	value := values[0]
	if len(value) <= len(prefix) || len(value) > len(prefix)+4096 || !strings.HasPrefix(value, prefix) {
		return false
	}
	token := value[len(prefix):]
	if token == "" || containsASCIIWhitespace(token) {
		return false
	}
	sum := sha256.Sum256([]byte(token))
	expected, err := hex.DecodeString(s.config.TokenSHA256)
	return err == nil && len(expected) == len(sum) && subtle.ConstantTimeCompare(sum[:], expected) == 1
}

func oneHeader(request *http.Request, name string) (string, bool) {
	values := request.Header.Values(name)
	if len(values) != 1 || values[0] == "" {
		return "", false
	}
	return values[0], true
}

func containsASCIIWhitespace(value string) bool {
	for index := 0; index < len(value); index++ {
		switch value[index] {
		case ' ', '\t', '\r', '\n':
			return true
		}
	}
	return false
}

func (s *Server) handleListCatalog(w http.ResponseWriter, r *http.Request) {
	items, err := s.store.ListCatalog(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handlePutCatalog(w http.ResponseWriter, r *http.Request) {
	var input CatalogEntryInput
	if err := decodeJSON(r, &input); err != nil {
		writeError(w, err)
		return
	}
	entry, err := input.CatalogEntry()
	if err != nil {
		writeError(w, err)
		return
	}
	stored, err := s.store.PutCatalog(r.Context(), entry)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, stored)
}

func (s *Server) handleDesiredState(w http.ResponseWriter, r *http.Request) {
	records, err := s.store.DesiredState(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"records": records})
}

func (s *Server) handleCreateTransition(w http.ResponseWriter, r *http.Request) {
	var request TransitionRequest
	if err := decodeJSON(r, &request); err != nil {
		writeError(w, err)
		return
	}
	normalized, err := ValidateTransitionRequest(request)
	if err != nil {
		writeError(w, err)
		return
	}
	record, err := s.store.CreateTransition(r.Context(), normalized)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, record)
}

func (s *Server) handlePending(w http.ResponseWriter, r *http.Request) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		writeError(w, NewError(400, "HOST_MODULE_REQUEST_INVALID", "query string is invalid"))
		return
	}
	hostValues, present := query["hostId"]
	if present && len(hostValues) != 1 {
		writeError(w, NewError(400, "HOST_MODULE_REQUEST_INVALID", "exactly one hostId is allowed"))
		return
	}
	hostID := ""
	if present {
		var ok bool
		hostID, ok = normalizeRequiredHostID(hostValues[0])
		if !ok {
			writeError(w, NewError(400, "HOST_MODULE_REQUEST_INVALID", "hostId is invalid"))
			return
		}
	}
	if hostID == "" && present {
		writeError(w, NewError(400, "HOST_MODULE_REQUEST_INVALID", "hostId is invalid"))
		return
	}
	items, err := s.store.ListPendingTransitions(r.Context(), hostID)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleGetTransition(w http.ResponseWriter, r *http.Request) {
	transitionID, ok := transitionIDFromRequest(w, r)
	if !ok {
		return
	}
	record, err := s.store.GetTransition(r.Context(), transitionID)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, record)
}

func (s *Server) handleApproval(w http.ResponseWriter, r *http.Request) {
	transitionID, ok := transitionIDFromRequest(w, r)
	if !ok {
		return
	}
	var input ApprovalInput
	if err := decodeJSON(r, &input); err != nil {
		writeError(w, err)
		return
	}
	if input.Approved == nil || len(input.ApprovalRef) == 0 || !validText(input.ApprovalRef, 160) {
		writeError(w, NewError(400, "HOST_MODULE_APPROVAL_INVALID", "approval reference is invalid"))
		return
	}
	record, err := s.store.DecideTransition(r.Context(), transitionID, *input.Approved, input.ApprovalRef)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, record)
}

func (s *Server) handleClaim(w http.ResponseWriter, r *http.Request) {
	transitionID, ok := transitionIDFromRequest(w, r)
	if !ok {
		return
	}
	var input ClaimInput
	if err := decodeJSON(r, &input); err != nil {
		writeError(w, err)
		return
	}
	hostID, ok := normalizeRequiredHostID(input.HostID)
	if !ok {
		writeError(w, NewError(400, "HOST_MODULE_CLAIM_INVALID", "hostId is invalid"))
		return
	}
	leaseSeconds := input.LeaseSeconds
	if leaseSeconds == 0 {
		leaseSeconds = 60
	}
	if leaseSeconds < 5 || leaseSeconds > 3600 {
		writeError(w, NewError(400, "HOST_MODULE_CLAIM_INVALID", "leaseSeconds is invalid"))
		return
	}
	record, err := s.store.ClaimTransition(r.Context(), transitionID, hostID, leaseSeconds)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, record)
}

func (s *Server) handleResult(w http.ResponseWriter, r *http.Request) {
	transitionID, ok := transitionIDFromRequest(w, r)
	if !ok {
		return
	}
	var input ResultInput
	if err := decodeJSON(r, &input); err != nil {
		writeError(w, err)
		return
	}
	hostID, ok := normalizeRequiredHostID(input.HostID)
	if !ok || input.FencingToken <= 0 ||
		(input.Outcome != "applied" && input.Outcome != "failed") ||
		input.Generation == nil || *input.Generation < 0 || int64(*input.Generation) > MaxGeneration ||
		!validText(input.ObservedState, 80) || !validText(input.ErrorCode, 96) ||
		(input.Outcome == "applied" && input.ErrorCode != "") {
		writeError(w, NewError(400, "HOST_MODULE_RESULT_INVALID", "result is invalid"))
		return
	}
	record, err := s.store.CompleteTransition(
		r.Context(),
		transitionID,
		hostID,
		input.FencingToken,
		input.Outcome,
		*input.Generation,
		input.ObservedState,
		input.ErrorCode,
	)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, record)
}

type healthResponse struct {
	Status string `json:"status"`
}

func transitionIDFromRequest(w http.ResponseWriter, r *http.Request) (string, bool) {
	transitionID := r.PathValue("transitionID")
	if !validTransitionID(transitionID) {
		writeError(w, NewError(400, "HOST_MODULE_REQUEST_INVALID", "transitionId is invalid"))
		return "", false
	}
	return transitionID, true
}

func writeHealth(w http.ResponseWriter, status int, value string) {
	writeJSON(w, status, healthResponse{Status: value})
}

func decodeJSON(r *http.Request, target any) error {
	if r.Body == nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body is required")
	}
	body, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, maxBodyBytes))
	if err != nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body is invalid")
	}
	value, err := strictjson.Parse(body, strictjson.Limits{
		MaxBytes:       maxBodyBytes,
		MaxDepth:       8,
		MaxNodes:       4096,
		MaxStringBytes: maxBodyBytes,
		NumberPolicy:   strictjson.NumberInt64,
	})
	if err != nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body is invalid")
	}
	object, ok := value.(map[string]any)
	if !ok {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body must be one JSON object")
	}
	allowed, err := allowedJSONFields(target)
	if err != nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body is invalid")
	}
	for name, field := range object {
		if _, ok := allowed[name]; !ok {
			return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body contains an unknown field")
		}
		if field == nil {
			return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request fields must not be null")
		}
	}
	canonical, err := json.Marshal(object)
	if err != nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body is invalid")
	}
	decoder := json.NewDecoder(bytes.NewReader(canonical))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body is invalid")
	}
	if err := ensureNoExtraJSON(decoder); err != nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body must contain one JSON value")
	}
	return nil
}

func allowedJSONFields(target any) (map[string]struct{}, error) {
	targetType := reflect.TypeOf(target)
	if targetType.Kind() != reflect.Pointer || targetType.Elem().Kind() != reflect.Struct {
		return nil, errors.New("JSON target must be a pointer to struct")
	}
	structType := targetType.Elem()
	allowed := make(map[string]struct{}, structType.NumField())
	for index := 0; index < structType.NumField(); index++ {
		field := structType.Field(index)
		name := strings.Split(field.Tag.Get("json"), ",")[0]
		if name == "" || name == "-" {
			continue
		}
		allowed[name] = struct{}{}
	}
	return allowed, nil
}

func ensureNoExtraJSON(decoder *json.Decoder) error {
	var extra any
	err := decoder.Decode(&extra)
	if errors.Is(err, io.EOF) {
		return nil
	}
	if err == nil {
		return errors.New("multiple JSON values")
	}
	return err
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, err error) {
	var domain *Error
	if errors.As(err, &domain) {
		writeJSON(w, domain.Status, map[string]any{"error": map[string]any{"code": domain.Code, "message": domain.Message}})
		return
	}
	writeJSON(w, http.StatusInternalServerError, map[string]any{"error": map[string]any{"code": "HOST_MODULE_CONTROL_INTERNAL", "message": "internal error"}})
}
