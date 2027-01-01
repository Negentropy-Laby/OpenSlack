package contracts_test

import (
	"context"
	"fmt"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
)

func loadHostModuleControlOpenAPI(t *testing.T) *openapi3.T {
	t.Helper()
	_, filename, _, _ := runtime.Caller(0)
	path := filepath.Join(filepath.Dir(filename), "..", "..", "docs", "api", "host-module-control-openapi.yaml")
	document, err := openapi3.NewLoader().LoadFromFile(path)
	if err != nil {
		t.Fatalf("load host-module-control OpenAPI: %v", err)
	}
	if err := document.Validate(context.Background(), openapi3.DisableSchemaPatternValidation()); err != nil {
		t.Fatalf("validate host-module-control OpenAPI: %v", err)
	}
	return document
}

func TestHostModuleControlOpenAPIContract(t *testing.T) {
	document := loadHostModuleControlOpenAPI(t)
	var routes []string
	for route := range document.Paths.Map() {
		routes = append(routes, route)
	}
	sort.Strings(routes)
	expectedRoutes := []string{
		"/health/live",
		"/health/ready",
		"/health/version",
		"/v1/catalog",
		"/v1/desired-state",
		"/v1/transitions",
		"/v1/transitions/pending",
		"/v1/transitions/{transitionId}",
		"/v1/transitions/{transitionId}/approval",
		"/v1/transitions/{transitionId}/claim",
		"/v1/transitions/{transitionId}/result",
	}
	if fmt.Sprint(routes) != fmt.Sprint(expectedRoutes) {
		t.Fatalf("host-module-control route inventory drifted: %v", routes)
	}
	if servers := document.Servers; len(servers) != 1 || servers[0].URL != "http://127.0.0.1:8086" {
		t.Fatalf("host-module-control server drifted: %+v", servers)
	}
	if document.Components.SecuritySchemes["bearerAuth"] == nil ||
		document.Components.SecuritySchemes["bearerAuth"].Value == nil ||
		document.Components.SecuritySchemes["bearerAuth"].Value.Type != "http" ||
		document.Components.SecuritySchemes["bearerAuth"].Value.Scheme != "bearer" {
		t.Fatal("host-module-control bearer security is missing")
	}

	for _, route := range []string{"/health/live", "/health/ready", "/health/version"} {
		operation := document.Paths.Value(route).Get
		if operation == nil || operation.Security == nil || len(*operation.Security) != 0 {
			t.Fatalf("health route %s must explicitly carry no credential dependency", route)
		}
		for _, parameter := range operation.Parameters {
			if parameter.Value != nil && parameter.Value.In == "header" {
				t.Fatalf("health route %s unexpectedly declares header %s", route, parameter.Value.Name)
			}
		}
	}
	protected := []*openapi3.Operation{
		document.Paths.Value("/v1/catalog").Get,
		document.Paths.Value("/v1/catalog").Post,
		document.Paths.Value("/v1/desired-state").Get,
		document.Paths.Value("/v1/transitions").Post,
		document.Paths.Value("/v1/transitions/pending").Get,
		document.Paths.Value("/v1/transitions/{transitionId}").Get,
		document.Paths.Value("/v1/transitions/{transitionId}/approval").Post,
		document.Paths.Value("/v1/transitions/{transitionId}/claim").Post,
		document.Paths.Value("/v1/transitions/{transitionId}/result").Post,
	}
	for _, operation := range protected {
		if operation == nil || operation.Security == nil || len(*operation.Security) != 1 {
			t.Fatal("protected host-module-control operation is missing exact bearer security")
		}
		if _, ok := (*operation.Security)[0]["bearerAuth"]; !ok {
			t.Fatal("protected host-module-control operation does not require bearerAuth")
		}
		for _, name := range []string{
			"X-OpenSlack-Service-Build",
			"X-OpenSlack-Workspace",
			"X-OpenSlack-Caller",
		} {
			if !hasRequiredHeader(operation, name) {
				t.Fatalf("protected host-module-control operation is missing required header %s", name)
			}
		}
		if operation.Responses.Value("500") == nil {
			t.Fatal("protected host-module-control operation is missing internal error response 500")
		}
	}

	for route, pathItem := range document.Paths.Map() {
		if !strings.Contains(route, "{") {
			continue
		}
		start := strings.Index(route, "{")
		end := strings.Index(route[start:], "}")
		placeholder := route[start+1 : start+end]
		for method, operation := range pathItem.Operations() {
			if !hasRequiredPathParameter(operation, placeholder) {
				t.Fatalf("%s %s is missing required path parameter %s", method, route, placeholder)
			}
		}
	}

	approval := document.Components.Schemas["ApprovalRequest"].Value
	if fmt.Sprint(approval.Required) != "[approved approvalRef]" {
		t.Fatalf("ApprovalRequest required fields drifted: %v", approval.Required)
	}
	if approval.VisitJSON(map[string]any{"approvalRef": "approval-1"}) == nil {
		t.Fatal("ApprovalRequest accepted missing approved")
	}
	if approval.VisitJSON(map[string]any{"approved": nil, "approvalRef": "approval-1"}) == nil {
		t.Fatal("ApprovalRequest accepted null approved")
	}
	if err := approval.VisitJSON(map[string]any{"approved": false, "approvalRef": "approval-1"}); err != nil {
		t.Fatalf("valid ApprovalRequest failed schema: %v", err)
	}
	result := document.Components.Schemas["ResultRequest"].Value
	if fmt.Sprint(result.Required) != "[hostId fencingToken outcome generation]" {
		t.Fatalf("ResultRequest required fields drifted: %v", result.Required)
	}
	validResult := map[string]any{
		"hostId": "host-a", "fencingToken": float64(1), "outcome": "applied", "generation": float64(0),
	}
	if err := result.VisitJSON(validResult); err != nil {
		t.Fatalf("valid ResultRequest failed schema: %v", err)
	}
	for name, invalid := range map[string]map[string]any{
		"missing generation": {
			"hostId": "host-a", "fencingToken": float64(1), "outcome": "applied",
		},
		"null generation": {
			"hostId": "host-a", "fencingToken": float64(1), "outcome": "applied", "generation": nil,
		},
		"negative generation": {
			"hostId": "host-a", "fencingToken": float64(1), "outcome": "applied", "generation": float64(-1),
		},
		"generation above int32": {
			"hostId": "host-a", "fencingToken": float64(1), "outcome": "applied", "generation": float64(2147483648),
		},
	} {
		if err := result.VisitJSON(invalid); err == nil {
			t.Fatalf("ResultRequest unexpectedly accepted %s", name)
		}
	}

	for name, reference := range document.Components.Schemas {
		if reference == nil || reference.Value == nil || reference.Value.Type == nil ||
			!reference.Value.Type.Is(openapi3.TypeObject) {
			continue
		}
		if reference.Value.AdditionalProperties.Has == nil || *reference.Value.AdditionalProperties.Has {
			t.Fatalf("host-module-control schema %s is not closed", name)
		}
	}
	desired := document.Components.Schemas["DesiredRecord"].Value
	if !containsString(desired.Required, "generation") {
		t.Fatalf("DesiredRecord does not require generation: %v", desired.Required)
	}
	transitionID := document.Components.Parameters["TransitionIdPath"].Value.Schema.Value
	if err := transitionID.VisitJSON("pending"); err == nil {
		t.Fatal("TransitionIdPath accepted the reserved pending identifier")
	}
	if err := transitionID.VisitJSON("transition-1"); err != nil {
		t.Fatalf("TransitionIdPath rejected a valid identifier: %v", err)
	}
	catalog := document.Components.Schemas["CatalogEntry"].Value
	for name, invalid := range map[string]map[string]any{
		"invalid version": {
			"moduleId": "test.valid", "version": "latest", "description": "Invalid version",
			"digest": "sha256:" + strings.Repeat("a", 64), "replaceable": true,
			"requiresApproval": false, "requiredCapabilities": []any{}, "effects": []any{}, "risk": "low",
		},
	} {
		if err := catalog.VisitJSON(invalid); err == nil {
			t.Fatalf("CatalogEntry unexpectedly accepted %s", name)
		}
	}
	transitionRequest := document.Components.Schemas["TransitionRequest"].Value
	for name, invalid := range map[string]map[string]any{
		"invalid moduleId": {
			"transitionId": "transition-1", "moduleId": "Bad.Module", "version": "1.0.0", "action": "activate",
		},
		"invalid version": {
			"transitionId": "transition-1", "moduleId": "test.valid", "version": "latest", "action": "activate",
		},
		"reserved transitionId": {
			"transitionId": "pending", "moduleId": "test.valid", "version": "1.0.0", "action": "activate",
		},
	} {
		if err := transitionRequest.VisitJSON(invalid); err == nil {
			t.Fatalf("TransitionRequest unexpectedly accepted %s", name)
		}
	}
	for _, name := range []string{"WorkspaceHeader", "CallerHeader"} {
		schema := document.Components.Parameters[name].Value.Schema.Value
		if err := schema.VisitJSON("typescript:host-module-test"); err != nil {
			t.Fatalf("%s rejected a valid ASCII identity: %v", name, err)
		}
		for _, invalid := range []string{strings.Repeat("宿", 160), "has space", ".leading"} {
			if err := schema.VisitJSON(invalid); err == nil {
				t.Fatalf("%s unexpectedly accepted %q", name, invalid)
			}
		}
	}
	validCatalog := map[string]any{
		"moduleId": "test.valid", "version": "1.0.0", "description": "line one\nline two\tindented",
		"digest": "sha256:" + strings.Repeat("a", 64), "replaceable": true,
		"requiresApproval":     false,
		"requiredCapabilities": []any{"capability.name"}, "effects": []any{"host_module.transition"}, "risk": "low",
	}
	if err := catalog.VisitJSON(validCatalog); err != nil {
		t.Fatalf("CatalogEntry rejected documented multiline description: %v", err)
	}
	validCatalog["description"] = "bad\u0000description"
	if err := catalog.VisitJSON(validCatalog); err == nil {
		t.Fatal("CatalogEntry accepted NUL description")
	}
	validTransfer := map[string]any{
		"transitionId": "transition-1", "moduleId": "test.valid", "version": "1.0.0",
		"action": "activate", "reason": "line one\nline two\tindented", "hostId": "",
	}
	if err := transitionRequest.VisitJSON(validTransfer); err != nil {
		t.Fatalf("TransitionRequest rejected documented multiline reason: %v", err)
	}
	for name, invalid := range map[string]map[string]any{
		"single-line workflowRunId newline": {
			"transitionId": "transition-1", "moduleId": "test.valid", "version": "1.0.0",
			"action": "activate", "workflowRunId": "bad\nid",
		},
		"reason vertical tab": {
			"transitionId": "transition-1", "moduleId": "test.valid", "version": "1.0.0",
			"action": "activate", "reason": "bad\u000breason",
		},
	} {
		if err := transitionRequest.VisitJSON(invalid); err == nil {
			t.Fatalf("TransitionRequest unexpectedly accepted %s", name)
		}
	}
	claim := document.Components.Schemas["ClaimRequest"].Value
	for name, value := range map[string]any{
		"whitespace-only host": map[string]any{"hostId": "   "},
		"newline host":         map[string]any{"hostId": "host\nname"},
	} {
		if err := claim.VisitJSON(value); err == nil {
			t.Fatalf("ClaimRequest unexpectedly accepted %s", name)
		}
	}
	if err := claim.VisitJSON(map[string]any{"hostId": " host-name "}); err != nil {
		t.Fatalf("ClaimRequest rejected a padded non-blank host: %v", err)
	}
	if document.Paths.Value("/v1/transitions/{transitionId}").Get.Responses.Value("400") == nil {
		t.Fatal("GET transition is missing invalid identifier 400 response")
	}
}

func hasRequiredHeader(operation *openapi3.Operation, name string) bool {
	for _, parameter := range operation.Parameters {
		if parameter.Value != nil && parameter.Value.In == "header" && parameter.Value.Name == name && parameter.Value.Required {
			return true
		}
	}
	return false
}

func hasRequiredPathParameter(operation *openapi3.Operation, name string) bool {
	for _, parameter := range operation.Parameters {
		if parameter.Value != nil && parameter.Value.In == "path" && parameter.Value.Name == name && parameter.Value.Required {
			return true
		}
	}
	return false
}

func containsString(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}
