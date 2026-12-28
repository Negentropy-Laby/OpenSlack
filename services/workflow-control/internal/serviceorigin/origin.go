// Package serviceorigin owns the bounded transport origins accepted by the Go
// workflow-control process and the TypeScript workers it seals.
//
// A cluster origin is never accepted merely because it is a cluster DNS name.
// Every role is resolved against a pin supplied by trusted startup
// configuration. Candidates from jobs, registries, or records may only equal
// that role's pin.
package serviceorigin

import (
	"fmt"
	"strings"

	"github.com/Negentropy-Laby/OpenSlack/services/workflow-control/internal/localshadowconfig"
)

type Policy string

const (
	PolicyLoopback         Policy = "loopback"
	PolicyClusterServiceV1 Policy = "cluster-service-v1"
	NetworkLoopback               = "loopback"
	NetworkInternal               = "internal"
)

type Role string

const (
	RoleRuntimeDelivery Role = "runtime-delivery"
	RoleBudgetAuthority Role = "budget-authority"
	RoleRunAuthority    Role = "run-authority"
)

type Pins struct {
	RuntimeDelivery string
	BudgetAuthority string
	RunAuthority    string
}

type Guard struct {
	policy Policy
	pins   map[Role]string
}

func ParsePolicy(value string) (Policy, error) {
	switch Policy(value) {
	case PolicyLoopback, PolicyClusterServiceV1:
		return Policy(value), nil
	default:
		return "", fmt.Errorf("origin policy must be loopback or cluster-service-v1")
	}
}

// ValidateMatrix is the single network-mode/origin-policy matrix. Internal
// listeners cannot fall back to loopback origins, and cluster origins are not
// accepted by default loopback listeners.
func ValidateMatrix(mode string, policy Policy) error {
	switch {
	case mode == NetworkLoopback && policy == PolicyLoopback:
		return nil
	case mode == NetworkInternal && policy == PolicyClusterServiceV1:
		return nil
	case mode == NetworkInternal:
		return fmt.Errorf("internal network mode requires cluster-service-v1 origin policy")
	case mode == NetworkLoopback:
		return fmt.Errorf("loopback network mode requires loopback origin policy")
	default:
		return fmt.Errorf("network mode must be loopback or internal")
	}
}

// Canonical validates one origin according to the selected policy. It does not
// authorize the origin for a role; Guard.Resolve performs that pin check.
func Canonical(value string, policy Policy) (string, error) {
	switch policy {
	case PolicyLoopback:
		canonical, err := localshadowconfig.ExactLoopbackOrigin(value)
		if err != nil {
			return "", fmt.Errorf("origin must be an exact loopback HTTP origin")
		}
		return canonical, nil
	case PolicyClusterServiceV1:
		canonical, err := localshadowconfig.ExactClusterServiceOrigin(value)
		if err != nil {
			return "", fmt.Errorf("origin must be an exact pinned cluster-service-v1 HTTP origin: %w", err)
		}
		return canonical, nil
	default:
		return "", fmt.Errorf("unsupported origin policy")
	}
}

// NewGuard validates the complete mode/policy pair and all role pins. A
// zero_role pin is rejected: callers cannot silently omit an expected service.
func NewGuard(mode string, policy Policy, pins Pins) (Guard, error) {
	if err := ValidateMatrix(mode, policy); err != nil {
		return Guard{}, err
	}
	raw := map[Role]string{
		RoleRuntimeDelivery: pins.RuntimeDelivery,
		RoleBudgetAuthority: pins.BudgetAuthority,
		RoleRunAuthority:    pins.RunAuthority,
	}
	canonical := make(map[Role]string, len(raw))
	for role, value := range raw {
		if strings.TrimSpace(value) == "" {
			return Guard{}, fmt.Errorf("pinned %s origin is required", role)
		}
		verified, err := Canonical(value, policy)
		if err != nil {
			return Guard{}, fmt.Errorf("pinned %s origin: %w", role, err)
		}
		canonical[role] = verified
	}
	return Guard{policy: policy, pins: canonical}, nil
}

func (guard Guard) Policy() Policy { return guard.policy }

// Resolve authorizes a candidate only when its canonical spelling equals the
// trusted pin for this exact role.
func (guard Guard) Resolve(role Role, value string) (string, error) {
	pin, ok := guard.pins[role]
	if !ok || pin == "" {
		return "", fmt.Errorf("origin role %s has no trusted pin", role)
	}
	candidate, err := Canonical(value, guard.policy)
	if err != nil || candidate != pin {
		return "", fmt.Errorf("origin is not authorized for role %s", role)
	}
	return candidate, nil
}
