package hostmodulecontrol

import (
	"strings"
	"testing"
	"time"
)

func environment(values map[string]string) func(string) string {
	return func(key string) string { return values[key] }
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
				config.HTTPBind != "127.0.0.1:8086" || config.ShutdownDeadline != 30*time.Second {
				t.Fatalf("unexpected disabled config: %+v", config)
			}
		})
	}
	if _, err := LoadConfig(environment(map[string]string{"HOST_MODULE_CONTROL_MODE": "enabled"})); err == nil {
		t.Fatal("unknown mode was accepted")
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
	}
	config, err := LoadConfig(environment(values))
	if err != nil {
		t.Fatal(err)
	}
	if !config.Enabled() || config.Mode != ModeLocalQualification || config.HTTPBind != "[::1]:8086" {
		t.Fatalf("unexpected enabled config: %+v", config)
	}
	delete(values, "HOST_MODULE_CONTROL_TOKEN_SHA256")
	values["HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256"] = ""
	if _, err := LoadConfig(environment(values)); err == nil {
		t.Fatal("enabled mode without token hash was accepted")
	}
}
