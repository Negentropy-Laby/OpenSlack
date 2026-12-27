package serviceorigin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

const (
	testRuntimeOrigin = "http://workflow-runner.openslack-qualification.svc.cluster.local:8081"
	testBudgetOrigin  = "http://workflow-control-budget.openslack-qualification.svc.cluster.local:8085"
	testRunOrigin     = "http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082"
)

func TestGuardBindsEveryRoleToItsPinnedCanonicalOrigin(t *testing.T) {
	guard, err := NewGuard(NetworkInternal, PolicyClusterServiceV1, Pins{
		RuntimeDelivery: testRuntimeOrigin, BudgetAuthority: testBudgetOrigin, RunAuthority: testRunOrigin,
	})
	if err != nil {
		t.Fatal(err)
	}
	for role, valid := range map[Role]string{
		RoleRuntimeDelivery: testRuntimeOrigin, RoleBudgetAuthority: testBudgetOrigin, RoleRunAuthority: testRunOrigin,
	} {
		if got, err := guard.Resolve(role, valid); err != nil || got != valid {
			t.Fatalf("pinned %s rejected: %q %v", role, got, err)
		}
		if _, err := guard.Resolve(role, testRunOrigin); err == nil && valid != testRunOrigin {
			t.Fatalf("role %s accepted another role's origin", role)
		}
	}
	for _, candidate := range []string{
		"http://kubernetes.default.svc.cluster.local:443",
		"http://workflow-control-authority.default.svc.cluster.local:8082",
		"http://workflow-control-authority.openslack-qualification.svc.cluster.local:8083",
		"http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082/",
		"http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082/v2",
		"http://user@workflow-control-authority.openslack-qualification.svc.cluster.local:8082",
		"http://workflow-control-authority.openslack-qualification.svc.cluster.local.:8082",
		"http://WORKFLOW-CONTROL-AUTHORITY.openslack-qualification.svc.cluster.local:8082",
		"https://workflow-control-authority.openslack-qualification.svc.cluster.local:8082",
		"http://workflow-control-authority.openslack-qualification.svc.cluster.local:08082",
		"http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082?next=x",
		"http://10.0.0.4:8082",
		" http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082",
	} {
		if _, err := guard.Resolve(RoleRunAuthority, candidate); err == nil {
			t.Fatalf("role pin accepted %q", candidate)
		}
	}
	if _, err := guard.Resolve(Role("unknown"), testRunOrigin); err == nil {
		t.Fatal("unknown role accepted")
	}
}

func TestNetworkPolicyMatrixAndCompletePins(t *testing.T) {
	loopback := Pins{
		RuntimeDelivery: "http://127.0.0.1:8081", BudgetAuthority: "http://127.0.0.1:8085", RunAuthority: "http://127.0.0.1:8082",
	}
	cluster := Pins{RuntimeDelivery: testRuntimeOrigin, BudgetAuthority: testBudgetOrigin, RunAuthority: testRunOrigin}
	for _, valid := range []struct {
		mode   string
		policy Policy
		pins   Pins
	}{
		{NetworkLoopback, PolicyLoopback, loopback},
		{NetworkInternal, PolicyClusterServiceV1, cluster},
	} {
		if _, err := NewGuard(valid.mode, valid.policy, valid.pins); err != nil {
			t.Fatalf("valid pair rejected: %v", err)
		}
	}
	for _, invalid := range []struct {
		mode   string
		policy Policy
		pins   Pins
	}{
		{NetworkLoopback, PolicyClusterServiceV1, loopback},
		{NetworkInternal, PolicyLoopback, cluster},
		{NetworkInternal, PolicyClusterServiceV1, Pins{RuntimeDelivery: testRuntimeOrigin, BudgetAuthority: testBudgetOrigin}},
		{NetworkInternal, PolicyClusterServiceV1, Pins{RuntimeDelivery: testRuntimeOrigin, BudgetAuthority: testBudgetOrigin, RunAuthority: "http://localhost:8082"}},
		{"public", PolicyClusterServiceV1, cluster},
	} {
		if _, err := NewGuard(invalid.mode, invalid.policy, invalid.pins); err == nil {
			t.Fatalf("invalid matrix or pins accepted: %+v", invalid)
		}
	}
	for _, raw := range []string{"", "cluster", "Cluster-Service-V1", "loopback "} {
		if _, err := ParsePolicy(raw); err == nil {
			t.Fatalf("invalid policy accepted: %q", raw)
		}
	}
}

func TestKubernetesAPIServiceIsNeverAClusterTransportOrigin(t *testing.T) {
	if _, err := Canonical("http://kubernetes.default.svc.cluster.local:443", PolicyClusterServiceV1); err == nil {
		t.Fatal("Kubernetes API Service accepted")
	}
}

// TestSharedOriginVectors keeps the Go and TypeScript canonical parsers on the
// same public contract without sharing implementation code.
func TestSharedOriginVectors(t *testing.T) {
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate serviceorigin test source")
	}
	vectorsPath := filepath.Join(filepath.Dir(source), "..", "..", "..", "..", "tests", "contracts", "fixtures", "workflow-runner-origin-policy.v1.json")
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatalf("read shared vectors: %v", err)
	}
	var vectors struct {
		Schema   string `json:"schema"`
		Loopback struct {
			Valid   []string `json:"valid"`
			Invalid []string `json:"invalid"`
		} `json:"loopback"`
		Cluster struct {
			Valid   []string `json:"valid"`
			Invalid []string `json:"invalid"`
		} `json:"clusterServiceV1"`
	}
	if err := json.Unmarshal(raw, &vectors); err != nil || vectors.Schema != "openslack.workflow_runner_origin_policy_vectors.v1" {
		t.Fatalf("decode shared vectors: %v", err)
	}
	for _, test := range []struct {
		policy  Policy
		valid   []string
		invalid []string
	}{
		{PolicyLoopback, vectors.Loopback.Valid, vectors.Loopback.Invalid},
		{PolicyClusterServiceV1, vectors.Cluster.Valid, vectors.Cluster.Invalid},
	} {
		for _, value := range test.valid {
			if _, err := Canonical(value, test.policy); err != nil {
				t.Errorf("%s rejected shared valid origin %q: %v", test.policy, value, err)
			}
		}
		for _, value := range test.invalid {
			if _, err := Canonical(value, test.policy); err == nil {
				t.Errorf("%s accepted shared invalid origin %q", test.policy, value)
			}
		}
	}
}
