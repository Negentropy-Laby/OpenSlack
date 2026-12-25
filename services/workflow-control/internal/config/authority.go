package config

import (
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/authoritybinding"
	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/netbind"
)

const (
	AuthorityModeDisabled           AuthorityMode = "disabled"
	AuthorityModeLocalQualification AuthorityMode = "local-qualification-v1"
	AuthorityModeNewRecordCanary    AuthorityMode = "new-record-canary-v1"
	defaultAuthorityHTTPBind                      = "127.0.0.1:8082"
	zeroBuildSHA                                  = "0000000000000000000000000000000000000000000000000000000000000000"
	MaxAuthorityDrainEpochs                       = 16
)

type AuthorityMode string

func (mode AuthorityMode) Enabled() bool {
	return mode == AuthorityModeLocalQualification || mode == AuthorityModeNewRecordCanary
}
func (mode AuthorityMode) Qualification() bool { return mode == AuthorityModeLocalQualification }
func (mode AuthorityMode) Canary() bool        { return mode == AuthorityModeNewRecordCanary }

type AuthorityConfig struct {
	Mode              AuthorityMode
	AcceptNewRecords  bool
	DrainEpochs       []int64
	DatabaseURL       string
	HTTPBind          string
	NetworkMode       string
	ServiceBuildSHA   string
	BearerTokenSHA256 string
	WorkspaceID       string
	CallerID          string
	RoutingEpoch      int64
	ShutdownDeadline  time.Duration
}

func LoadAuthority() (AuthorityConfig, error) {
	return LoadAuthorityEnvironment(os.Environ())
}

// LoadAuthorityEnvironment keeps the default deliberately inert. Authority
// requests require either the frozen local qualification mode or the explicit
// new-record canary mode; canary acceptance is a separate default-off switch.
func LoadAuthorityEnvironment(environment []string) (AuthorityConfig, error) {
	values, err := parseAuthorityEnvironment(environment)
	if err != nil {
		return AuthorityConfig{}, err
	}
	mode := AuthorityMode(strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_MODE"]))
	if mode == "" {
		mode = AuthorityModeDisabled
	}
	if mode != AuthorityModeDisabled && mode != AuthorityModeLocalQualification && mode != AuthorityModeNewRecordCanary {
		return AuthorityConfig{}, fmt.Errorf("WORKFLOW_CONTROL_AUTHORITY_MODE must be disabled, local-qualification-v1, or new-record-canary-v1")
	}
	bind := strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_HTTP_BIND"])
	if bind == "" {
		bind = defaultAuthorityHTTPBind
	}
	modeName := strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_NETWORK_MODE"])
	if modeName == "" {
		modeName = NetworkLoopback
	}
	if modeName != NetworkLoopback && modeName != NetworkInternal {
		return AuthorityConfig{}, fmt.Errorf("WORKFLOW_CONTROL_AUTHORITY_NETWORK_MODE must be loopback or internal")
	}
	bind, err = netbind.Validate(bind, modeName)
	if err != nil {
		return AuthorityConfig{}, fmt.Errorf("authority HTTP bind: %w", err)
	}
	config := AuthorityConfig{
		Mode:     mode,
		HTTPBind: bind, NetworkMode: modeName, ServiceBuildSHA: zeroBuildSHA, ShutdownDeadline: 30 * time.Second,
	}
	if !config.Mode.Enabled() {
		if strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_ACCEPT_NEW_RECORDS"]) != "" ||
			strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_DRAIN_EPOCHS"]) != "" {
			return AuthorityConfig{}, fmt.Errorf("authority record policy requires an enabled authority mode")
		}
		return config, nil
	}

	databaseURL := strings.TrimSpace(values["DATABASE_URL"])
	parsed, parseErr := url.Parse(databaseURL)
	if parseErr != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") || parsed.Host == "" || parsed.User == nil || parsed.Fragment != "" {
		return AuthorityConfig{}, fmt.Errorf("DATABASE_URL must be a valid postgres URL with host and user")
	}
	buildSHA := strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_SERVICE_BUILD_SHA"])
	tokenHash := strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_BEARER_TOKEN_SHA256"])
	if !buildPattern.MatchString(buildSHA) || !buildPattern.MatchString(tokenHash) {
		return AuthorityConfig{}, fmt.Errorf("authority build and bearer token hashes must be 64 lowercase hexadecimal characters")
	}
	workspaceID := strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_WORKSPACE_ID"])
	callerID := strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_CALLER_ID"])
	if !authorityIdentityPattern.MatchString(workspaceID) || !authorityIdentityPattern.MatchString(callerID) {
		return AuthorityConfig{}, fmt.Errorf("authority workspace and caller identities are required")
	}
	routingEpoch, epochOK := authoritybinding.ParseRoutingEpoch(strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_ROUTING_EPOCH"]))
	if !epochOK {
		return AuthorityConfig{}, fmt.Errorf("WORKFLOW_CONTROL_AUTHORITY_ROUTING_EPOCH must be a positive integer")
	}
	config.DatabaseURL = databaseURL
	config.ServiceBuildSHA = buildSHA
	config.BearerTokenSHA256 = tokenHash
	config.WorkspaceID = workspaceID
	config.CallerID = callerID
	config.RoutingEpoch = routingEpoch
	acceptText := strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_ACCEPT_NEW_RECORDS"])
	drainText := strings.TrimSpace(values["WORKFLOW_CONTROL_AUTHORITY_DRAIN_EPOCHS"])
	if config.Mode.Qualification() {
		if acceptText != "" || drainText != "" {
			return AuthorityConfig{}, fmt.Errorf("qualification mode does not accept production record policy")
		}
		return config, nil
	}
	if acceptText != "true" && acceptText != "false" {
		return AuthorityConfig{}, fmt.Errorf("WORKFLOW_CONTROL_AUTHORITY_ACCEPT_NEW_RECORDS must be true or false")
	}
	config.AcceptNewRecords = acceptText == "true"
	if drainText != "" {
		parts := strings.Split(drainText, ",")
		if len(parts) > MaxAuthorityDrainEpochs {
			return AuthorityConfig{}, fmt.Errorf("WORKFLOW_CONTROL_AUTHORITY_DRAIN_EPOCHS exceeds its bound")
		}
		seen := map[int64]struct{}{routingEpoch: {}}
		for _, part := range parts {
			if part == "" || strings.TrimSpace(part) != part {
				return AuthorityConfig{}, fmt.Errorf("WORKFLOW_CONTROL_AUTHORITY_DRAIN_EPOCHS must be canonical")
			}
			epoch, epochOK := authoritybinding.ParseRoutingEpoch(part)
			if !epochOK {
				return AuthorityConfig{}, fmt.Errorf("WORKFLOW_CONTROL_AUTHORITY_DRAIN_EPOCHS must contain positive safe integers")
			}
			if _, duplicate := seen[epoch]; duplicate {
				return AuthorityConfig{}, fmt.Errorf("WORKFLOW_CONTROL_AUTHORITY_DRAIN_EPOCHS must be unique and exclude the active epoch")
			}
			seen[epoch] = struct{}{}
			config.DrainEpochs = append(config.DrainEpochs, epoch)
		}
	}
	return config, nil
}

var authorityIdentityPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$`)

func parseAuthorityEnvironment(environment []string) (map[string]string, error) {
	allowed := map[string]struct{}{
		"DATABASE_URL":                                   {},
		"WORKFLOW_CONTROL_AUTHORITY_MODE":                {},
		"WORKFLOW_CONTROL_AUTHORITY_HTTP_BIND":           {},
		"WORKFLOW_CONTROL_AUTHORITY_NETWORK_MODE":        {},
		"WORKFLOW_CONTROL_AUTHORITY_SERVICE_BUILD_SHA":   {},
		"WORKFLOW_CONTROL_AUTHORITY_BEARER_TOKEN_SHA256": {},
		"WORKFLOW_CONTROL_AUTHORITY_WORKSPACE_ID":        {},
		"WORKFLOW_CONTROL_AUTHORITY_CALLER_ID":           {},
		"WORKFLOW_CONTROL_AUTHORITY_ROUTING_EPOCH":       {},
		"WORKFLOW_CONTROL_AUTHORITY_ACCEPT_NEW_RECORDS":  {},
		"WORKFLOW_CONTROL_AUTHORITY_DRAIN_EPOCHS":        {},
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
		if strings.HasPrefix(name, "WORKFLOW_CONTROL_AUTHORITY_") {
			if _, ok := allowed[name]; !ok {
				return nil, fmt.Errorf("unknown Workflow Control Authority environment variable %s", name)
			}
		}
	}
	return values, nil
}
