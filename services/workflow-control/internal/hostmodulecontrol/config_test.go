package hostmodulecontrol

import (
	"sort"
	"strings"
	"testing"
	"time"
)

func environment(values map[string]string) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	result := make([]string, 0, len(keys))
	for _, key := range keys {
		result = append(result, key+"="+values[key])
	}
	return result
}

func TestLoadConfigDefaultsDisabledModeAndValidatesLoopback(t *testing.T) {
	for name, mode := range map[string]string{"unset": "", "explicit": "disabled"} {
		t.Run(name, func(t *testing.T) {
			values := map[string]string{}
			if mode != "" {
				values["HOST_MODULE_CONTROL_MODE"] = mode
			}
			config, err := LoadConfig(environment(values))
			if err != nil {
				t.Fatal(err)
			}
			if config.Mode != ModeDisabled || config.Enabled() ||
				config.HTTPBind != "127.0.0.1:8086" || config.BuildSHA != zeroBuildSHA ||
				config.ShutdownDeadline != 30*time.Second {
				t.Fatalf("unexpected disabled config: %+v", config)
			}
		})
	}
	disabledWithRawBindings := map[string]string{
		"HOST_MODULE_CONTROL_MODE":                ModeDisabled,
		"HOST_MODULE_CONTROL_SERVICE_BUILD_SHA":   strings.Repeat("f", 64),
		"HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256": strings.Repeat("e", 64),
		"HOST_MODULE_CONTROL_WORKSPACE_ID":        "untrusted-workspace",
		"HOST_MODULE_CONTROL_CALLER_ID":           "untrusted-caller",
	}
	disabled, err := LoadConfig(environment(disabledWithRawBindings))
	if err != nil {
		t.Fatal(err)
	}
	if disabled.BuildSHA != zeroBuildSHA || disabled.TokenSHA256 != "" || disabled.WorkspaceID != "" || disabled.CallerID != "" {
		t.Fatalf("disabled mode retained unvalidated bindings: %+v", disabled)
	}
	if _, err := LoadConfig(environment(map[string]string{"HOST_MODULE_CONTROL_MODE": "enabled"})); err == nil {
		t.Fatal("unknown mode was accepted")
	}
	if _, err := LoadConfig([]string{"HOST_MODULE_CONTROL_MODEE=disabled"}); err == nil {
		t.Fatal("misspelled environment variable was silently ignored")
	}
	if _, err := LoadConfig([]string{
		"HOST_MODULE_CONTROL_MODE=disabled",
		"HOST_MODULE_CONTROL_MODE=disabled",
	}); err == nil {
		t.Fatal("duplicate environment variable was accepted")
	}
	if _, err := LoadConfig([]string{"HOST_MODULE_CONTROL_MODE=disabled", "UNRELATED=value"}); err != nil {
		t.Fatalf("unrelated environment variable was rejected: %v", err)
	}
	for _, bind := range []string{
		"0.0.0.0:8086", ":8086", "localhost:8086", "203.0.113.10:8086",
		"192.168.1.10:8086", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:65536",
	} {
		if _, err := LoadConfig(environment(map[string]string{"HOST_MODULE_CONTROL_HTTP_BIND": bind})); err == nil {
			t.Fatalf("non-loopback or malformed bind %q was accepted", bind)
		}
	}
}

func TestLoadConfigEnabledModeUsesClosedBindings(t *testing.T) {
	values := map[string]string{
		"HOST_MODULE_CONTROL_MODE":                ModeLocalQualification,
		"HOST_MODULE_CONTROL_WORKSPACE_ID":        "workspace.test",
		"HOST_MODULE_CONTROL_CALLER_ID":           "typescript:host-module-test",
		"HOST_MODULE_CONTROL_SERVICE_BUILD_SHA":   strings.Repeat("a", 64),
		"HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256": strings.Repeat("b", 64),
		"HOST_MODULE_CONTROL_HTTP_BIND":           "[::1]:8086",
		"DATABASE_URL":                            "  postgres://openslack:test@db.example:5432/workflow?sslmode=require  ",
	}
	config, err := LoadConfig(environment(values))
	if err != nil {
		t.Fatal(err)
	}
	if !config.Enabled() || config.Mode != ModeLocalQualification || config.HTTPBind != "[::1]:8086" ||
		config.DatabaseURL != "postgres://openslack:test@db.example:5432/workflow?sslmode=require" {
		t.Fatalf("unexpected enabled config: %+v", config)
	}
	delete(values, "HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256")
	if _, err := LoadConfig(environment(values)); err == nil {
		t.Fatal("enabled mode with missing token hash key was accepted")
	}
}

func TestLoadConfigRejectsMalformedDatabaseURLAndIdentities(t *testing.T) {
	base := func() map[string]string {
		return map[string]string{
			"HOST_MODULE_CONTROL_MODE":                ModeLocalQualification,
			"HOST_MODULE_CONTROL_WORKSPACE_ID":        "workspace.test",
			"HOST_MODULE_CONTROL_CALLER_ID":           "typescript:host-module-test",
			"HOST_MODULE_CONTROL_SERVICE_BUILD_SHA":   strings.Repeat("a", 64),
			"HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256": strings.Repeat("b", 64),
			"DATABASE_URL":                            "postgresql://openslack:test@db.example/workflow",
		}
	}
	for name, databaseURL := range map[string]string{
		"missing":       "",
		"bad scheme":    "mysql://openslack:test@db.example/workflow",
		"missing host":  "postgres://",
		"missing user":  "postgres://db.example/workflow",
		"with fragment": "postgres://openslack:test@db.example/workflow#fragment",
	} {
		values := base()
		values["DATABASE_URL"] = databaseURL
		if _, err := LoadConfig(environment(values)); err == nil {
			t.Fatalf("DATABASE_URL %s was accepted: %q", name, databaseURL)
		}
	}
	for name, identity := range map[string]string{
		"empty":       "",
		"unicode":     strings.Repeat("宿", 160),
		"control":     "workspace\nother",
		"leading dot": ".workspace",
		"too long":    "w" + strings.Repeat("a", 160),
	} {
		values := base()
		values["HOST_MODULE_CONTROL_WORKSPACE_ID"] = identity
		if _, err := LoadConfig(environment(values)); err == nil {
			t.Fatalf("%s workspace identity was accepted", name)
		}
		values = base()
		values["HOST_MODULE_CONTROL_CALLER_ID"] = identity
		if _, err := LoadConfig(environment(values)); err == nil {
			t.Fatalf("%s caller identity was accepted", name)
		}
	}
	values := base()
	values["HOST_MODULE_CONTROL_WORKSPACE_ID"] = strings.Repeat("w", 160)
	values["HOST_MODULE_CONTROL_CALLER_ID"] = strings.Repeat("c", 160)
	if _, err := LoadConfig(environment(values)); err != nil {
		t.Fatalf("ASCII identities at 160 characters were rejected: %v", err)
	}
}
