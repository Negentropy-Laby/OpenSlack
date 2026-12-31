package contracts_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"testing"
)

type manifestReference struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

type sourceManifest struct {
	Schema  string `json:"schema"`
	Status  string `json:"status"`
	Service struct {
		GoModule       string `json:"goModule"`
		TargetPath     string `json:"targetPath"`
		MigrationPhase string `json:"migrationPhase"`
		Authority      string `json:"authority"`
	} `json:"service"`
	ContainerInputs map[string]string            `json:"containerInputs"`
	SourceInputs    map[string]manifestReference `json:"sourceInputs"`
	ContractInputs  map[string]manifestReference `json:"contractInputs"`
	LegalInputs     struct {
		License           manifestReference `json:"license"`
		Notice            manifestReference `json:"notice"`
		ThirdPartyNotices struct {
			manifestReference
			ProductionModuleCount int `json:"productionModuleCount"`
		} `json:"thirdPartyNotices"`
		RepositorySBOMInput struct {
			manifestReference
			Scope       string `json:"scope"`
			Attestation string `json:"attestation"`
		} `json:"repositorySbomInput"`
	} `json:"legalInputs"`
	Scope struct {
		Authorizes []string `json:"authorizes"`
		NonClaims  []string `json:"nonClaims"`
	} `json:"scope"`
}

func TestSourceManifestBindsOnlyUnreleasedGS9IInputs(t *testing.T) {
	repositoryRoot, serviceRoot := roots(t)
	path := filepath.Join(serviceRoot, "integration", "source-manifest.v2.json")
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	var manifest sourceManifest
	if err := decoder.Decode(&manifest); err != nil {
		t.Fatalf("decode source manifest: %v", err)
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		t.Fatal("source manifest contains trailing JSON")
	}
	if manifest.Schema != "openslack.workflow_control_source.v2" ||
		manifest.Status != "REPOSITORY_SOURCE_INPUT_UNRELEASED" ||
		manifest.Service.GoModule != "github.com/Negentropy-Laby/OpenSlack/services/workflow-control" ||
		manifest.Service.TargetPath != "services/workflow-control" ||
		manifest.Service.MigrationPhase != "GS9-I" ||
		manifest.Service.Authority != "GO_NEW_RECORD_AUTHORITY_WITH_TYPESCRIPT_READ_ONLY_EVIDENCE" ||
		strings.Join(manifest.Scope.Authorizes, "\n") != strings.Join([]string{
			"WORKFLOW_CONTROL_SHADOW_OBSERVATION",
			"WORKFLOW_RUNNER_ATTEMPT_LEASE_FENCING",
			"WORKFLOW_RUNNER_CANCELLATION_CONTROL",
			"WORKFLOW_RUNNER_JOB_LIFECYCLE_CONTROL",
			"WORKFLOW_RUNNER_PROCESS_SUPERVISION",
			"WORKFLOW_RUNNER_PROTOCOL_RECEIPT",
			"WORKFLOW_CONTROL_AUTHORITY_QUALIFICATION_RUN_SPINE",
			"WORKFLOW_CONTROL_AUTHORITY_QUALIFICATION_EXACT_RECEIPT",
			"WORKFLOW_CONTROL_AUTHORITY_QUALIFICATION_OUTBOX",
			"WORKFLOW_CONTROL_AUTHORITY_QUALIFICATION_RECONCILIATION",
			"WORKFLOW_CONTROL_CHECKPOINT_SHADOW_OBSERVATION",
			"WORKFLOW_CONTROL_CHECKPOINT_SHADOW_EXACT_RECEIPT",
			"WORKFLOW_CONTROL_CHECKPOINT_SHADOW_RECONCILIATION",
			"WORKFLOW_CONTROL_EFFECT_SHADOW_OBSERVATION",
			"WORKFLOW_CONTROL_EFFECT_SHADOW_EXACT_RECEIPT",
			"WORKFLOW_CONTROL_EFFECT_SHADOW_OUTBOX",
			"WORKFLOW_CONTROL_EFFECT_SHADOW_RECONCILIATION",
			"WORKFLOW_CONTROL_BUDGET_AUTHORITY_QUALIFICATION_DURABLE_ENVELOPE",
			"WORKFLOW_CONTROL_BUDGET_AUTHORITY_QUALIFICATION_ACCOUNT",
			"WORKFLOW_CONTROL_BUDGET_AUTHORITY_QUALIFICATION_RESERVATION",
			"WORKFLOW_CONTROL_BUDGET_AUTHORITY_QUALIFICATION_LEDGER",
			"WORKFLOW_CONTROL_BUDGET_AUTHORITY_QUALIFICATION_EXACT_RECEIPT",
			"WORKFLOW_CONTROL_BUDGET_AUTHORITY_QUALIFICATION_RECONCILIATION",
			"WORKFLOW_RUNNER_V2_FOUNDATION_ADMISSION",
			"WORKFLOW_RUNNER_V2_FOUNDATION_STORAGE",
			"WORKFLOW_RUNNER_V2_FOUNDATION_NEGOTIATION",
			"WORKFLOW_RUNNER_V2_FOUNDATION_RECEIPT_BEFORE_DECISION_TRANSPORT",
			"WORKFLOW_RUNNER_V2_LOCAL_PROVIDER_ATTEMPT_ORDERING_SEAM",
			"WORKFLOW_RUNNER_V2_AUTHORITY_BINDING_COORDINATOR",
			"WORKFLOW_RUNNER_V2_AUTHORITY_BINDING_RECOVERY",
			"WORKFLOW_RUNNER_V2_CHECKPOINT_ADAPTER",
			"WORKFLOW_RUNNER_V2_EFFECT_ADAPTER",
			"WORKFLOW_RUNNER_V2_BUDGET_ADAPTER",
			"WORKFLOW_RUNNER_V2_BUDGET_IDENTITY_BINDING",
			"WORKFLOW_RUNNER_V2_RESUME_ADAPTER",
			"WORKFLOW_RUNNER_V2_RUNTIME_DELIVERY_QUALIFICATION",
			"WORKFLOW_BUDGET_QUALIFICATION_RUNTIME_CLIENT",
			"WORKFLOW_RUN_IMMUTABLE_ROUTE_RECEIPT",
			"WORKFLOW_RUN_ROUTING_PROCESS_IMMUTABILITY",
			"WORKFLOW_RUN_ROUTING_BOUNDED_ALLOWLIST",
			"WORKFLOW_CONTROL_AUTHORITY_NEW_RECORD_CANARY",
			"WORKFLOW_CONTROL_AUTHORITY_BOUNDED_DRAIN_EPOCH",
			"WORKFLOW_RUNNER_V2_NEW_RECORD_CANARY_SUBMISSION",
			"WORKFLOW_RUNNER_V2_GO_RECOVERY_PROJECTION",
			"WORKFLOW_RUNNER_V2_EXACT_IDEMPOTENT_SUBMIT_RECOVERY",
			"WORKFLOW_RUNNER_V2_SINGLE_WRITER_NEGATIVE_GUARD",
			"WORKFLOW_CONTROL_AUTHORITY_CUTOVER",
			"WORKFLOW_CONTROL_STATE_MACHINE_AUTHORITY",
			"WORKFLOW_RUNSTORE_AUTHORITY",
			"WORKFLOW_RUN_ROUTING_GO_NEW_RECORD_CUTOVER",
			"WORKFLOW_RUN_TYPESCRIPT_MUTATION_COMPOSITION_RETIRED",
			"WORKFLOW_RUN_READ_ONLY_RECOVERY_INSPECTION",
			"WORKFLOW_RUNNER_V1_ADMISSION_RETIRED",
			"WORKFLOW_RUN_TYPESCRIPT_AUTHORITATIVE_WRITER_DELETED",
			"WORKFLOW_RUNNER_TYPESCRIPT_EXECUTION_FALLBACK_DELETED",
			"WORKFLOW_RUN_TYPESCRIPT_WRITER_REACTIVATION_SWITCH_DELETED",
			"WORKFLOW_RUNNER_TYPESCRIPT_PUBLIC_TEST_INJECTION_DELETED",
			"WORKFLOW_RUNNER_V1_IMPLEMENTATION_DELETED",
			"WORKFLOW_RUNNER_EXPLICIT_BINDING_RECONCILIATION",
			"WORKFLOW_CONTROL_DURABLE_RESUME_SOURCE_FENCE",
			"WORKFLOW_CONTROL_RECONCILED_ORPHAN_PAUSE",
			"HOST_MODULE_CONTROL_LOCAL_QUALIFICATION_AUTHORITY",
		}, "\n") {
		t.Fatalf("source manifest widened authority: %#v", manifest)
	}
	if len(manifest.ContainerInputs) != 6 || manifest.ContainerInputs["goVersion"] != "1.26.5" ||
		len(manifest.SourceInputs) != 241 || len(manifest.ContractInputs) != 18 {
		t.Fatal("source manifest input inventory drifted")
	}
	wantSourceInputs := map[string]manifestReference{
		"coreWorkflowIdentityEvidenceSource": {
			Path:   "packages/core/src/workflow-identity-evidence.ts",
			SHA256: "3b6bd19971fff532d884bde551fad9ec8f93c20d3521ecb69467ecfd9ea416e9",
		},
		"corePublicSurface": {
			Path:   "packages/core/src/index.ts",
			SHA256: "38589ffb20b761a5c47944f673c9c97a07b9e0d0e314341862037de1fd111626",
		},
		"workflowRunnerRunStateSource": {
			Path:   "packages/workflows/src/workflow-runner-run-state.ts",
			SHA256: "58ca9894b5bddfe6baffab1a440eaf012ab36ea81991909c7eec6a53088378a4",
		},
		"prWorkflowFinalizationSource": {
			Path:   "packages/pr/src/workflow-finalization.ts",
			SHA256: "de747fdc6c62a8adee096ea28838bf5845b844297d1d5b07f960f8e1f1eee314",
		},
		"workflowRunnerV2DescriptorSource": {
			Path:   "packages/workflows/src/workflow-runner-v2-descriptor.ts",
			SHA256: "e8be37e6ca8025b8c18200ebac27be9961363fbc54e340f9b7b01804285e0e4e",
		},
		"workflowRuntimeTypesSource": {
			Path:   "packages/workflows/src/types.ts",
			SHA256: "675ebbc3fc0a9df12f6710edc19d11274e9a4601727419e3841c28deb3b02523",
		},
		"workflowSourceSnapshotSource": {
			Path:   "packages/workflows/src/internal/workflow-source-snapshot.ts",
			SHA256: "a63b7a6ee51dcdc655fd0f4122d6f96b2f8336541bcc9107ae4fa91f851c17f4",
		},
		"workflowExecutableIdentitySource": {
			Path:   "packages/workflows/src/internal/workflow-identity.ts",
			SHA256: "f902a3074835b54b98d17642a22c4f3d366263d99f8d94ff71f41a985381b87e",
		},
		"workflowFileLoaderSource": {
			Path:   "packages/workflows/src/internal/workflow-file-loader.ts",
			SHA256: "4ab4c0c29be82888e30e2d746292b25ba5321730cef7dbf2d1e0a39b04a2f9ad",
		},
		"dockerfile": {
			Path:   "services/workflow-control/Dockerfile",
			SHA256: "b2cd1b8069f4b69c90d25d5c7c154ba0865fbcb31e9dde8666d492d395ff9cc9",
		},
		"goMod": {
			Path:   "services/workflow-control/go.mod",
			SHA256: "d7611c1bc73c5b6cceee40770a085c7f4172d885b3ea8f4a7fd8d8694e3fda44",
		},
		"goSum": {
			Path:   "services/workflow-control/go.sum",
			SHA256: "5928913791b8b595ecdc0a084e9a822a62b0231fb77441185525d30da287ef64",
		},
		"authorityMigrationUp": {
			Path:   "services/workflow-control/migrations/000003_create_workflow_control_authority.up.sql",
			SHA256: "12562719aece57a06f28fed839aea2c343e63536b47612980b747d15d1a368f8",
		},
		"authorityMigrationDown": {
			Path:   "services/workflow-control/migrations/000003_create_workflow_control_authority.down.sql",
			SHA256: "fc04888e19b4c22c3885b5025501084b977e312e5205a62270958195b1edb9a9",
		},
		"checkpointShadowMigrationUp": {
			Path:   "services/workflow-control/migrations/000004_create_workflow_control_checkpoint_shadow.up.sql",
			SHA256: "dacd2cf88ae75afdb8503f7261e436b7e2daa43cd462fbbbe5464e0bc16172e0",
		},
		"checkpointShadowMigrationDown": {
			Path:   "services/workflow-control/migrations/000004_create_workflow_control_checkpoint_shadow.down.sql",
			SHA256: "32e76f0a6aec433d2615cfd3a74f17acff4a7f4ae1998f09d47e0b907d793193",
		},
		"effectShadowMigrationUp": {
			Path:   "services/workflow-control/migrations/000005_create_workflow_control_effect_shadow.up.sql",
			SHA256: "999f63ac6440929c70b574227aea55b521c1afb3233363e32522c4cb1be7a1ad",
		},
		"effectShadowMigrationDown": {
			Path:   "services/workflow-control/migrations/000005_create_workflow_control_effect_shadow.down.sql",
			SHA256: "f603d2039c3dbd63ef0e2012242791ccd64fbeaa2c8cd8f427443d4dd50664b8",
		},
		"budgetResumeContinuationMigrationUp": {
			Path:   "services/workflow-control/migrations/000012_bind_workflow_budget_resume_continuation.up.sql",
			SHA256: "e7ba620be5324388b73bfab7cc7028c9a799867221878bb09279efdde25ea272",
		},
		"budgetResumeContinuationMigrationDown": {
			Path:   "services/workflow-control/migrations/000012_bind_workflow_budget_resume_continuation.down.sql",
			SHA256: "61faba85499fed9681ab31b35812ea58368e8827b7d1869a77310ca7e8215f56",
		},
		"budgetAuthorityFoldSource": {
			Path:   "services/workflow-control/budgetcontract/folds.go",
			SHA256: "2586bf0a1f39a87210842ae3e5db91b249883c095a6e85f86755d3fb943e0797",
		},
		"budgetAuthorityPostgresRecords": {
			Path:   "services/workflow-control/internal/budgetstore/postgres/records.go",
			SHA256: "70b3de7b53717ea0f09bc5e025c97a955e6656538f07df117b531bdc9ee475d6",
		},
		"budgetAuthorityPostgresRepository": {
			Path:   "services/workflow-control/internal/budgetstore/postgres/repository.go",
			SHA256: "38fbc9735591ee352c954f4df7fa007b80e6b5426056b98bcd4a6c451817bcb6",
		},
		"budgetAuthorityPostgresQueries": {
			Path:   "services/workflow-control/internal/budgetstore/postgres/sql.go",
			SHA256: "5ba662d54fc8adf2782ceb72adc6d8e506c21fed1a6b8e568fec3abc4a7a70fb",
		},
		"budgetAuthorityPostgresRecovery": {
			Path:   "services/workflow-control/internal/budgetstore/postgres/recovery.go",
			SHA256: "71a9caca9dd5a935571689ae1987ec23b989a3196355314431f6446b6720c511",
		},
		"budgetAuthorityPostgresRebuild": {
			Path:   "services/workflow-control/internal/budgetstore/postgres/rebuild.go",
			SHA256: "fce567abafd1c8755000b530639c8396312dc502bec8ea6a1df2b78042ee5cd9",
		},
		"budgetAuthorityPostgresTests": {
			Path:   "services/workflow-control/internal/budgetstore/postgres/repository_test.go",
			SHA256: "d9ff29d3fc9c7292d136a14bd065463e8ba4816aa2eee546ba7cee675baa6291",
		},
		"runnerSealedCheckpointResumeTest": {
			Path:   "services/workflow-control/cmd/runner-server/gs9f2_checkpoint_worker_test.go",
			SHA256: "72d1d9281dd874aa90ac03c0a9405445129543e05b3ea3db6556a833e2a0bb09",
		},
		"runnerSealedCheckpointResumeFixture": {
			Path:   "scripts/qualification/workflow-checkpoint-resume.fixture.ts",
			SHA256: "000379d0e3a19171ccdd92fef742f7f317038bf856fc01ec0800de3bcdf8dc70",
		},
		"budgetAuthorityMigrationUp": {
			Path:   "services/workflow-control/migrations/000006_create_workflow_control_budget_authority.up.sql",
			SHA256: "c5d461de2066aa657812a78676c3919d00320b85617a154ce62868c70925020c",
		},
		"budgetAuthorityMigrationDown": {
			Path:   "services/workflow-control/migrations/000006_create_workflow_control_budget_authority.down.sql",
			SHA256: "e3548650dc03cafc3cd70c90ab3cf76af2f8aaf905390917bf93b576d4be5ea7",
		},
		"runnerV2MigrationUp": {
			Path:   "services/workflow-control/migrations/000007_integrate_workflow_runner_v2.up.sql",
			SHA256: "bc09194c0b9ec2d5880a17f71327d99cf5481d88d6dc0d737be099af7a8fd722",
		},
		"runnerV2MigrationDown": {
			Path:   "services/workflow-control/migrations/000007_integrate_workflow_runner_v2.down.sql",
			SHA256: "251b99eb5e088a468ff524d81e59a98ab57543f2b917331b5ea1c239900947d7",
		},
		"runnerV2EventSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/v2_event.go",
			SHA256: "bf149ec92996802ea48b5dc1a4dc27e1002f75d4a5a4efed0948fe0b6987936b",
		},
		"runnerV2FoundationIntegrationTest": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/v2_foundation_integration_test.go",
			SHA256: "b6e8a85d519fe3fbde69b6d4a83b2218201e0635fd1afdd92bcef1bc399dcfde",
		},
		"runnerV2RuntimeDeliveryMigrationUp": {
			Path:   "services/workflow-control/migrations/000008_deliver_workflow_runner_authority_bindings.up.sql",
			SHA256: "3ab0b53c5b3d5f56792e6e7569eb33928cf129fd701d91d24f44c2570a8add1c",
		},
		"runnerV2RuntimeDeliveryMigrationDown": {
			Path:   "services/workflow-control/migrations/000008_deliver_workflow_runner_authority_bindings.down.sql",
			SHA256: "1abaac1f58443cce2a44a23566b47eb3fc7eada20c0fd141715f25dcd789e438",
		},
		"runnerV2RuntimeAdmissionSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/v2_admission.go",
			SHA256: "346b44b754cf4414b6895be8ef5f27e6be91ae950d5c60d3f32ea19c8d3acb78",
		},
		"runnerV2AuthorityBindingSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/v2_binding.go",
			SHA256: "602f35a5d42c29f2409a229108ebc64ba9459d59f38c3777a719e69f9ece7a22",
		},
		"runnerV2RuntimeDeliveryIntegrationTest": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/gs9f2_runtime_integration_test.go",
			SHA256: "4230c19e76e1e9befa3f8fa35d2bb2a56da1c3ca906101a5838f762d4e7a6f76",
		},
		"runnerV2RuntimeDeliveryHTTPQualificationTest": {
			Path:   "services/workflow-control/cmd/runner-server/gs9f2_qualification_test.go",
			SHA256: "a2b7af31a242ca8493f2b3b4206376d675d8b4e672980e6250c23d861d68a33f",
		},
		"runnerV2AuthorityBindingDomainSource": {
			Path:   "services/workflow-control/internal/runnerstore/v2_binding.go",
			SHA256: "9a3ca099361f1b4fc64a40663b71752e3db4ef06580b14c0d51f19ad9c9c87a4",
		},
		"runnerV2AuthorityBindingLifecycleTest": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/gs9f2_binding_lifecycle_test.go",
			SHA256: "33f411776501095742add3702ba9a64de6f29289f115171ca6a9fd3ed6526e11",
		},
		"runnerV2RuntimeDeliverySchedulerSource": {
			Path:   "services/workflow-control/internal/runnerscheduler/session_v2.go",
			SHA256: "d89de11e4b4e99db20da29fdd5eedae1e82fe8dacfd0998b32895cb5fbc8bd26",
		},
		"runnerV2SchedulerCompositionSource": {
			Path:   "services/workflow-control/internal/runnerscheduler/scheduler.go",
			SHA256: "16e1312f559e103d7543c1865def85483afa4f5efe93149ea1a6cc01c0b56c8b",
		},
		"runnerV2RuntimeDeliverySchedulerTest": {
			Path:   "services/workflow-control/internal/runnerscheduler/session_v2_runtime_delivery_test.go",
			SHA256: "93071be4d810b919365fd9697233712a29139246aaa5c4c8a86ffba1e942299e",
		},
		"runnerV2RuntimeDeliveryConfigSource": {
			Path:   "services/workflow-control/internal/runnerconfig/config.go",
			SHA256: "802570b7c65cd4cedeb9ca658512fb77ca7321150876adbeb4a2466453fd3336",
		},
		"runnerV2RuntimeDeliveryWorkerRegistrySource": {
			Path:   "services/workflow-control/internal/workerregistry/registry.go",
			SHA256: "278f05a572e48a70c45a4ab626eec2be4a852dc525deacf6740c291ac6895eff",
		},
		"runnerV2RuntimeDeliveryClaimSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/claim.go",
			SHA256: "3e0b8d998f372a2fb82058ffaa88001e6e41fcabb6508b98bc9c866e44d2b009",
		},
		"runnerV2RuntimeDeliveryStateMachineSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/v2_delivery.go",
			SHA256: "782483235f346fddb54f2af289e175b53c15eacba34e55605e87584035dfb02c",
		},
		"runnerV2RuntimeDeliveryCancellationSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/v2_cancel.go",
			SHA256: "e81eafed98feb8b02af0807f71083d7b8e017ce80882d2365537081d236a8d99",
		},
		"runnerV2RuntimeDeliveryProcessRecoverySource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/process.go",
			SHA256: "1d597a4afb2a9e4d374c59788b7ab43c43b07883ca60a2ea47ff1cf3ac196467",
		},
		"runnerV2BudgetPointReadSource": {
			Path:   "services/workflow-control/internal/budgetstore/postgres/read.go",
			SHA256: "20638b616e20d95ae714b02ade675e3eee4b746a324a3eaaf699517708acf3be",
		},
		"runnerV2RuntimeDeliveryHTTPHandlersSource": {
			Path:   "services/workflow-control/internal/runnerapp/handlers.go",
			SHA256: "f5f8d24aecc6e7374fa784e8a3e08936dc291698b121bb42d7215e59c20ef934",
		},
		"runnerV2RuntimeDeliveryHTTPServerSource": {
			Path:   "services/workflow-control/internal/runnerapp/server.go",
			SHA256: "801b63ef3c12027279ea54efec618ac3f12711fc17cd8c0d127ff6f9a4b990f7",
		},
		"runnerV2RuntimeDeliveryCompositionRootSource": {
			Path:   "services/workflow-control/cmd/runner-server/main.go",
			SHA256: "09781bd155d378f8bb0757d212df10e93f0f4ccc9b92161a13fa3f469e255bf5",
		},
		"workflowPackageSurface": {
			Path:   "packages/workflows/package.json",
			SHA256: "a1a85a3ac14efae5da1c14dd70a1988903b725b7171936ad5c5b5e4ef08250f0",
		},
		"workflowRunStoreSource": {
			Path:   "packages/workflows/src/run-store.ts",
			SHA256: "7a073a588892dba1a2b18cc9dbf52a13edbc5e302bec63ab5d4fbd124a87da60",
		},
		"workflowRunStoreRecoveryAccessSource": {
			Path:   "packages/workflows/src/internal/workflow-run-store-recovery-access.ts",
			SHA256: "d93a7db2ac375293d81da44398fa400381c0fbe522f1de6d0c853417909c5adf",
		},
		"workflowExecutionAuthoritySource": {
			Path:   "packages/workflows/src/execute.ts",
			SHA256: "e76850c0aafe1a96e878fba66cc1d89b21759393986136cad9a5556c59b90aeb",
		},
		"workflowResumeReadOnlySource": {
			Path:   "packages/workflows/src/resume.ts",
			SHA256: "ca375426f843038fa66de15f12e98db147d6c290f7753f6b27ea06fa04277666",
		},
		"workflowRunnerWorkerBinSource": {
			Path:   "packages/workflows/src/workflow-runner-worker-bin.ts",
			SHA256: "e7010e44b9d449da0b69aec1077707afbac217ae55b5e9deeceb504bb54b9782",
		},
		"workflowRunnerWorkerPublicSource": {
			Path:   "packages/workflows/src/workflow-runner-worker-public.ts",
			SHA256: "067840743014133fc8bbb9309abdc6ba805615afebe2d9a2e4508b2633ab235d",
		},
		"workflowRunRoutingPublicSurface": {
			Path:   "packages/workflows/src/index.ts",
			SHA256: "bd09514dc8aa5617606cf6f2fa63f6e852e0ecaae0365e00b4313b64e7719fc5",
		},
		"workflowRunRoutingSource": {
			Path:   "packages/workflows/src/workflow-run-routing.ts",
			SHA256: "a1018fa82014de1e23c90096d803057960f0b2cb60826e0590fb5c0baeae510f",
		},
		"workflowRunRoutingConfigSource": {
			Path:   "packages/workflows/src/workflow-run-routing-config.ts",
			SHA256: "4fb70114bdc11d8525860ccec29991a873b8c8bf5bd51229cc69f95e3cc7db2e",
		},
		"workflowControlRoutingIdentitySource": {
			Path:   "packages/workflows/src/workflow-control-routing-identity.ts",
			SHA256: "7a57d7343915424b7dc39d6735a3c13f063f7abe280d5a2030a1b17ac855784d",
		},
		"workflowRunProjectionSource": {
			Path:   "packages/workflows/src/workflow-run-projection.ts",
			SHA256: "d736cdc8dab90f59f581cb5a591949c309c56f318bc3540dd92cb3b5f0682475",
		},
		"workflowRunReadOnlyInspectionSource": {
			Path:   "packages/workflows/src/workflow-run-readonly-inspection.ts",
			SHA256: "894160dcfee1678367800a405d80ade8fddf011e27a7084b5a09f9ee4490ac24",
		},
		"workflowRunReadOnlyInspectionTest": {
			Path:   "packages/workflows/src/__tests__/workflow-run-readonly-inspection.test.ts",
			SHA256: "149fb22c0dfcfa06e8ffa4c7e6115155d3f63082fabc060ace11dfa539da9b69",
		},
		"workflowRunnerControlClientSource": {
			Path:   "packages/workflows/src/workflow-runner-control-client.ts",
			SHA256: "1441105a485998385520d640c0bd09170eb8bd4e5a338a77f4bee45761cc57dd",
		},
		"workflowRunnerSourceInvariantTest": {
			Path:   "packages/workflows/src/__tests__/workflow-runner-source-invariants.test.ts",
			SHA256: "d2b4ae9aeb0b87a52ce74b98f503e8833fb9de7801c446561990651514a81c30",
		},
		"workflowCLICompositionSource": {
			Path:   "apps/cli/src/commands/collaboration.ts",
			SHA256: "4b4ecd53054171495ddab072a726b18f768e3aac2b7a9cb996ce0bd67bf01ae4",
		},
		"workflowTUIExecutorsSource": {
			Path:   "apps/cli/src/commands/tui-executors.ts",
			SHA256: "374e8c2f46c5e66f66b95eb812106ff8b215fe615a300bb5ecb04bad7edf387e",
		},
		"workflowTUICompositionSource": {
			Path:   "apps/cli/src/commands/tui.ts",
			SHA256: "d10c8c5442ed3509eb380558de6f8484f5251f9d01f359ac54184ea2edbe32c2",
		},
		"workflowTUIRunsViewSource": {
			Path:   "packages/tui/src/views/WorkflowRunsView.tsx",
			SHA256: "1209ea7befbb07295bca08560f96d24fe068a9fb9c0c04066e84e5be5f041ca3",
		},
		"workflowTUIRenderShellSource": {
			Path:   "packages/tui/src/views/render-shell.ts",
			SHA256: "1edd2022ee6f2d3307c19056b5dc0102f83434accd12710a28fa62a3adef4d58",
		},
		"demoAIOrgRehearseSource": {
			Path:   "scripts/demo-ai-org-rehearse.ts",
			SHA256: "2ec2925fd27e02c534a9f5c104985b33156ad4bd9943cf22619f714c3f2e6f3b",
		},
		"workflowGoCheckSource": {
			Path:   "scripts/go-check.sh",
			SHA256: "dc216e2ce07d2c8fada202efbd633551206d15698be77f5cdefc5e5d5f9f7719",
		},
		"workflowHostedGateSource": {
			Path:   ".github/workflows/notification-delivery-service.yml",
			SHA256: "0ed049c4fd828cfdbdf1fce67701db7d72ca0ce8c888d7a45d70ecb15d7f2ebb",
		},
		"workflowControlAuthorityBindingValidationSource": {
			Path:   "services/workflow-control/internal/authoritybinding/validation.go",
			SHA256: "4a6b057dd26f58454a6e091d499ca91618cd14f5f7e1230356940c6270dc76fd",
		},
		"workflowControlAuthorityBindingValidationTest": {
			Path:   "services/workflow-control/internal/authoritybinding/validation_test.go",
			SHA256: "db69444811e9895fcdb89540989786cd1939615aeb9baea14b25c26232d7b973",
		},
		"workflowControlAuthorityBindingValidationVectors": {
			Path:   "services/workflow-control/internal/authoritybinding/testdata/routing_identity_vectors.json",
			SHA256: "f3655891c4b90904b5b26076cd65e8ff578fa656faed5979957afcc80c34eef2",
		},
		"workflowControlAuthorityClientSource": {
			Path:   "packages/workflows/src/workflow-control-authority-client.ts",
			SHA256: "68ca3942be2c6665e7fe9c41b0dca4295002e85ff2c5acb33b9c17fc0bb4aa87",
		},
		"workflowRunnerExecutionClientSource": {
			Path:   "packages/workflows/src/workflow-runner-execution-client.ts",
			SHA256: "4394a0aac043c6259a0102c649741c71ba87142bf800fc5e37f0ceeeed01b73e",
		},
		"workflowRunnerV2ControlClientSource": {
			Path:   "packages/workflows/src/workflow-runner-v2-control-client.ts",
			SHA256: "589422ba50222afb906a4b4826d9f13ebe28db988e1614c72870e8116d52103a",
		},
		"workflowRunnerV2GoProjectionSource": {
			Path:   "packages/workflows/src/workflow-runner-v2-go-projection-store.ts",
			SHA256: "ee3bfc9400db6f69be241d8321c1d2f6814e017d1e605a9d1dc6c149972fac76",
		},
		"workflowRunnerV2RuntimeDeliverySource": {
			Path:   "packages/workflows/src/workflow-runner-v2-runtime-delivery.ts",
			SHA256: "a353879725bfc18f726ddb89c2df4459280b5613ce63f671e563510275a2210f",
		},
		"workflowRunnerWorkerSource": {
			Path:   "packages/workflows/src/workflow-runner-worker.ts",
			SHA256: "bf50b24e1d950dc3900caa064a1261e35ce766cde1c2740029084cd3b5f49f00",
		},
		"workflowRunRoutingTest": {
			Path:   "packages/workflows/src/__tests__/workflow-run-routing.test.ts",
			SHA256: "43c382ce0b8803abffd41eb5ae1b3269832f12058c78e914f805f63055cea023",
		},
		"workflowRunnerExecutionClientTest": {
			Path:   "packages/workflows/src/__tests__/workflow-runner-execution-client.test.ts",
			SHA256: "596e57b647d9930b726d9d0e2ab5846dc7212b55987a57a4c28c5f7a030f04a9",
		},
		"workflowRunnerV2FoundationTest": {
			Path:   "packages/workflows/src/__tests__/workflow-runner-v2-foundation.test.ts",
			SHA256: "f48c0b4626aeb4bca03b40e40221c2697c6ad4b23dffac763a921db5814373d7",
		},
		"workflowRunnerWorkerTest": {
			Path:   "packages/workflows/src/__tests__/workflow-runner-worker.test.ts",
			SHA256: "5b82eb24dba0bbd07950b25251a1c817f3f82e5d8712af66dd2956ada46bbeff",
		},
		"workflowControlAuthorityConfigSource": {
			Path:   "services/workflow-control/internal/config/authority.go",
			SHA256: "326fa4cb8c7f44a41c2df49b80ef96197c82704ab29a0768bd8c759f634d1865",
		},
		"workflowControlAuthorityConfigTest": {
			Path:   "services/workflow-control/internal/config/authority_test.go",
			SHA256: "5ee0b300cc5daae121ee1b4afc1421805b400eaaae96f67924fca42ce06a01ab",
		},
		"workflowControlAuthorityHTTPServerSource": {
			Path:   "services/workflow-control/internal/authorityapp/server.go",
			SHA256: "5cc33d27126c85cc5f07d251f5af8f212602807e2e8bafedbd2436dbeb68f96d",
		},
		"workflowControlAuthorityHTTPHandlersSource": {
			Path:   "services/workflow-control/internal/authorityapp/handlers.go",
			SHA256: "ea05916b8b6c91e1d83f8d428e884e271ab0dd5e29bfaaaade06a40f61ad328b",
		},
		"workflowControlAuthorityHTTPServerTest": {
			Path:   "services/workflow-control/internal/authorityapp/server_test.go",
			SHA256: "594841abe2f36a733ac75edc2dc3315f87d84cec5f7856cb4eb9e02ede9fa86e",
		},
		"workflowControlAuthorityCompositionRootSource": {
			Path:   "services/workflow-control/cmd/authority-server/main.go",
			SHA256: "eabd1f1ef363d383fc7172cd713aa6e389c4c4b83ba58a4fa7678854b9fb0899",
		},
		"workflowRunnerV2RuntimeDeliveryConfigTest": {
			Path:   "services/workflow-control/internal/runnerconfig/config_test.go",
			SHA256: "fc597483bca924c2aa978b38f4c23ce8c05fc3247582083d30749307291bb09c",
		},
		"workflowRunnerV2WorkerRegistryTest": {
			Path:   "services/workflow-control/internal/workerregistry/registry_test.go",
			SHA256: "020db2c1d8344821999cb1f131872fa1dd14c86c85692b8f7a7e223789f57f42",
		},
		"workflowRunnerV2HTTPServerTest": {
			Path:   "services/workflow-control/internal/runnerapp/server_test.go",
			SHA256: "6291be53742c4f3086f6caf2de91b6d3877077e6746f04b7c1166a74833c0372",
		},
		"workflowRunnerResumeSource": {
			Path:   "packages/workflows/src/internal/workflow-runner-resume-source.ts",
			SHA256: "9e90de86170155380cab607bcc3fbae1ebe027f1d8acbe77575731af55edca68",
		},
		"workflowRunProjectionReadTest": {
			Path:   "packages/workflows/src/__tests__/workflow-run-projection.test.ts",
			SHA256: "42d9dfbef7f1392456fe2df408b558f2f92beb4af3590369f41aba179da5a178",
		},
		"workflowGoExecutionRecoveryTest": {
			Path:   "packages/workflows/src/__tests__/execute-go-authority.test.ts",
			SHA256: "387b445b270b58bdb68be1c4b99ed87a9a029badc8de8adc7b4e3b7206054c5c",
		},
		"runnerMixedOrphanRestartTest": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/runner_recovery_restart_integration_test.go",
			SHA256: "d4da6b2efab7b42ddd2dc46964a52e4a22f8decc88c2dcbba4552dcc5be280cc",
		},
		"workflowRunReadErrorsSource": {
			Path:   "packages/workflows/src/workflow-run-read-errors.ts",
			SHA256: "15b1cfa90c16dbf026f58bcb30affa017c90a0cda8b84815bd238f085888cde0",
		},
		"budgetCompatibilityHistory":      {Path: "packages/workflows/contracts/workflow-budget-authority/compatibility-history.json", SHA256: "e4ecaab911dada04058e2052dadfd327abb651922fd12d0a20a1a64538842922"},
		"budgetCompatibilityHistoryCheck": {Path: "scripts/verify-budget-compatibility-history.mjs", SHA256: "d6abfcc6a38edf70895cff94229b4e0d71d4d5d0479620772227fd551819fd6f"},
		"runPathBoundaryRegression":       {Path: "packages/workflows/src/__tests__/workflow-run-path-boundaries.test.ts", SHA256: "de7ba9f8c999e0b29809153e9708f3ceb8c6627eb903d5264b9b0cc619f1da35"},
		"acceptedRunProof":                {Path: "packages/workflows/src/internal/workflow-accepted-run-proof.ts", SHA256: "d0c11d4e17d3f14268f39635b9517ca57de6092d6649e42ec2d560893bc3b0f2"},
		"portableRunIDGo":                 {Path: "services/workflow-control/internal/authoritystore/portable_run_id.go", SHA256: "7f67b99dbdb11c5e751233417a5647557e670483ebb0e4a6cbab061508bbef03"},
		"portableRunIDGoTests":            {Path: "services/workflow-control/internal/authoritystore/portable_run_id_test.go", SHA256: "0a4a844b2301c5af2761970eef61a1739da09e875106cbd35610f48da7632681"},
		"bindingGoldenTSTypes":            {Path: "packages/workflows/src/__tests__/helpers/binding-golden-types.ts", SHA256: "6eb5ca3405041752aba4adab2b6d22840a400d2d29b0983660b7e730341f960e"},
		"canonicalUTCCorpus":              {Path: "packages/workflows/contracts/workflow-runner-authority-binding/canonical-utc-corpus.json", SHA256: "4ebc05294671029dfd161536848960d952e8d356c3728a203bd8e3aafc35493e"},
		"canonicalUTCGoTests":             {Path: "services/workflow-control/runnerbindingcontract/canonical_utc_test.go", SHA256: "59abe19e7640268fc0f9ee99cbfde73c0ddd2546480fc1ba5d3d117f70ec2563"},
		"corpusMutationResults":           {Path: "packages/workflows/contracts/workflow-runner-authority-binding/corpus-operations.json", SHA256: "86f32540c04cf1413a2602cb201d7bdc0b2c1eb5c398d6839de4e5bd0589d66c"},
		"bindingFieldRules":               {Path: "packages/workflows/src/internal/workflow-binding-field-rules.ts", SHA256: "63b2720f6f9733b2595227250b76164f6d25705e0d691132fcef0d845313bfbd"},
		"resumeCorrelation":               {Path: "packages/workflows/src/internal/workflow-resume-correlation.ts", SHA256: "f49d7f1528da8e92556121cffd46a3a04a8c40296d36b7e3662d07d34bd8cd4c"},
		"bindingCorpusApplication":        {Path: "packages/workflows/src/__tests__/helpers/binding-corpus.ts", SHA256: "e4e04ceab2ef4a07733bfc948fcf5be61c18a99115b44583df964bf39c86764e"},
		"compatibilityHygieneRegression":  {Path: "packages/workflows/src/__tests__/workflow-compatibility-hygiene.test.ts", SHA256: "28ae95ac639ece9d0a8b5f04aea938681f08a1354f1c29f8d419e8b7f64876a3"},
		"budgetMaintenanceRegression":     {Path: "services/workflow-control/internal/budgetstore/postgres/maintenance_regression_test.go", SHA256: "c23a68877a012dbeb7b0d30efb88ed755e3eca9f6dc2e559905ded93f7cb7041"},
		"budgetCompatibilityLedger": {
			Path:   "packages/workflows/contracts/workflow-budget-authority/compatibility.json",
			SHA256: "e4ecaab911dada04058e2052dadfd327abb651922fd12d0a20a1a64538842922",
		},
		"budgetCompatibilityGenerator": {
			Path:   "scripts/workflow-budget-authority-contracts/compatibility.ts",
			SHA256: "03bcdf942caaad0c86d87181aa5f1ff98a4983aeb5b17e0d400b4f53ba26df90",
		},
		"budgetCompatibilityTS": {
			Path:   "packages/workflows/src/internal/workflow-budget-compatibility.generated.ts",
			SHA256: "8055cf7927434818f4f377cd8ec01399175a56f256cce32d63e56cc9e935e374",
		},
		"budgetCompatibilityGo": {
			Path:   "services/workflow-control/budgetcontract/compatibility_generated.go",
			SHA256: "eda464d1357dc359500983d2de92d9d442a1683486935c31d4d73d6fe8d29446",
		},
		"budgetCompatibilityRegression": {
			Path:   "packages/workflows/src/__tests__/workflow-budget-manifest-compatibility.test.ts",
			SHA256: "3bcefb9d159ee787956170c21fe79ff264f02d65644acc452fb74ce32b9f276c",
		},
		"bindingControlSequenceRules": {
			Path:   "packages/workflows/contracts/workflow-runner-authority-binding/control-sequences.json",
			SHA256: "e9816a8e0ec3f6f227fbcac2df1c53af032d2b1ce6cb4dcc5ec3d7ebf9549620",
		},
		"bindingControlSequenceGenerator": {
			Path:   "scripts/workflow-runner-authority-binding-contracts/control-sequences.ts",
			SHA256: "ad29b67bfbbe1f5aad43ae16d6ee180d42651ebb8ea88e53045f802349d12f63",
		},
		"bindingControlSequenceTS": {
			Path:   "packages/workflows/src/internal/workflow-control-sequences.generated.ts",
			SHA256: "554d15e3112df0257f82a2569d13155dc030b0434a6de51795eedbe6246a48ce",
		},
		"bindingControlSequenceGo": {
			Path:   "services/workflow-control/runnerbindingcontract/control_sequences_generated.go",
			SHA256: "5284e7b38ba03c7effbe793699894a1fa3aab1ff1ae2c0c5dbba64baa7d577ab",
		},
		"bindingControlSequenceTSRegression": {
			Path:   "packages/workflows/src/__tests__/workflow-control-sequence-rules.test.ts",
			SHA256: "b4c06cda659e91ab9d193bc09708c092024c4c9b9d8a4c45cf992d0ce66ef4da",
		},
		"bindingControlSequenceGoRegression": {
			Path:   "services/workflow-control/runnerbindingcontract/control_sequences_test.go",
			SHA256: "9541a3402ca23a38389552dbbef6ec12eae0d27366ce7d74babfd6bfe4691330",
		},
		"bindingControlGeneratorEntry": {
			Path:   "scripts/workflow-runner-authority-binding-contracts/index.ts",
			SHA256: "6e5403aa8a2727d496d9588cfeabb5d85842405c6f8ccabf0c2f8c3401c846de",
		},
		"bindingControlGeneratorBody": {
			Path:   "scripts/workflow-runner-authority-binding-contracts/generator.mts",
			SHA256: "d9b33b28ea5f1a6827db88a289a6b73872c4d7b90ddfaa93e8bbdaca038341e5",
		},
		"bindingControlGeneratorBootstrap": {
			Path:   "scripts/workflow-runner-authority-binding-contracts/bootstrap.mjs",
			SHA256: "b70bf687f0f25f819e678711a82a75dcf108d92f77e0c9c140048ba17eb1e7b0",
		},
		"bindingControlGeneratorLoader": {
			Path:   "scripts/workflow-runner-authority-binding-contracts/sequence-loader.mjs",
			SHA256: "93504ccd489137bd5edd9366f41b57ed3693eaf4f5922a3a1c615f38b87b023f",
		},
		"bindingGoldenTSContext":              {Path: "packages/workflows/src/__tests__/helpers/binding-golden-context.ts", SHA256: "6fa890de01f06edb6287a3bf0b68ac8cf9c8eaea05b7e39a51b5667124006483"},
		"bindingGoldenGoContext":              {Path: "services/workflow-control/runnerbindingcontract/golden_context_test.go", SHA256: "65585aac3685175b45e61fd3fe3062736b003e10436e55f7a4702c6540bb7bd9"},
		"runnerRecoveryRetryCancellationTest": {Path: "services/workflow-control/internal/runnerstore/postgres/recovery_retry_test.go", SHA256: "421bb06df309bb90c5bb3d18f0de61546935600a624263623e743d0071dbed61"},
		"bindingSchemaFieldRules": {
			Path:   "scripts/workflow-runner-authority-binding-contracts/schema-fields.ts",
			SHA256: "7c751862878ec50231c1123ddd57cb447ef821855348dd159efaffcc0bb99b15",
		},
		"bindingSchemaFormats": {
			Path:   "packages/workflows/src/workflow-runner-authority-binding-schema.ts",
			SHA256: "fd5b299f173f4eba6d0c4fe71b664ea7f32543745035422d5603f66f65e0d76a",
		},
		"bindingSchemaBoundaryFixtures": {
			Path:   "packages/workflows/contracts/workflow-runner-authority-binding/schema-boundaries.json",
			SHA256: "a583e5818ffe3bbc84268d4b4aa7539e9d43606919900b2ad935c30d4b908159",
		},
		"bindingSchemaBoundaryTSRegression": {
			Path:   "packages/workflows/src/__tests__/workflow-binding-schema-boundaries.test.ts",
			SHA256: "2419f913e727d6e4595052fd6fdeab9dc7dc4e60fe3a5a89f13a677b3234bdfd",
		},
		"bindingSchemaBoundaryGoRegression": {
			Path:   "services/workflow-control/runnerbindingcontract/schema_boundaries_test.go",
			SHA256: "f099d8e5cca0c58cef222d8e52cd831943372d87f238897aea2fc699bd7845dd",
		},
		"runIdentity": {
			Path:   "packages/workflows/src/internal/workflow-run-identity.ts",
			SHA256: "bb14427740a5b76b329df1f262cbc1bd669d693d410c0cc1e4679eee989307f8",
		},
		"runIdentityRegression": {
			Path:   "packages/workflows/src/__tests__/workflow-run-identity.test.ts",
			SHA256: "1d07f1e633f87cbcf84b7842b5b61dee19aa194aecaa07f5a3d3f5df2d54b727",
		},
		"budgetManifestRestartRegression": {
			Path:   "services/workflow-control/internal/budgetstore/postgres/manifest_restart_integration_test.go",
			SHA256: "c3d7c6d60d1646673d9248387b854855032562afd2abbfd4468332d48dd5ca42",
		},
		"workflowRunReadQuery": {
			Path:   "packages/workflows/src/workflow-run-read-query.ts",
			SHA256: "4e017099cedd2b58d40afc34f1b02b00f8bbfd435897579f3b3c01a9d6035590",
		},
		"workflowRunReadQueryTests": {
			Path:   "packages/workflows/src/__tests__/workflow-run-read-query.test.ts",
			SHA256: "6f1914cde01255bc09ae4eada9bcd43969689e82968f4708b8e0dcf822bfe3ec",
		},
		"runnerRecoveryEvidenceMigrationUp": {
			Path:   "services/workflow-control/migrations/000009_index_workflow_runner_recovery_evidence.up.sql",
			SHA256: "624478ec8a3ff795c2d7090f017ca463152cf43b70f72a71132e2fc80fbb990e",
		},
		"runnerRecoveryEvidenceMigrationDown": {
			Path:   "services/workflow-control/migrations/000009_index_workflow_runner_recovery_evidence.down.sql",
			SHA256: "2cce9a7b400a78f64465a9012761609d18a31e50e49e273423a12918e79cd043",
		},
		"runnerRecoveryEvidenceDomain": {
			Path:   "services/workflow-control/internal/runnerstore/recovery_evidence.go",
			SHA256: "ab20ca40dd6449bb088c6bb4cb1965baa0320e701f07c99c5159774563b75ef0",
		},
		"runnerRecoveryEvidenceStore": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/recovery_evidence.go",
			SHA256: "088225cdaf65de538de826d8d3c2e15d22993d5ea9bf6ba6db48f83131feac8c",
		},
		"runnerRecoveryEvidenceHTTP": {
			Path:   "services/workflow-control/internal/runnerapp/recovery_evidence.go",
			SHA256: "cc1ff4684926ed05b7588cfd96716d9f249a16ca1606d08f93ab0666d4a2b191",
		},
		"runnerRecoveryEvidenceHTTPTests": {
			Path:   "services/workflow-control/internal/runnerapp/recovery_evidence_test.go",
			SHA256: "32f556341cec3104702b3d906df3692b940f316f97a2a9692a1fdc39a6911468",
		},
		"runnerRecoveryEvidencePostgresTests": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/recovery_evidence_integration_test.go",
			SHA256: "a88a01a9b577c8519914d9d1be5928962e04cce67195fa2955951363a2ba3bc8",
		},
		"runnerRecoverySchemaReadiness": {
			Path:   "services/workflow-control/internal/databaseready/databaseready.go",
			SHA256: "2e0b214d4e9d56fd6facd4da83537d79347f0d0b67b9d835fed2ba6a3d5378d6",
		},
		"runnerRecoveryPostgresTestSupport": {
			Path:   "services/workflow-control/internal/testsupport/postgres.go",
			SHA256: "b1b57eaaf4a380e45577f55ec0134f6fd3219c2b9722ba22b5b08f1c86de8ee5",
		},
		"workflowRecoveryEvidence": {
			Path:   "packages/workflows/src/workflow-run-recovery-evidence.ts",
			SHA256: "f816050119dd1e49cae46ea8eed3a0ed95b4da822a170fed647c42640acbde02",
		},
		"workflowCheckpointRepair": {
			Path:   "packages/workflows/src/workflow-checkpoint-repair.ts",
			SHA256: "40cdab4f4ad11e0249ac08315e2b90fa0f36aa90191f98432fdab732277e6c0b",
		},
		"workflowCheckpointEvidence": {
			Path:   "packages/workflows/src/internal/workflow-runner-checkpoint-evidence.ts",
			SHA256: "37ce2d47cc4f569ff3a7b34973eb2611b3cdf569451c12d40f0f07022e6ddf2c",
		},
		"workflowAuthorityFailure": {
			Path:   "packages/workflows/src/internal/workflow-authority-failure.ts",
			SHA256: "3145400add6dbe1e28e17179c567af6a4d4d2222b0f6092fff10b7372dfebbd5",
		},
		"workflowOwnerFileSecurity": {
			Path:   "packages/workflows/src/workflow-control-shadow.ts",
			SHA256: "4b081a1b6f4247b60b342d093fd8271ade312fc8af07703fb1655186558691d3",
		},
		"workflowRunnerAuthorityClient": {
			Path:   "packages/workflows/src/workflow-runner-authority-binding-client.ts",
			SHA256: "58ad04172334a2389b42e9d592e6f5e55190ef7183cbe87597c97849730502e8",
		},
		"workflowRunnerAuthorityRuntime": {
			Path:   "packages/workflows/src/workflow-runner-authority-binding-runtime.ts",
			SHA256: "80e513cb17b3118139ce9adb401d97168fec3c08271ed02eb6cedb53d7a62770",
		},
		"workflowRunnerBudgetClient": {
			Path:   "packages/workflows/src/workflow-runner-budget-authority-client.ts",
			SHA256: "c495d8b3e91224799bad8680e0fda78d01beb83558dbf3808103f994e55ca28d",
		},
		"workflowRunnerAuthoritySources": {
			Path:   "packages/workflows/src/workflow-runner-runtime-authorities.ts",
			SHA256: "ff6fa926fb4a2b710e55bc1018a2bfa98be421ecee5e085e39a23a55ea7c73eb",
		},
		"workflowRunnerV2Session": {
			Path:   "packages/workflows/src/workflow-runner-v2-session.ts",
			SHA256: "ca83ee2f1885af6e5d1caaaccb8ab3c34f198442ac60959578283599e6c517e8",
		},
		"workflowRecoveryEvidenceTests": {
			Path:   "packages/workflows/src/__tests__/workflow-run-recovery-evidence.test.ts",
			SHA256: "49280763b1f11d9d532b172a0753d059dec60f9c771201fe55621f235da4e857",
		},
		"workflowCheckpointRepairTests": {
			Path:   "packages/workflows/src/__tests__/workflow-checkpoint-repair.test.ts",
			SHA256: "9ec1ba91a2a4f94398a28bdd987558978de549e100206d60a07927b23371ca49",
		},
		"workflowRecoveryTestFixtures": {
			Path:   "packages/workflows/src/__tests__/workflow-recovery-fixtures.ts",
			SHA256: "64e9ba683bfaa5fc7ac6087bafa8b4379073f697bc2e5988cc34088470b7d773",
		},
		"goCheckVerifierRegression": {
			Path:   "packages/workspace/src/__tests__/go-check-script.test.ts",
			SHA256: "c77c59e3002d631b97857a63c4eb7046a94785aa015794d93309feb63a28856c",
		},
		"workflowEvidenceFileSource": {
			Path:   "packages/workflows/src/internal/workflow-evidence-file.ts",
			SHA256: "5fe6234db853fb6867f1027a770dba471f90e714378c72a3cc613210fd55c968",
		},
		"workflowReadCorrectnessTest": {
			Path:   "packages/workflows/src/__tests__/workflow-read-correctness.test.ts",
			SHA256: "d29afe1172fb685b60ef6481012b580d717fc00c2905fbba0f26b305fb1351d2",
		},
		"workflowMcpReadMetadataSource": {
			Path:   "apps/mcp/src/workflow-read-metadata.ts",
			SHA256: "6fc154ad4a9491bfdac4ad95c039cf196488856e9a4f28ee2c328832a6404dc7",
		},
		"workflowMcpReadErrorsTest": {
			Path:   "apps/mcp/src/__tests__/workflow-read-errors.test.ts",
			SHA256: "8a891ea9b8e42cfbbb6804d3e349be4686f78c3fc80516102ed917faccae284e",
		},
		"workflowCliReadBoundaryTest": {
			Path:   "apps/cli/src/__tests__/workflow-read-boundary.test.ts",
			SHA256: "16e2a69a140596ab811b0e085f912cdd250c2a24347533d00591ead1eaf8fae4",
		},
		"workflowResumeIntent": {
			Path:   "packages/workflows/src/internal/workflow-resume-intent.ts",
			SHA256: "a601eb5dbab59a7121ac64b370dc119bb214198a15c7cc6d84750092354e5bd6",
		},
		"workflowBindingReconciliationContract": {
			Path:   "packages/workflows/src/workflow-binding-reconciliation-contract.ts",
			SHA256: "32a8ebc939c2c18eb25d06d3e5efafd3d33bd40acc6729e498194304c3c99ec3",
		},
		"workflowBindingReconciliation": {
			Path:   "packages/workflows/src/workflow-binding-reconciliation.ts",
			SHA256: "8a2493b5609ada8f655e0a4d75b4982e3d29c30d529bda05a9c7cfb95c93dbae",
		},
		"workflowBindingReconciliationTests": {
			Path:   "packages/workflows/src/__tests__/workflow-binding-reconciliation.test.ts",
			SHA256: "52928986ba59615655b1d322c60cfd5f1422d76d612df453ac4e605750c029b0",
		},
		"workflowReconciliationFixtures": {
			Path:   "packages/workflows/src/__tests__/workflow-reconciliation-fixtures.ts",
			SHA256: "722da2358b9fc4b141f204c69bb5014e5dbccb223a65c54e88f93964ca7a3309",
		},
		"workflowRecoveryContractTests": {
			Path:   "packages/workflows/src/__tests__/workflow-recovery-contract.test.ts",
			SHA256: "09dd8e4c3954b66d0ad7f774c3972f6593760025dd46f092243aaa84351ddd6e",
		},
		"workflowControlHttpTests": {
			Path:   "packages/workflows/src/__tests__/workflow-runner-control-http.test.ts",
			SHA256: "6040fd3abd880e93867cdc5d73f67615c5ba12b62607bb1f26c6e8a80914c8d2",
		},
		"workflowRecoveryContractGenerator": {
			Path:   "scripts/workflow-recovery-contracts/index.ts",
			SHA256: "fa3ba0d03ddc707d4ba6b259f415c8a7e2657413b982561ba45b51712b4deed4",
		},
		"workflowRecoveryContractGeneratorConfig": {
			Path:   "scripts/workflow-recovery-contracts/tsconfig.json",
			SHA256: "16d1078d3a31644a7132e3e5b96cbfc984342d30f0256b690b6d43afcaef17f5",
		},
		"runnerBindingReconciliation": {
			Path:   "services/workflow-control/internal/runnerstore/binding_reconciliation.go",
			SHA256: "45cb37073fcedd96f1b728baa54a1b834cc2dec094a4e3594db5c1ef7dd23634",
		},
		"runnerBindingReconciliationPostgres": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/binding_reconciliation.go",
			SHA256: "d8ade21ae8354ede6408ba56d19c2ff1f50ab9d0972d016894631597cfb827c2",
		},
		"runnerReconciliationOverlay": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/settlement_overlay.go",
			SHA256: "6381fdd3e441d54a96ee14057b91bd75266d5458429014d1093260652d96052d",
		},
		"runnerRecoveryEffectFrontier": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/recovery_effect_frontier.go",
			SHA256: "7be0db57ea8dd22908720528ef1431b87250188b6e37740610fcd793ba604dea",
		},
		"runnerRecoveryPause": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/recovery_pause.go",
			SHA256: "7f46508a70006b9eee6eb9916edd8d9336bf66f13b6037388920953fab2cd9b8",
		},
		"runnerRecoveryEvidenceV2": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/recovery_evidence_v2.go",
			SHA256: "24ce8b9ceb41f22413f58d7950f149f4261c4e4a35751da9e4eaa197491544c1",
		},
		"runnerBindingReconciliationHandler": {
			Path:   "services/workflow-control/internal/runnerapp/binding_reconciliation.go",
			SHA256: "627a938569be00daa3308d9ea2b8274634e05ef395a1f0ff37789ed075c20606",
		},
		"runnerBindingReconciliationHandlerTests": {
			Path:   "services/workflow-control/internal/runnerapp/binding_reconciliation_test.go",
			SHA256: "5429da611b524177ad1c98b549b6e20370343bf37d3589723d6a439599f80931",
		},
		"runnerBindingReconciliationPostgresTests": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/binding_reconciliation_integration_test.go",
			SHA256: "9be266456644708776b435c1a6650749b1b72c8feded8e8216ef31908a29679a",
		},
		"runnerReconciliationRestartTests": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/reconciliation_restart_integration_test.go",
			SHA256: "764bce473038d3486421fc67d621b8c479e24edd272493a423d2fdd223d345ea",
		},
		"runnerRecoveryContractGenerated": {
			Path:   "services/workflow-control/internal/runnerstore/recovery_contract.generated.go",
			SHA256: "a15cd3abe6019d917e28cf043b80517e079b53456913f96f0f2be5171f8dd713",
		},
		"runnerRecoveryContractTests": {
			Path:   "services/workflow-control/internal/runnerstore/recovery_contract_test.go",
			SHA256: "84758f1846163917a0853a5b920167b9f3b969d978f826bceb0a6890da24792d",
		},
		"authorityStorageProofHandler": {
			Path:   "services/workflow-control/internal/authorityapp/storage_proof.go",
			SHA256: "99ca0d22c1d35f6b3587220e7b89587ede564c097c1fe04dd52135b546473c74",
		},
		"authorityStorageProofStore": {
			Path:   "services/workflow-control/internal/authoritystore/postgres/storage_proof.go",
			SHA256: "476b68e60f6d0f20113bd7e66411fcf0f1b8691b37a6317354e5e4609cf41dd7",
		},
		"storageProof": {
			Path:   "services/workflow-control/internal/storageproof/proof.go",
			SHA256: "30d66876d95983c1a813d5b532f3dea4bd7ca8ef372b4851fd331b31ee6569da",
		},
		"storageProofClient": {
			Path:   "services/workflow-control/internal/storageproof/client.go",
			SHA256: "9f7e5cb9fd85d208bfca3e6dfb128a8f741e39dfc8af754a11cbd89e3cf29fa8",
		},
		"bindingReconciliationMigrationUp": {
			Path:   "services/workflow-control/migrations/000010_reconcile_workflow_runner_bindings.up.sql",
			SHA256: "d112f465df59d339d4f0da2170d67a9b8145afc1d85eb67e50690c4e8d44b04f",
		},
		"bindingReconciliationMigrationDown": {
			Path:   "services/workflow-control/migrations/000010_reconcile_workflow_runner_bindings.down.sql",
			SHA256: "df8e3cf35949c1bc710c14c88e463a2a244ab4dcca8bb406583b4cff4082a592",
		},
		"storageProofClientTests": {
			Path:   "services/workflow-control/internal/storageproof/client_test.go",
			SHA256: "a54491c791a3cde105cb35c67beee992b6fb7d8f0fcceeaf62ab094b93998c4b",
		},
		"storageProofTests": {
			Path:   "services/workflow-control/internal/storageproof/proof_test.go",
			SHA256: "6c35bf7fbebf2b591b127ac25d05480fee1ef4a270f9f3d784636f930ec63ee1",
		},
		"workflowBindingReconciliationCommandTests": {
			Path:   "packages/workflows/src/__tests__/workflow-binding-reconciliation-command.test.ts",
			SHA256: "bb7c822135bcd9136a3c5b53f12a861dbc1ac62d67912facb608239d60a73ee8",
		},
		"workflowRecoveryCLICommandTests": {
			Path:   "apps/cli/src/__tests__/workflow-recovery-command.test.ts",
			SHA256: "f31f5e4bcc2341f0ef487f72ffc7fc9d570d06d14693f1bce0032888781ae72a",
		},
		"workflowReadPath": {
			Path:   "packages/workflows/src/internal/workflow-read-path.ts",
			SHA256: "778ac2b47bd2df836a8dcb18711cf82e8fd41341d9cd4046fc11e4f552e681a3",
		},
		"workflowReadPathTests": {
			Path:   "packages/workflows/src/__tests__/workflow-read-path.test.ts",
			SHA256: "90da6da728b9e0520aaec832e678afb1b664e64b026aedd8b11cca7099fb62eb",
		},
		"recoveryPageBuilder": {
			Path:   "services/workflow-control/internal/runnerstore/canonical_page.go",
			SHA256: "bd68194aa4f7484eb7aee0fcee662f7e227767327d0953ba54fe78e1647c4fdc",
		},
		"recoveryPageBuilderTests": {
			Path:   "services/workflow-control/internal/runnerstore/canonical_page_test.go",
			SHA256: "92488e94d6ab25cbceaaaccba92fa5dbe7a0fbc5cd6061a9c203dbd6ba4140de",
		},
		"runnerRecoveryV3": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/recovery_evidence_v3.go",
			SHA256: "ed400856ca4129880cd603a2dfcc7a13ac2cbb3fdf87c8791b74ebc555cc0de9",
		},
		"runnerRecoveryV3Tests": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/recovery_evidence_v3_integration_test.go",
			SHA256: "b974efd2b37898d34966448ad381a9fad4af0f4faf14f5add1a007cef4e42cf8",
		},
		"runnerRecoveryRetry": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/recovery_retry.go",
			SHA256: "370235681457fb4b23dc3f7092a38952e1a43cc342598b951170932130abb680",
		},
		"runnerRecoveryRetryTests": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/recovery_retry_integration_test.go",
			SHA256: "30cac097bb52c0add9faff22890088ca4db99545676d50117777cfb3aadb921e",
		},
		"recoveryPageMigrationUp": {
			Path:   "services/workflow-control/migrations/000011_index_workflow_runner_recovery_pages.up.sql",
			SHA256: "539bb1d822ec9137a2eff558bc22b6274a3c4d7c66cc3d5c256741a49ffa78f0",
		},
		"recoveryPageMigrationDown": {
			Path:   "services/workflow-control/migrations/000011_index_workflow_runner_recovery_pages.down.sql",
			SHA256: "3030e86397b439ecd65f98ba7094f008c471e66646ba85eb15c85b99fe53a57d",
		},
		"runnerSubmissionSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/repository.go",
			SHA256: "d892573e85f101f3441ea9738cec539440f15e1eb1586ad625cb6e5a28fb16cb",
		},
		"runnerLegacyEventSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/event.go",
			SHA256: "52a8b0cdda542d7ab66613579f71c62335c57a63a12749ae36a3884a5c3908f1",
		},
		"runnerCancellationSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/cancel.go",
			SHA256: "70b0dc1b809b742ddf9881039cd432c1f2ae0b09d3226aefa5fb03bd60884246",
		},
		"runnerAttemptFailureSource": {
			Path:   "services/workflow-control/internal/runnerstore/postgres/failure.go",
			SHA256: "f4cd53badf78a5e7474892cec60302867d53b5f8056f69bdb0679179de678ca8",
		},
		"workflowRunnerControlHttpSource": {
			Path:   "packages/workflows/src/workflow-runner-control-http.ts",
			SHA256: "44315956d0cdc1e69abc90be8000ed93afd768e3082a66202d04f64e1d32285c",
		},
		"workflowRunnerV2RuntimeAdmissionSource": {
			Path:   "packages/workflows/src/workflow-runner-v2-runtime-admission.ts",
			SHA256: "8c490c2149c79c21395be5a328780a03872388f01f5a51357144018d093a816f",
		},
		"workflowRunnerDrainObservationSource": {
			Path:   "packages/workflows/src/internal/workflow-drain-observation.ts",
			SHA256: "a6e42ef963c3a8f0ea209d3161eb16512b231e71c15e2a921d87a15f4a6673d2",
		},
		"workflowRunnerOriginPolicyVectors": {
			Path:   "tests/contracts/fixtures/workflow-runner-origin-policy.v1.json",
			SHA256: "bb8937cfede54687bb8f98a376807b8ba1105286edf19d4a5d8684c27f48eea9",
		},
		"workflowRunnerOriginGuardTest": {
			Path:   "packages/workflows/src/__tests__/workflow-runner-origin-guard.test.ts",
			SHA256: "0a2359fa90c015f90e0d074d706942cacb6fdeb76c7791ca3f5cf25dc5c21ab4",
		},
		"workflowControlOriginPolicySource": {
			Path:   "services/workflow-control/internal/serviceorigin/origin.go",
			SHA256: "3804c9d428700539d4dbbd93e7f0d30dd0701a79152441193c285c9c04a23eb1",
		},
		"workflowControlOriginPolicyTest": {
			Path:   "services/workflow-control/internal/serviceorigin/origin_test.go",
			SHA256: "aba0eae271154d3d7899d0776f1d759db8ebb450095e74228138167bb6dec07b",
		},
		"workflowControlLocalShadowOriginSource": {
			Path:   "services/workflow-control/internal/localshadowconfig/config.go",
			SHA256: "e1101b2338a9871d87f4bc8247037248d6ec0298316b6e96ad5f27a1ef311777",
		},
		"workflowControlNetbindSource": {
			Path:   "services/workflow-control/internal/netbind/private.go",
			SHA256: "27b5601f25ebd4f510d3bf02b614342aa984aa11d85b70b5f2f7378560ba00fb",
		},
		"workflowControlAuthorityNetworkModeTest": {
			Path:   "services/workflow-control/internal/authorityapp/network_mode_test.go",
			SHA256: "3bae2a9c67c2cd4a51bada5d04d025b85c75b0ec45b6d5709168bb8b97799f98",
		},
		"hostModuleControlMigrationUp": {
			Path:   "services/workflow-control/migrations/000013_create_host_module_control.up.sql",
			SHA256: "95c53dfa4108175b4398973ae87affcd85f894efa7f1c8121c54b6fd67cc58df",
		},
		"hostModuleControlMigrationDown": {
			Path:   "services/workflow-control/migrations/000013_create_host_module_control.down.sql",
			SHA256: "390adcda99cfb6422f8dc9384e7c06c8c97c22047606a05c48341a27e171d40e",
		},
		"hostModuleControlServerMain": {
			Path:   "services/workflow-control/cmd/host-module-control-server/main.go",
			SHA256: "3cdf7abea20431996b65375cc2dd63bf3862669178fa137e74559f5034162d56",
		},
		"hostModuleControlConfig": {
			Path:   "services/workflow-control/internal/hostmodulecontrol/config.go",
			SHA256: "ec5e07fe9fb388f649362985c3a7d5c3b0d1bf307c1db735b9612760a48154ef",
		},
		"hostModuleControlHTTP": {
			Path:   "services/workflow-control/internal/hostmodulecontrol/http.go",
			SHA256: "9b9840f0402af34e4f083e815b32cfdb9fe1075a5acb7cbfdf4b64694037cd56",
		},
		"hostModuleControlMemoryStore": {
			Path:   "services/workflow-control/internal/hostmodulecontrol/memory_store.go",
			SHA256: "7b7d6e806e8ce620d92d5f1fa999c924b18096f4c0b395834eb2460f158eb145",
		},
		"hostModuleControlPostgresStore": {
			Path:   "services/workflow-control/internal/hostmodulecontrol/postgres_store.go",
			SHA256: "f9614a65aea1145d57a1a5208fd2331599462fb43dda3ec3cf60606fdcacb4fd",
		},
		"hostModuleControlTypes": {
			Path:   "services/workflow-control/internal/hostmodulecontrol/types.go",
			SHA256: "5a7a05d71e650cbe017f7fbbdbadf4c5b3331722535b66d93e3fdd65d12ba8c6",
		},
	}
	if !reflect.DeepEqual(manifest.SourceInputs, wantSourceInputs) {
		t.Fatalf("source manifest source inputs drifted: %#v", manifest.SourceInputs)
	}
	wantContractInputs := map[string]manifestReference{
		"workflowCheckpointShadowContractManifest": {
			Path:   "packages/workflows/contracts/workflow-checkpoint-shadow/v1/manifest.json",
			SHA256: "e6b4edefc887f17a83237471e168f4c0819b7848ad6a63d2446fc572bdcff000",
		},
		"workflowControlContractManifest": {
			Path:   "packages/workflows/contracts/workflow-control/v1/manifest.json",
			SHA256: "3c7440ae6254337a6e1d93beb2e531d591fa2f781717d3a8e96d0d2e5d872d86",
		},
		"workflowControlShadowContractManifest": {
			Path:   "packages/workflows/contracts/workflow-control-shadow/v1/manifest.json",
			SHA256: "91e6eaab207e9baa85fb3be84e1b3370983e881f0057a97cb566c5dc834f5f23",
		},
		"workflowRunnerContractManifest": {
			Path:   "packages/workflows/contracts/workflow-runner/v1/manifest.json",
			SHA256: "908ff368f35033206b975a0421396f49e588098f040aecef2fdd18cd8b67ece6",
		},
		"workflowControlAuthorityContractManifest": {
			Path:   "packages/workflows/contracts/workflow-control-authority/v2/manifest.json",
			SHA256: "7994937f8b66c67ba4c90ce9018fcbde095ad34e6f377b3cd09959bb5c53d2ba",
		},
		"workflowEffectControlContractManifest": {
			Path:   "packages/workflows/contracts/workflow-effect-control/v1/manifest.json",
			SHA256: "76929e860fc42573e87dfe09f106d15f4913b2da3da5f96e4a8c1d58d095d1c2",
		},
		"workflowEffectShadowContractManifest": {
			Path:   "packages/workflows/contracts/workflow-effect-shadow/v1/manifest.json",
			SHA256: "58208d1618b6a629e821dbb10d214a9a57eaf6b3771a1b61e1d2198c4038354a",
		},
		"workflowBudgetAuthorityContractManifest": {
			Path:   "packages/workflows/contracts/workflow-budget-authority/v1/manifest.json",
			SHA256: "83e5f88e01cbeb5e301004c34ed7cad446b98a59812771a9bf3be562a0509b3b",
		},
		"workflowRunnerAuthorityBindingContractManifest": {
			Path:   "packages/workflows/contracts/workflow-runner-authority-binding/v1/manifest.json",
			SHA256: "291642839f66a629ad1e24bae88bd966c711df1571a90ad6b1f910ee7f39240f",
		},
		"openapi": {
			Path:   "services/workflow-control/docs/api/openapi.yaml",
			SHA256: "3215e50eadda34c7675cf06449c8b26f567f7f369a26d409c95fe7a7f901343f",
		},
		"runnerOpenapi": {
			Path:   "services/workflow-control/docs/api/runner-openapi.yaml",
			SHA256: "c0734f676cba6f4708f151e6ec1137ac678baf3c8da378be43d1a89b6bc0b5fb",
		},
		"authorityOpenapi": {
			Path:   "services/workflow-control/docs/api/authority-openapi.yaml",
			SHA256: "8c053c100938deb2408d7e63786fa59bfaddd63ed3e6dd70b91113f876ef8e97",
		},
		"checkpointShadowOpenapi": {
			Path:   "services/workflow-control/docs/api/checkpoint-shadow-openapi.yaml",
			SHA256: "a33f978174fa9b82393864d5b97f03082196a8d369e07d60cc35ce69345fa67a",
		},
		"effectShadowOpenapi": {
			Path:   "services/workflow-control/docs/api/effect-shadow-openapi.yaml",
			SHA256: "9d279805c2dca29d55b070b90f87576d6f663b95aefda3b286eecb4dde726876",
		},
		"budgetAuthorityOpenapi": {
			Path:   "services/workflow-control/docs/api/budget-authority-openapi.yaml",
			SHA256: "cc9159dc76882c89276203157afe2db9ff1eabdb08f4a428063434b7b4952325",
		},
		"hostModuleControlOpenapi": {
			Path:   "services/workflow-control/docs/api/host-module-control-openapi.yaml",
			SHA256: "1093fecd95b75f7fd7a7faba6210b15709e212c8e16772180ef92eecbe434906",
		},
		"workflowRecoveryContractManifest": {
			Path:   "packages/workflows/contracts/workflow-recovery/v2/manifest.json",
			SHA256: "3e8b88ccea716dd5e35ec08228b6020b58ece06ab6ce050da4d07f0865a27a22",
		},
		"workflowRecoveryV3Manifest": {
			Path:   "packages/workflows/contracts/workflow-recovery/v3/manifest.json",
			SHA256: "484f657dfa1d0d6dba5da7ad7e7ea3f73b8013420cc9956cbaff29a3458cf8e4",
		},
	}
	if !reflect.DeepEqual(manifest.ContractInputs, wantContractInputs) {
		t.Fatalf("source manifest contract inputs drifted: %#v", manifest.ContractInputs)
	}
	wantNonClaims := []string{
		"CHECKPOINT_RESUME_AUTHORITY", "FULL_GO_CUTOVER", "LIVE_VERIFIED", "PRODUCTION",
		"MCP_STDIO_CONFORMANCE_PASS", "REGISTRY_INCLUSION", "RELEASE", "REMOTE_CONNECTOR",
		"SIGNED_PROVENANCE", "USER_VISIBLE_READ_AUTHORITY", "WORKFLOW_BUDGET_PRODUCTION_AUTHORITY",
		"WORKFLOW_BUDGET_PRODUCTION_INITIAL_POLICY_SOURCE",
		"WORKFLOW_EFFECT_APPROVAL_AUTHORITY",
		"WORKFLOW_EFFECT_EXECUTION_AUTHORITY", "WORKFLOW_ROUTING_ALLOWLIST_EXPANSION",
		"HOST_MODULE_RUNTIME_EXECUTION_AUTHORITY", "HOST_MODULE_PRODUCTION_AUTHORITY",
	}
	actualNonClaims := append([]string(nil), manifest.Scope.NonClaims...)
	sort.Strings(actualNonClaims)
	sort.Strings(wantNonClaims)
	if strings.Join(actualNonClaims, "\n") != strings.Join(wantNonClaims, "\n") {
		t.Fatalf("source manifest non-claims = %v", manifest.Scope.NonClaims)
	}
	for _, references := range []map[string]manifestReference{manifest.SourceInputs, manifest.ContractInputs} {
		for _, reference := range references {
			assertReference(t, repositoryRoot, reference)
		}
	}
	assertReference(t, repositoryRoot, manifest.LegalInputs.License)
	assertReference(t, repositoryRoot, manifest.LegalInputs.Notice)
	assertReference(t, repositoryRoot, manifest.LegalInputs.ThirdPartyNotices.manifestReference)
	assertReference(t, repositoryRoot, manifest.LegalInputs.RepositorySBOMInput.manifestReference)
	if manifest.LegalInputs.ThirdPartyNotices.ProductionModuleCount != 13 ||
		manifest.LegalInputs.RepositorySBOMInput.Scope != "SELECTED_REPOSITORY_SOURCE_AND_BUILD_INPUTS" ||
		manifest.LegalInputs.RepositorySBOMInput.Attestation != "UNSIGNED" {
		t.Fatal("source manifest distribution scope drifted")
	}
}

func TestRepositorySBOMAndComposeStayBounded(t *testing.T) {
	_, serviceRoot := roots(t)
	var sbom struct {
		BOMFormat   string `json:"bomFormat"`
		SpecVersion string `json:"specVersion"`
		Components  []struct {
			Name, Version string
		} `json:"components"`
	}
	body, err := os.ReadFile(filepath.Join(serviceRoot, "SBOM.cdx.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(body, &sbom); err != nil {
		t.Fatal(err)
	}
	if sbom.BOMFormat != "CycloneDX" || sbom.SpecVersion != "1.6" || len(sbom.Components) != 13 {
		t.Fatalf("unexpected SBOM inventory: %#v", sbom)
	}
	compose, err := os.ReadFile(filepath.Join(serviceRoot, "docker-compose.yml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, binding := range []string{
		`127.0.0.1:${WORKFLOW_CONTROL_DB_PORT:-5432}:5432`,
		`127.0.0.1:${WORKFLOW_CONTROL_APP_PORT:-8080}:8080`,
		`127.0.0.1:${WORKFLOW_CONTROL_PROMETHEUS_PORT:-9090}:9090`,
	} {
		if !strings.Contains(string(compose), binding) {
			t.Fatalf("Compose is missing loopback binding %q", binding)
		}
	}
}

func assertReference(t *testing.T, repositoryRoot string, reference manifestReference) {
	t.Helper()
	if len(reference.SHA256) != sha256.Size*2 {
		t.Fatalf("invalid SHA-256 for %s", reference.Path)
	}
	if decoded, err := hex.DecodeString(reference.SHA256); err != nil || len(decoded) != sha256.Size {
		t.Fatalf("invalid SHA-256 for %s", reference.Path)
	}
	target := filepath.Clean(filepath.Join(repositoryRoot, filepath.FromSlash(reference.Path)))
	relative, err := filepath.Rel(repositoryRoot, target)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		t.Fatalf("manifest path escapes repository: %s", reference.Path)
	}
	body, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read %s: %v", reference.Path, err)
	}
	actual := sha256.Sum256(body)
	if hex.EncodeToString(actual[:]) != reference.SHA256 {
		t.Fatalf("SHA-256 drift for %s", reference.Path)
	}
}

func roots(t *testing.T) (string, string) {
	t.Helper()
	_, filename, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("resolve source manifest test path")
	}
	serviceRoot := filepath.Clean(filepath.Join(filepath.Dir(filename), "..", ".."))
	return filepath.Clean(filepath.Join(serviceRoot, "..", "..")), serviceRoot
}
