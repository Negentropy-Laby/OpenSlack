package hostmodulecontrol

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

const maxBodyBytes = 1 << 20

const (
	headerServiceBuild = "X-OpenSlack-Service-Build"
	headerWorkspace    = "X-OpenSlack-Workspace"
	headerCaller       = "X-OpenSlack-Caller"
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
	if s.store == nil || s.store.Ping(r.Context()) != nil {
		writeHealth(w, http.StatusServiceUnavailable, "not_ready")
		return
	}
	writeHealth(w, http.StatusOK, "ready")
}

func (s *Server) handleVersion(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"service":  "host-module-control",
		"mode":     s.config.Mode,
		"buildSha": s.config.BuildSHA,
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
		auth := strings.TrimSpace(r.Header.Get("Authorization"))
		const prefix = "Bearer "
		if !strings.HasPrefix(auth, prefix) || len(auth) <= len(prefix) {
			writeError(w, NewError(401, "HOST_MODULE_CONTROL_UNAUTHORIZED", "request is not authenticated"))
			return
		}
		token := strings.TrimSpace(strings.TrimPrefix(auth, prefix))
		sum := sha256.Sum256([]byte(token))
		expected, err := hex.DecodeString(s.config.TokenSHA256)
		if err != nil || len(expected) != len(sum) ||
			subtle.ConstantTimeCompare(sum[:], expected) != 1 {
			writeError(w, NewError(401, "HOST_MODULE_CONTROL_UNAUTHORIZED", "request is not authenticated"))
			return
		}
		if r.Header.Get(headerServiceBuild) != s.config.BuildSHA ||
			r.Header.Get(headerWorkspace) != s.config.WorkspaceID ||
			r.Header.Get(headerCaller) != s.config.CallerID {
			writeError(w, NewError(403, "HOST_MODULE_CONTROL_FORBIDDEN", "request binding does not match"))
			return
		}
		next(w, r)
	}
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
	var entry CatalogEntry
	if err := decodeJSON(r, &entry); err != nil {
		writeError(w, err)
		return
	}
	if err := ValidateCatalogEntry(entry); err != nil {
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
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	if len(hostID) > 160 {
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
	record, err := s.store.GetTransition(r.Context(), r.PathValue("transitionID"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, record)
}

func (s *Server) handleApproval(w http.ResponseWriter, r *http.Request) {
	var input ApprovalInput
	if err := decodeJSON(r, &input); err != nil {
		writeError(w, err)
		return
	}
	if input.Approved == nil || len(input.ApprovalRef) == 0 || len(input.ApprovalRef) > 160 {
		writeError(w, NewError(400, "HOST_MODULE_APPROVAL_INVALID", "approval reference is invalid"))
		return
	}
	record, err := s.store.DecideTransition(r.Context(), r.PathValue("transitionID"), *input.Approved, input.ApprovalRef)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, record)
}

func (s *Server) handleClaim(w http.ResponseWriter, r *http.Request) {
	var input ClaimInput
	if err := decodeJSON(r, &input); err != nil {
		writeError(w, err)
		return
	}
	hostID := strings.TrimSpace(input.HostID)
	if hostID == "" || len(hostID) > 160 {
		writeError(w, NewError(400, "HOST_MODULE_CLAIM_INVALID", "hostId is invalid"))
		return
	}
	hostID = NormalizeHostID(hostID)
	leaseSeconds := input.LeaseSeconds
	if leaseSeconds == 0 {
		leaseSeconds = 60
	}
	if leaseSeconds < 5 || leaseSeconds > 3600 {
		writeError(w, NewError(400, "HOST_MODULE_CLAIM_INVALID", "leaseSeconds is invalid"))
		return
	}
	record, err := s.store.ClaimTransition(r.Context(), r.PathValue("transitionID"), hostID, leaseSeconds)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, record)
}

func (s *Server) handleResult(w http.ResponseWriter, r *http.Request) {
	var input ResultInput
	if err := decodeJSON(r, &input); err != nil {
		writeError(w, err)
		return
	}
	hostID := strings.TrimSpace(input.HostID)
	if hostID == "" || len(hostID) > 160 || input.FencingToken <= 0 ||
		(input.Outcome != "applied" && input.Outcome != "failed") ||
		input.Generation == nil || *input.Generation < 0 || int64(*input.Generation) > MaxGeneration ||
		len(input.ObservedState) > 80 || len(input.ErrorCode) > 96 {
		writeError(w, NewError(400, "HOST_MODULE_RESULT_INVALID", "result is invalid"))
		return
	}
	record, err := s.store.CompleteTransition(
		r.Context(),
		r.PathValue("transitionID"),
		NormalizeHostID(hostID),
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

func writeHealth(w http.ResponseWriter, status int, value string) {
	writeJSON(w, status, healthResponse{Status: value})
}

func decodeJSON(r *http.Request, target any) error {
	if r.Body == nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body is required")
	}
	body := http.MaxBytesReader(nil, r.Body, maxBodyBytes)
	decoder := json.NewDecoder(body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body is invalid")
	}
	if err := ensureNoExtraJSON(decoder); err != nil {
		return NewError(400, "HOST_MODULE_REQUEST_INVALID", "request body must contain one JSON value")
	}
	return nil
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
