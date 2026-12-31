package hostmodulecontrol

import (
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/netbind"
)

const (
	ModeDisabled           = "disabled"
	ModeLocalQualification = "local-qualification-v1"
	defaultHTTPBind        = "127.0.0.1:8086"
)

var hex64Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

type Config struct {
	Mode             string
	WorkspaceID      string
	CallerID         string
	BuildSHA         string
	TokenSHA256      string
	HTTPBind         string
	ShutdownDeadline time.Duration
}

func (c Config) Enabled() bool {
	return c.Mode == ModeLocalQualification
}

func LoadConfig(getenv func(string) string) (Config, error) {
	config := Config{
		Mode:             strings.TrimSpace(getenv("HOST_MODULE_CONTROL_MODE")),
		WorkspaceID:      strings.TrimSpace(getenv("HOST_MODULE_CONTROL_WORKSPACE_ID")),
		CallerID:         strings.TrimSpace(getenv("HOST_MODULE_CONTROL_CALLER_ID")),
		BuildSHA:         strings.TrimSpace(getenv("HOST_MODULE_CONTROL_SERVICE_BUILD_SHA")),
		TokenSHA256:      strings.TrimSpace(getenv("HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256")),
		HTTPBind:         strings.TrimSpace(getenv("HOST_MODULE_CONTROL_HTTP_BIND")),
		ShutdownDeadline: 30 * time.Second,
	}
	if config.HTTPBind == "" {
		config.HTTPBind = defaultHTTPBind
	}
	if config.Mode == "" {
		config.Mode = ModeDisabled
	}
	if config.Mode != ModeDisabled && config.Mode != ModeLocalQualification {
		return Config{}, fmt.Errorf("HOST_MODULE_CONTROL_MODE is invalid")
	}
	validatedBind, err := netbind.Validate(config.HTTPBind, "loopback")
	if err != nil {
		return Config{}, fmt.Errorf("HOST_MODULE_CONTROL_HTTP_BIND is invalid")
	}
	config.HTTPBind = validatedBind
	if !config.Enabled() {
		return config, nil
	}
	if config.WorkspaceID == "" || len(config.WorkspaceID) > 160 ||
		config.CallerID == "" || len(config.CallerID) > 160 ||
		!hex64Pattern.MatchString(config.BuildSHA) ||
		!hex64Pattern.MatchString(config.TokenSHA256) {
		return Config{}, fmt.Errorf("host module control local qualification bindings are incomplete")
	}
	if len(config.TokenSHA256) != 64 {
		return Config{}, fmt.Errorf("token hash is invalid")
	}
	if _, err := hex.DecodeString(config.TokenSHA256); err != nil {
		return Config{}, fmt.Errorf("token hash is invalid")
	}
	return config, nil
}
