package hostmodulecontrol

import (
	"encoding/hex"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/netbind"
)

const (
	ModeDisabled           = "disabled"
	ModeLocalQualification = "local-qualification-v1"
	defaultHTTPBind        = "127.0.0.1:8086"
	zeroBuildSHA           = "0000000000000000000000000000000000000000000000000000000000000000"
)

var (
	hex64Pattern    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	identityPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$`)
)

type Config struct {
	Mode             string
	WorkspaceID      string
	CallerID         string
	DatabaseURL      string
	BuildSHA         string
	TokenSHA256      string
	HTTPBind         string
	ShutdownDeadline time.Duration
}

func (c Config) Enabled() bool {
	return c.Mode == ModeLocalQualification
}

func LoadConfig(environment []string) (Config, error) {
	values, err := parseEnvironment(environment)
	if err != nil {
		return Config{}, err
	}
	mode := strings.TrimSpace(values["HOST_MODULE_CONTROL_MODE"])
	if mode == "" {
		mode = ModeDisabled
	}
	if mode != ModeDisabled && mode != ModeLocalQualification {
		return Config{}, fmt.Errorf("HOST_MODULE_CONTROL_MODE is invalid")
	}
	bind := strings.TrimSpace(values["HOST_MODULE_CONTROL_HTTP_BIND"])
	if bind == "" {
		bind = defaultHTTPBind
	}
	validatedBind, err := netbind.Validate(bind, "loopback")
	if err != nil {
		return Config{}, fmt.Errorf("HOST_MODULE_CONTROL_HTTP_BIND is invalid")
	}
	config := Config{
		Mode:             mode,
		BuildSHA:         zeroBuildSHA,
		HTTPBind:         validatedBind,
		ShutdownDeadline: 30 * time.Second,
	}
	if !config.Enabled() {
		return config, nil
	}
	config.DatabaseURL = strings.TrimSpace(values["DATABASE_URL"])
	databaseURL, parseErr := url.Parse(config.DatabaseURL)
	if parseErr != nil || (databaseURL.Scheme != "postgres" && databaseURL.Scheme != "postgresql") ||
		databaseURL.Host == "" || databaseURL.User == nil || databaseURL.Fragment != "" {
		return Config{}, fmt.Errorf("DATABASE_URL is invalid")
	}
	config.WorkspaceID = strings.TrimSpace(values["HOST_MODULE_CONTROL_WORKSPACE_ID"])
	config.CallerID = strings.TrimSpace(values["HOST_MODULE_CONTROL_CALLER_ID"])
	config.BuildSHA = strings.TrimSpace(values["HOST_MODULE_CONTROL_SERVICE_BUILD_SHA"])
	config.TokenSHA256 = strings.TrimSpace(values["HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256"])
	if !identityPattern.MatchString(config.WorkspaceID) ||
		!identityPattern.MatchString(config.CallerID) ||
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

func parseEnvironment(environment []string) (map[string]string, error) {
	allowed := map[string]struct{}{
		"HOST_MODULE_CONTROL_MODE":                {},
		"HOST_MODULE_CONTROL_HTTP_BIND":           {},
		"HOST_MODULE_CONTROL_WORKSPACE_ID":        {},
		"HOST_MODULE_CONTROL_CALLER_ID":           {},
		"HOST_MODULE_CONTROL_SERVICE_BUILD_SHA":   {},
		"HOST_MODULE_CONTROL_BEARER_TOKEN_SHA256": {},
		"DATABASE_URL":                            {},
	}
	values := make(map[string]string)
	for _, entry := range environment {
		name, value, found := strings.Cut(entry, "=")
		if !found || name == "" {
			continue
		}
		if _, duplicate := values[name]; duplicate {
			return nil, fmt.Errorf("duplicate environment variable %s", name)
		}
		values[name] = value
		if strings.HasPrefix(name, "HOST_MODULE_CONTROL_") {
			if _, ok := allowed[name]; !ok {
				return nil, fmt.Errorf("unknown Host Module Control environment variable %s", name)
			}
		}
	}
	return values, nil
}
