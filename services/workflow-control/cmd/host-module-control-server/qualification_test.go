package main

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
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
