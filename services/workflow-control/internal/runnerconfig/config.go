// Package runnerconfig loads the closed, explicitly enabled Go-authority v2
// runner control configuration.
package runnerconfig

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/authoritybinding"
	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/netbind"
	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/runnerstore"
	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/serviceorigin"
)

const (
	EnabledValue    = "1"
	NetworkLoopback = "loopback"
	NetworkInternal = "internal"

	defaultHTTPBind              = "127.0.0.1:8081"
	defaultLeaseOfferTimeout     = 10 * time.Second
	DefaultLeaseDuration         = 60 * time.Second
	MinConfigurableLeaseDuration = DefaultLeaseDuration
)

var (
	hashPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
	safeID      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$`)
)

type Config struct {
	DatabaseURL                  string
	HTTPBind                     string
	NetworkMode                  string
	OriginPolicy                 serviceorigin.Policy
	OriginGuard                  serviceorigin.Guard
	ServiceBuildSHA              string
	BearerTokenSHA256            string
	WorkspaceID                  string
	SupervisorInstanceID         string
	BundleRoot                   string
	BundleManifestSHA256         string
	WorkspaceRoot                string
	DescriptorRoot               string
	V2RuntimeDeliveryEnabled     bool
	V2RuntimeDeliveryOrigin      string
	V2RuntimeDeliveryBearerToken string
	V2RuntimeDeliveryJournalRoot string
	V2BudgetOrigin               string
	V2BudgetBearerToken          string
	V2BudgetCallerID             string
	V2RunAuthorityEnabled        bool
	V2RunAuthorityOrigin         string
	V2RunAuthorityBearerToken    string
	V2RunAuthorityBearerSHA256   string
	V2RunAuthorityCallerID       string
	V2RunAuthorityBuildSHA       string

	ShutdownDeadline  time.Duration
	MaxProcesses      int
	LeaseOfferTimeout time.Duration
	LeaseDuration     time.Duration
	HeartbeatInterval time.Duration
	CancelGrace       time.Duration
	TerminalExitGrace time.Duration
	PollInterval      time.Duration
	RecoveryInterval  time.Duration
}

// V2RuntimeDeliveryRuntime is produced only after LoadEnvironment validates
// the complete schema-8 runtime-delivery configuration. Downstream worker
// injection consumes this typed value without maintaining a second validator.
type V2RuntimeDeliveryRuntime struct {
	Origin         string
	BearerToken    string
	BearerSHA256   string
	JournalRoot    string
	BudgetOrigin   string
	BudgetToken    string
	BudgetCallerID string
}

type V2RunAuthorityRuntime struct {
	Origin        string
	BearerToken   string
	BearerSHA256  string
	CallerID      string
	ExpectedBuild string
}

func (config Config) V2RuntimeDeliveryRuntime() *V2RuntimeDeliveryRuntime {
	if !config.V2RuntimeDeliveryEnabled {
		return nil
	}
	return &V2RuntimeDeliveryRuntime{
		Origin: config.V2RuntimeDeliveryOrigin, BearerToken: config.V2RuntimeDeliveryBearerToken,
		BearerSHA256: config.BearerTokenSHA256, JournalRoot: config.V2RuntimeDeliveryJournalRoot,
		BudgetOrigin: config.V2BudgetOrigin, BudgetToken: config.V2BudgetBearerToken,
		BudgetCallerID: config.V2BudgetCallerID,
	}
}

func (config Config) V2RunAuthorityRuntime() *V2RunAuthorityRuntime {
	if !config.V2RunAuthorityEnabled {
		return nil
	}
	return &V2RunAuthorityRuntime{
		Origin: config.V2RunAuthorityOrigin, BearerToken: config.V2RunAuthorityBearerToken,
		BearerSHA256: config.V2RunAuthorityBearerSHA256, CallerID: config.V2RunAuthorityCallerID,
		ExpectedBuild: config.V2RunAuthorityBuildSHA,
	}
}

func Load() (Config, error) { return LoadEnvironment(os.Environ()) }

func LoadEnvironment(environment []string) (Config, error) {
	values, err := parse(environment)
	if err != nil {
		return Config{}, err
	}
	if values["WORKFLOW_RUNNER_CONTROL_ENABLED"] != EnabledValue {
		return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_ENABLED must be exactly 1")
	}
	databaseURL, err := postgresURL(values["DATABASE_URL"])
	if err != nil {
		return Config{}, err
	}
	mode := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_NETWORK_MODE"])
	if mode == "" {
		mode = NetworkLoopback
	}
	if mode != NetworkLoopback && mode != NetworkInternal {
		return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_NETWORK_MODE must be loopback or internal")
	}
	policyValue := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY"])
	if policyValue == "" {
		policyValue = string(serviceorigin.PolicyLoopback)
	}
	policy, err := serviceorigin.ParsePolicy(policyValue)
	if err != nil {
		return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY: %w", err)
	}
	if err := serviceorigin.ValidateMatrix(mode, policy); err != nil {
		return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_NETWORK_MODE/ORIGIN_POLICY: %w", err)
	}
	bind := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_HTTP_BIND"])
	if bind == "" {
		bind = defaultHTTPBind
	}
	bind, err = netbind.Validate(bind, mode)
	if err != nil {
		return Config{}, err
	}
	build := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_SERVICE_BUILD_SHA"])
	if !hashPattern.MatchString(build) {
		return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_SERVICE_BUILD_SHA must be 64 lowercase hexadecimal characters")
	}
	tokenHash := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_BEARER_TOKEN_SHA256"])
	if !hashPattern.MatchString(tokenHash) {
		return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_BEARER_TOKEN_SHA256 must be 64 lowercase hexadecimal characters")
	}
	workspaceID := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_WORKSPACE_ID"])
	instanceID := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_INSTANCE_ID"])
	if !safeID.MatchString(workspaceID) || !safeID.MatchString(instanceID) {
		return Config{}, fmt.Errorf("runner workspace and supervisor instance identities are required")
	}
	bundleRoot, err := absolutePath(values["WORKFLOW_RUNNER_CONTROL_BUNDLE_ROOT"], "WORKFLOW_RUNNER_CONTROL_BUNDLE_ROOT")
	if err != nil {
		return Config{}, err
	}
	bundleManifestHash := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_BUNDLE_MANIFEST_SHA256"])
	if !hashPattern.MatchString(bundleManifestHash) {
		return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_BUNDLE_MANIFEST_SHA256 must be 64 lowercase hexadecimal characters")
	}
	workspaceRoot, err := absolutePath(values["WORKFLOW_RUNNER_CONTROL_WORKSPACE_ROOT"], "WORKFLOW_RUNNER_CONTROL_WORKSPACE_ROOT")
	if err != nil {
		return Config{}, err
	}
	descriptorRoot, err := absolutePath(values["WORKFLOW_RUNNER_CONTROL_DESCRIPTOR_ROOT"], "WORKFLOW_RUNNER_CONTROL_DESCRIPTOR_ROOT")
	if err != nil {
		return Config{}, err
	}
	v2RuntimeDelivery := values["WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_ENABLED"]
	if v2RuntimeDelivery != EnabledValue {
		return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_ENABLED must be exactly 1")
	}
	runtimeOrigin, runtimeToken, runtimeJournal, budgetOrigin, budgetToken, budgetCaller, err := v2RuntimeDeliveryConfig(values, workspaceRoot, tokenHash, true, policy)
	if err != nil {
		return Config{}, err
	}
	v2RunAuthority := values["WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_ENABLED"]
	if v2RunAuthority != EnabledValue {
		return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_ENABLED must be exactly 1")
	}
	runAuthorityOrigin, runAuthorityToken, runAuthorityTokenHash, runAuthorityCaller, runAuthorityBuild, err := v2RunAuthorityConfig(values, true, policy)
	if err != nil {
		return Config{}, err
	}
	originGuard, err := serviceorigin.NewGuard(mode, policy, serviceorigin.Pins{
		RuntimeDelivery: runtimeOrigin, BudgetAuthority: budgetOrigin, RunAuthority: runAuthorityOrigin,
	})
	if err != nil {
		return Config{}, err
	}
	maxProcesses := 4
	if raw := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_MAX_PROCESSES"]); raw != "" {
		maxProcesses, err = strconv.Atoi(raw)
		if err != nil || maxProcesses < 1 || maxProcesses > 64 {
			return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_MAX_PROCESSES must be between 1 and 64")
		}
	}
	leaseOfferTimeout := defaultLeaseOfferTimeout
	leaseDuration := DefaultLeaseDuration
	if raw := strings.TrimSpace(values["WORKFLOW_RUNNER_CONTROL_LEASE_DURATION_MS"]); raw != "" {
		milliseconds, parseErr := strconv.ParseInt(raw, 10, 64)
		minimum := MinConfigurableLeaseDuration.Milliseconds()
		maximum := runnerstore.MaxLeaseDuration.Milliseconds()
		if parseErr != nil || milliseconds < minimum || milliseconds > maximum {
			return Config{}, fmt.Errorf("WORKFLOW_RUNNER_CONTROL_LEASE_DURATION_MS must be between %d and %d", minimum, maximum)
		}
		leaseDuration = time.Duration(milliseconds) * time.Millisecond
	}
	return Config{
		DatabaseURL: databaseURL, HTTPBind: bind, NetworkMode: mode,
		OriginPolicy: policy, OriginGuard: originGuard,
		ServiceBuildSHA: build, BearerTokenSHA256: tokenHash,
		WorkspaceID: workspaceID, SupervisorInstanceID: instanceID,
		BundleRoot: bundleRoot, BundleManifestSHA256: bundleManifestHash,
		WorkspaceRoot: workspaceRoot, DescriptorRoot: descriptorRoot,
		V2RuntimeDeliveryEnabled:     true,
		V2RuntimeDeliveryOrigin:      runtimeOrigin,
		V2RuntimeDeliveryBearerToken: runtimeToken,
		V2RuntimeDeliveryJournalRoot: runtimeJournal,
		V2BudgetOrigin:               budgetOrigin, V2BudgetBearerToken: budgetToken,
		V2BudgetCallerID:      budgetCaller,
		V2RunAuthorityEnabled: true,
		V2RunAuthorityOrigin:  runAuthorityOrigin, V2RunAuthorityBearerToken: runAuthorityToken,
		V2RunAuthorityBearerSHA256: runAuthorityTokenHash, V2RunAuthorityCallerID: runAuthorityCaller,
		V2RunAuthorityBuildSHA: runAuthorityBuild,
		ShutdownDeadline:       30 * time.Second, MaxProcesses: maxProcesses,
		LeaseOfferTimeout: leaseOfferTimeout, LeaseDuration: leaseDuration,
		HeartbeatInterval: 5 * time.Second,
		CancelGrace:       10 * time.Second, TerminalExitGrace: 5 * time.Second,
		PollInterval: 250 * time.Millisecond, RecoveryInterval: 5 * time.Second,
	}, nil
}

func parse(environment []string) (map[string]string, error) {
	allowed := map[string]struct{}{
		"DATABASE_URL":                                             {},
		"WORKFLOW_RUNNER_CONTROL_ENABLED":                          {},
		"WORKFLOW_RUNNER_CONTROL_HTTP_BIND":                        {},
		"WORKFLOW_RUNNER_CONTROL_NETWORK_MODE":                     {},
		"WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY":                    {},
		"WORKFLOW_RUNNER_CONTROL_SERVICE_BUILD_SHA":                {},
		"WORKFLOW_RUNNER_CONTROL_BEARER_TOKEN_SHA256":              {},
		"WORKFLOW_RUNNER_CONTROL_WORKSPACE_ID":                     {},
		"WORKFLOW_RUNNER_CONTROL_INSTANCE_ID":                      {},
		"WORKFLOW_RUNNER_CONTROL_BUNDLE_ROOT":                      {},
		"WORKFLOW_RUNNER_CONTROL_BUNDLE_MANIFEST_SHA256":           {},
		"WORKFLOW_RUNNER_CONTROL_WORKSPACE_ROOT":                   {},
		"WORKFLOW_RUNNER_CONTROL_DESCRIPTOR_ROOT":                  {},
		"WORKFLOW_RUNNER_CONTROL_MAX_PROCESSES":                    {},
		"WORKFLOW_RUNNER_CONTROL_LEASE_DURATION_MS":                {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_ENABLED":      {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_ORIGIN":       {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_BEARER_TOKEN": {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_JOURNAL_ROOT": {},
		"WORKFLOW_RUNNER_CONTROL_V2_BUDGET_ORIGIN":                 {},
		"WORKFLOW_RUNNER_CONTROL_V2_BUDGET_BEARER_TOKEN":           {},
		"WORKFLOW_RUNNER_CONTROL_V2_BUDGET_CALLER_ID":              {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_ENABLED":         {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_ORIGIN":          {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_BEARER_TOKEN":    {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_BEARER_SHA256":   {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_CALLER_ID":       {},
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_BUILD_SHA":       {},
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
		if strings.HasPrefix(name, "WORKFLOW_RUNNER_CONTROL_") {
			if _, ok := allowed[name]; !ok {
				return nil, fmt.Errorf("unknown Workflow Runner Control environment variable %s", name)
			}
		}
	}
	return values, nil
}

func v2RunAuthorityConfig(values map[string]string, enabled bool, policy serviceorigin.Policy) (string, string, string, string, string, error) {
	names := []string{
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_ORIGIN",
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_BEARER_TOKEN",
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_BEARER_SHA256",
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_CALLER_ID",
		"WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_BUILD_SHA",
	}
	if !enabled {
		for _, name := range names {
			if values[name] != "" {
				return "", "", "", "", "", fmt.Errorf("disabled v2 run-authority configuration must be empty")
			}
		}
		return "", "", "", "", "", nil
	}
	origin, err := canonicalOrigin(values[names[0]], names[0], policy)
	if err != nil {
		return "", "", "", "", "", err
	}
	token := values[names[1]]
	if err := validateRawToken(token, names[1]); err != nil {
		return "", "", "", "", "", err
	}
	tokenDigest := sha256.Sum256([]byte(token))
	tokenHash := strings.TrimSpace(values[names[2]])
	if !hashPattern.MatchString(tokenHash) || hex.EncodeToString(tokenDigest[:]) != tokenHash {
		return "", "", "", "", "", fmt.Errorf("%s does not bind the exact bearer token", names[2])
	}
	caller := strings.TrimSpace(values[names[3]])
	build := strings.TrimSpace(values[names[4]])
	if !safeID.MatchString(caller) || !hashPattern.MatchString(build) {
		return "", "", "", "", "", fmt.Errorf("v2 run-authority caller or build binding is invalid")
	}
	return origin, token, tokenHash, caller, build, nil
}

func v2RuntimeDeliveryConfig(values map[string]string, workspaceRoot, expectedTokenHash string, enabled bool, policy serviceorigin.Policy) (string, string, string, string, string, string, error) {
	names := []string{
		"WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_ORIGIN",
		"WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_BEARER_TOKEN",
		"WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_JOURNAL_ROOT",
		"WORKFLOW_RUNNER_CONTROL_V2_BUDGET_ORIGIN",
		"WORKFLOW_RUNNER_CONTROL_V2_BUDGET_BEARER_TOKEN",
		"WORKFLOW_RUNNER_CONTROL_V2_BUDGET_CALLER_ID",
	}
	if !enabled {
		for _, name := range names {
			if values[name] != "" {
				return "", "", "", "", "", "", fmt.Errorf("disabled v2 runtime-delivery configuration must be empty")
			}
		}
		return "", "", "", "", "", "", nil
	}
	origin, err := canonicalOrigin(values[names[0]], names[0], policy)
	if err != nil {
		return "", "", "", "", "", "", err
	}
	token := values[names[1]]
	if err := validateRawToken(token, names[1]); err != nil {
		return "", "", "", "", "", "", err
	}
	tokenDigest := sha256.Sum256([]byte(token))
	if hex.EncodeToString(tokenDigest[:]) != expectedTokenHash {
		return "", "", "", "", "", "", fmt.Errorf("%s does not match WORKFLOW_RUNNER_CONTROL_BEARER_TOKEN_SHA256", names[1])
	}
	journal, err := absolutePath(values[names[2]], names[2])
	if err != nil {
		return "", "", "", "", "", "", err
	}
	localRoot := filepath.Join(workspaceRoot, ".openslack.local")
	relative, relErr := filepath.Rel(localRoot, journal)
	if relErr != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) || filepath.IsAbs(relative) {
		return "", "", "", "", "", "", fmt.Errorf("%s must be beneath the workspace-local state root", names[2])
	}
	budgetOrigin, err := canonicalOrigin(values[names[3]], names[3], policy)
	if err != nil {
		return "", "", "", "", "", "", err
	}
	budgetToken := values[names[4]]
	if err := validateRawToken(budgetToken, names[4]); err != nil {
		return "", "", "", "", "", "", err
	}
	budgetCaller := strings.TrimSpace(values[names[5]])
	if !safeID.MatchString(budgetCaller) {
		return "", "", "", "", "", "", fmt.Errorf("%s is invalid", names[5])
	}
	return origin, token, journal, budgetOrigin, budgetToken, budgetCaller, nil
}

func canonicalOrigin(value, name string, policy serviceorigin.Policy) (string, error) {
	canonical, err := serviceorigin.Canonical(value, policy)
	if err != nil {
		return "", fmt.Errorf("%s: %w", name, err)
	}
	return canonical, nil
}

func validateRawToken(value, name string) error {
	if !authoritybinding.ValidBearerToken(value) {
		return fmt.Errorf("%s is invalid", name)
	}
	return nil
}

func postgresURL(value string) (string, error) {
	value = strings.TrimSpace(value)
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") || parsed.Host == "" || parsed.User == nil || parsed.Fragment != "" {
		return "", fmt.Errorf("DATABASE_URL must be a valid postgres URL with host and user")
	}
	return value, nil
}

func absolutePath(value, name string) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" || strings.ContainsRune(value, '\x00') || !filepath.IsAbs(value) || filepath.Clean(value) != value {
		return "", fmt.Errorf("%s must be a normalized absolute path", name)
	}
	return value, nil
}
