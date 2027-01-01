package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/hostmodulecontrol"
	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/testsupport"
)

func TestHostModuleControlImageDefaultOff(t *testing.T) {
	origin := strings.TrimRight(os.Getenv("WORKFLOW_CONTROL_HOST_MODULE_DEFAULT_ORIGIN"), "/")
	if origin == "" {
		t.Skip("Host Module Control default-off image origin is not configured")
	}
	client := &http.Client{Timeout: 2 * time.Second}
	get := func(path string) (int, string) {
		t.Helper()
		response, err := client.Get(origin + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(io.LimitReader(response.Body, 4096))
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		return response.StatusCode, string(body)
	}
	if status, body := get("/health/live"); status != http.StatusOK || body != "{\"status\":\"live\"}\n" {
		t.Fatalf("default-off live status=%d body=%q", status, body)
	}
	if status, body := get("/health/ready"); status != http.StatusOK || body != "{\"status\":\"ready\"}\n" {
		t.Fatalf("default-off ready status=%d body=%q", status, body)
	}
	status, body := get("/health/version")
	if status != http.StatusOK {
		t.Fatalf("default-off version status=%d body=%q", status, body)
	}
	var version struct {
		Service  string `json:"service"`
		Mode     string `json:"mode"`
		BuildSHA string `json:"buildSha"`
	}
	if err := json.Unmarshal([]byte(body), &version); err != nil {
		t.Fatalf("decode default-off version: %v body=%q", err, body)
	}
	if version.Service != "host-module-control" || version.Mode != "disabled" ||
		version.BuildSHA != strings.Repeat("0", 64) {
		t.Fatalf("default-off version drifted: %+v body=%q", version, body)
	}
	if status, body := get("/v1/catalog"); status != http.StatusServiceUnavailable ||
		!strings.Contains(body, "HOST_MODULE_CONTROL_DISABLED") {
		t.Fatalf("default-off data route status=%d body=%q", status, body)
	}
}

func TestHostModuleControlLocalQualificationEndToEnd(t *testing.T) {
	simplePool := testsupport.OpenPostgres(t)
	var schema string
	if err := simplePool.QueryRow(context.Background(), "SELECT current_schema()").Scan(&schema); err != nil {
		t.Fatalf("resolve isolated schema: %v", err)
	}
	if _, err := simplePool.Exec(context.Background(), `
CREATE TABLE schema_migrations(version BIGINT PRIMARY KEY, dirty BOOLEAN NOT NULL);
INSERT INTO schema_migrations(version, dirty) VALUES (13, false)`); err != nil {
		t.Fatalf("seed schema migration metadata: %v", err)
	}
	baseDatabaseURL := os.Getenv("DATABASE_URL")
	parsedURL, err := url.Parse(baseDatabaseURL)
	if err != nil {
		t.Fatal(err)
	}
	query := parsedURL.Query()
	query.Set("search_path", schema)
	parsedURL.RawQuery = query.Encode()

	const (
		workspace = "workspace.e2e"
		caller    = "typescript:host-module-e2e"
		token     = "host-module-e2e-token"
		buildSHA  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	)
	tokenDigest := sha256.Sum256([]byte(token))
	config, err := hostmodulecontrol.LoadConfig([]string{
		"HOST_MODULE_CONTROL_MODE=" + hostmodulecontrol.ModeLocalQualification,
		"HOST_MODULE_CONTROL_HTTP_BIND=127.0.0.1:8086",
		"HOST_MODULE_CONTROL_WORKSPACE_ID=" + workspace,
		"HOST_MODULE_CONTROL_CALLER_ID=" + caller,
		"HOST_MODULE_CONTROL_SERVICE_BUILD_SHA=" + buildSHA,
		"HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256=" + hex.EncodeToString(tokenDigest[:]),
		"DATABASE_URL=" + parsedURL.String(),
	})
	if err != nil {
		t.Fatalf("LoadConfig enabled qualification: %v", err)
	}
	store, closeStore, err := openStore(context.Background(), config)
	if err != nil {
		t.Fatalf("openStore enabled qualification in schema %q: %v", schema, err)
	}
	defer closeStore()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := newHTTPServer(config, hostmodulecontrol.NewHandler(config, store))
	runCtx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- serve(runCtx, server, listener, 2*time.Second) }()
	defer func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("enabled qualification shutdown: %v", err)
			}
		case <-time.After(3 * time.Second):
			t.Error("enabled qualification server did not stop")
		}
	}()

	origin := "http://" + listener.Addr().String()
	client := &http.Client{Timeout: 3 * time.Second}
	request := func(method, path, body string, authenticated bool) (int, []byte) {
		t.Helper()
		httpRequest, err := http.NewRequestWithContext(runCtx, method, origin+path, bytes.NewBufferString(body))
		if err != nil {
			t.Fatal(err)
		}
		httpRequest.Header.Set("Content-Type", "application/json")
		if authenticated {
			httpRequest.Header.Set("Authorization", "Bearer "+token)
			httpRequest.Header.Set("X-OpenSlack-Service-Build", buildSHA)
			httpRequest.Header.Set("X-OpenSlack-Workspace", workspace)
			httpRequest.Header.Set("X-OpenSlack-Caller", caller)
		}
		response, err := client.Do(httpRequest)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer response.Body.Close()
		responseBody, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, responseBody
	}

	deadline := time.Now().Add(2 * time.Second)
	for {
		status, body := request(http.MethodGet, "/health/ready", "", false)
		if status == http.StatusOK && string(body) == "{\"status\":\"ready\"}\n" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("enabled readiness did not become ready: status=%d body=%q", status, body)
		}
		time.Sleep(10 * time.Millisecond)
	}
	status, body := request(http.MethodGet, "/health/version", "", false)
	if status != http.StatusOK {
		t.Fatalf("enabled version status=%d body=%q", status, body)
	}
	var version struct {
		Mode     string `json:"mode"`
		BuildSHA string `json:"buildSha"`
	}
	if err := json.Unmarshal(body, &version); err != nil || version.Mode != hostmodulecontrol.ModeLocalQualification || version.BuildSHA != buildSHA {
		t.Fatalf("enabled version=%+v err=%v body=%q", version, err, body)
	}
	if status, body := request(http.MethodGet, "/v1/catalog", "", false); status != http.StatusUnauthorized {
		t.Fatalf("enabled data route without credentials status=%d body=%q", status, body)
	}

	catalog, err := json.Marshal(hostmodulecontrol.CatalogEntry{
		ModuleID: "test.e2e", Version: "1.0.0", Description: "Qualified over HTTP",
		Digest: "sha256:" + strings.Repeat("b", 64), Replaceable: true, RequiresApproval: false,
		RequiredCapabilities: []string{}, Effects: []string{}, Risk: "low",
	})
	if err != nil {
		t.Fatal(err)
	}
	if status, body := request(http.MethodPost, "/v1/catalog", string(catalog), true); status != http.StatusCreated {
		t.Fatalf("enabled catalog status=%d body=%q", status, body)
	}
	if status, body := request(http.MethodPost, "/v1/transitions",
		`{"transitionId":"e2e-claim","moduleId":"test.e2e","version":"1.0.0","action":"activate","hostId":"host-e2e"}`,
		true); status != http.StatusCreated {
		t.Fatalf("enabled transition status=%d body=%q", status, body)
	}
	status, body = request(http.MethodPost, "/v1/transitions/e2e-claim/claim", `{"hostId":"host-e2e"}`, true)
	if status != http.StatusOK {
		t.Fatalf("enabled default-protocol claim status=%d body=%q", status, body)
	}
	var claimed hostmodulecontrol.TransitionRecord
	if err := json.Unmarshal(body, &claimed); err != nil {
		t.Fatal(err)
	}
	if claimed.Status != hostmodulecontrol.StatusClaimed || claimed.FencingToken != 1 || claimed.LeaseExpiresAt == nil {
		t.Fatalf("enabled claim did not persist fencing and lease: %+v", claimed)
	}
	if status, body := request(http.MethodPost, "/v1/transitions/e2e-claim/result",
		`{"hostId":"host-e2e","fencingToken":1,"outcome":"applied","generation":1,"observedState":"active"}`,
		true); status != http.StatusOK {
		t.Fatalf("enabled result status=%d body=%q", status, body)
	}
}
