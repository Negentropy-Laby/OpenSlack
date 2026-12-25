#!/usr/bin/env bash

set -euo pipefail
IFS=$'\n\t'

readonly REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
readonly HELM_IMAGE="alpine/helm:3.17.3@sha256:d899e6316789fec04ee95300a18e454b7942539cbb3d89bde3e0655d6ca2e895"
readonly POSTGRES_IMAGE="postgres:18.4@sha256:3a82e1f56c8f0f5616a11103ac3d47e632c3938698946a7ad26da0df1334744a"
readonly MODE="${1:-}"
# Rollback is handled by the explicit cleanup trap instead of Helm --atomic.

usage() {
  cat >&2 <<'EOF'
usage: scripts/kubernetes/qualify.sh <foundation|organization-graph>

Dynamic qualification requires OPENSLACK_K8S_QUALIFY_CONTEXT to name an
explicit, disposable kube context. The script never uses the current context.
EOF
}

fail() {
  printf 'k8s:qualify: %s\n' "$*" >&2
  exit 1
}

case "$MODE" in
  foundation|organization-graph|workflow-control|governance-control|notification-delivery|workflow-runner) ;;
  *) usage; exit 2 ;;
esac

[[ -n "${OPENSLACK_K8S_QUALIFY_CONTEXT:-}" ]] ||
  fail "OPENSLACK_K8S_QUALIFY_CONTEXT must name an explicit disposable context"
readonly KUBE_CONTEXT="${OPENSLACK_K8S_QUALIFY_CONTEXT}"
command -v kubectl >/dev/null 2>&1 || fail "kubectl is required"

KUBE_CONTEXT_LOWER="$(printf '%s' "$KUBE_CONTEXT" | tr '[:upper:]' '[:lower:]')"
case "$KUBE_CONTEXT_LOWER" in
  *kind*|*k3d*|*k3s*|*qual*|*test*|*dev*|*ci*) ;;
  *)
    [[ "${OPENSLACK_K8S_ALLOW_NON_DISPOSABLE_CONTEXT:-}" == "1" ]] ||
      fail "context name does not look disposable; refusing without OPENSLACK_K8S_ALLOW_NON_DISPOSABLE_CONTEXT=1"
    ;;
esac

kubectl --context "$KUBE_CONTEXT" version --request-timeout=10s >/dev/null ||
  fail "cannot reach explicit qualification context"

node "$REPO_ROOT/scripts/kubernetes/verify.mjs"

readonly QUALIFICATION_ID="$(date +%s)-$$-${RANDOM}"
readonly NAMESPACE="openslack-qual-${QUALIFICATION_ID}"
readonly WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/openslack-k8s-qualify.XXXXXX")"
RELEASE_NAME=""

cleanup() {
  local exit_status=$?
  set +e
  if [[ "$exit_status" -ne 0 && "${OPENSLACK_K8S_QUALIFY_DEBUG:-}" == "1" ]]; then
    printf '%s\n' '--- qualification diagnostics ---' >&2
    kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" get pods,deployments,jobs >&2
    kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" get events --sort-by=.lastTimestamp >&2
    for job_name in $(kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" get jobs -o name); do
      kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" describe "$job_name" >&2
      kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" logs "$job_name" --all-containers=true --tail=200 >&2
    done
    for deployment_name in $(kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" get deployments -o name); do
      kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" logs "$deployment_name" --all-containers=true --tail=100 >&2
    done
    for statefulset_name in $(kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" get statefulsets -o name); do
      kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" logs "$statefulset_name" --all-containers=true --tail=100 >&2
    done
  fi
  if [[ "${OPENSLACK_K8S_QUALIFY_KEEP:-}" == "1" ]]; then
    printf 'keeping qualification namespace %s for inspection.\n' "$NAMESPACE" >&2
    rm -rf "$WORK_DIR"
    return
  fi
  if [[ -n "$RELEASE_NAME" ]] && command -v helm >/dev/null 2>&1; then
    helm --kube-context "$KUBE_CONTEXT" uninstall "$RELEASE_NAME" --namespace "$NAMESPACE" --wait --timeout 2m >/dev/null 2>&1
  fi
  kubectl --context "$KUBE_CONTEXT" delete namespace "$NAMESPACE" --wait=false >/dev/null 2>&1
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

kubectl --context "$KUBE_CONTEXT" create namespace "$NAMESPACE" >/dev/null

helm_render_with_fallback() {
  local -a args=("$@")
  if command -v helm >/dev/null 2>&1; then
    helm "${args[@]}"
    return
  fi
  if [[ -n "${HELM_BIN:-}" ]]; then
    "$HELM_BIN" "${args[@]}"
    return
  fi
  docker run --rm --network none \
    -v "$REPO_ROOT:/repo:ro" -w /repo \
    "$HELM_IMAGE" "${args[@]}"
}

if [[ "$MODE" == "foundation" ]]; then
  while IFS= read -r chart_dir; do
    chart_name="$(basename "$chart_dir")"
    helm_render_with_fallback template qualification \
      "deploy/kubernetes/charts/${chart_name}" \
      --namespace "$NAMESPACE" >"$WORK_DIR/${chart_name}.yaml"
    kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" \
      apply --dry-run=server -f "$WORK_DIR/${chart_name}.yaml" >/dev/null
  done < <(find "$REPO_ROOT/deploy/kubernetes/charts" -mindepth 1 -maxdepth 1 -type d | sort)
  printf 'Kubernetes foundation qualification passed in explicit context %s.\n' "$KUBE_CONTEXT"
  exit 0
fi

command -v helm >/dev/null 2>&1 ||
  fail "a local helm executable is required for live chart installation"

if [[ "$MODE" == "workflow-control" ]]; then
  [[ "${OPENSLACK_WORKFLOW_CONTROL_IMAGE:-}" =~ ^[^@[:space:]]+$ ]] ||
    fail "OPENSLACK_WORKFLOW_CONTROL_IMAGE must be an image repository without @digest"
  [[ "${OPENSLACK_WORKFLOW_CONTROL_DIGEST:-}" =~ ^sha256:[0-9a-f]{64}$ ]] ||
    fail "OPENSLACK_WORKFLOW_CONTROL_DIGEST must be sha256:<64 lowercase hex>"
  IMAGE_REPOSITORY="${OPENSLACK_WORKFLOW_CONTROL_IMAGE}"
  IMAGE_DIGEST="${OPENSLACK_WORKFLOW_CONTROL_DIGEST}"
  IMAGE_BUILD_SHA="${IMAGE_DIGEST#sha256:}"
  RELEASE_NAME="workflow-control-qualification"
  RESOURCE_NAME="workflow-control"
  DB_PASSWORD="$(openssl rand -hex 24)"
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic workflow-control-database \
    --from-literal=database-url="postgres://workflow_control:${DB_PASSWORD}@qualification-postgres:5432/workflow_control?sslmode=disable" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic workflow-control-secrets \
    --from-literal=authority-bearer-token-sha256="$(printf 'authority-qualification-token' | openssl dgst -sha256 -hex | awk '{print $NF}')" \
    --from-literal=host-module-bearer-token-sha256="$(printf 'host-module-qualification-token' | openssl dgst -sha256 -hex | awk '{print $NF}')" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic qualification-postgres \
    --from-literal=POSTGRES_USER=workflow_control \
    --from-literal=POSTGRES_PASSWORD="$DB_PASSWORD" \
    --from-literal=POSTGRES_DB=workflow_control >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" apply -f - >/dev/null <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: qualification-postgres
spec:
  replicas: 1
  selector:
    matchLabels: { app: qualification-postgres }
  template:
    metadata:
      labels: { app: qualification-postgres }
    spec:
      automountServiceAccountToken: false
      containers:
        - name: postgres
          image: ${POSTGRES_IMAGE}
          ports: [{ name: postgres, containerPort: 5432 }]
          envFrom: [{ secretRef: { name: qualification-postgres } }]
          volumeMounts:
            - { name: data, mountPath: /var/lib/postgresql }
            - { name: run, mountPath: /var/run/postgresql }
          readinessProbe:
            exec: { command: ["pg_isready", "-U", "workflow_control", "-d", "workflow_control"] }
            periodSeconds: 2
            failureThreshold: 30
      volumes:
        - { name: data, emptyDir: {} }
        - { name: run, emptyDir: {} }
---
apiVersion: v1
kind: Service
metadata:
  name: qualification-postgres
spec:
  selector: { app: qualification-postgres }
  ports: [{ name: postgres, port: 5432, targetPort: postgres }]
EOF
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status deployment/qualification-postgres --timeout=2m >/dev/null
  cat >"$WORK_DIR/workflow-control-values.yaml" <<EOF
fullnameOverride: workflow-control
image:
  repository: "${IMAGE_REPOSITORY}"
  digest: "${IMAGE_DIGEST}"
runtime:
  serviceBuildSha: "${IMAGE_BUILD_SHA}"
authority:
  enabled: true
  serviceBuildSha: "${IMAGE_BUILD_SHA}"
  workspaceId: workspace.demo
  callerId: typescript:qualification
  routingEpoch: "1"
hostModule:
  enabled: true
  serviceBuildSha: "${IMAGE_BUILD_SHA}"
  workspaceId: workspace.test
  callerId: typescript:qualification
networkPolicy:
  egressPeers:
    - podSelector:
        matchLabels: { app: qualification-postgres }
EOF
  helm --kube-context "$KUBE_CONTEXT" upgrade --install "$RELEASE_NAME" \
    "$REPO_ROOT/deploy/kubernetes/charts/workflow-control" \
    --namespace "$NAMESPACE" --values "$WORK_DIR/workflow-control-values.yaml" \
    --wait --timeout "${OPENSLACK_K8S_HELM_TIMEOUT:-5m}" >/dev/null
  for component in shadow authority host-module; do
    kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status \
      "deployment/${RESOURCE_NAME}-${component}" --timeout=2m >/dev/null
  done
  for endpoint in \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}-shadow:8080/proxy/health/ready" \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}-authority:8082/proxy/health/ready" \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}-host-module:8085/proxy/health/ready" \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}-host-module:8085/proxy/metrics"; do
    kubectl --context "$KUBE_CONTEXT" get --raw "$endpoint" | grep -qE 'host_module_control|^ok$|^\{"|openslack_' ||
      fail "workflow-control endpoint failed: $endpoint"
  done
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout restart deployment/"${RESOURCE_NAME}-host-module" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status deployment/"${RESOURCE_NAME}-host-module" --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}-host-module:8085/proxy/metrics" |
    grep -q 'openslack_host_module_control_ready 1' ||
    fail "host-module authority was not ready after restart"
  printf 'workflow-control Kubernetes qualification passed in explicit context %s.\n' "$KUBE_CONTEXT"
  exit 0
fi

if [[ "$MODE" == "governance-control" ]]; then
  [[ "${OPENSLACK_GOVERNANCE_CONTROL_IMAGE:-}" =~ ^[^@[:space:]]+$ ]] ||
    fail "OPENSLACK_GOVERNANCE_CONTROL_IMAGE must be an image repository without @digest"
  [[ "${OPENSLACK_GOVERNANCE_CONTROL_DIGEST:-}" =~ ^sha256:[0-9a-f]{64}$ ]] ||
    fail "OPENSLACK_GOVERNANCE_CONTROL_DIGEST must be sha256:<64 lowercase hex>"
  IMAGE_REPOSITORY="${OPENSLACK_GOVERNANCE_CONTROL_IMAGE}"
  IMAGE_DIGEST="${OPENSLACK_GOVERNANCE_CONTROL_DIGEST}"
  IMAGE_BUILD_SHA="${IMAGE_DIGEST#sha256:}"
  RELEASE_NAME="governance-control-qualification"
  RESOURCE_NAME="governance-control"
  DB_PASSWORD="$(openssl rand -hex 24)"
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic governance-control-database \
    --from-literal=database-url="postgres://governance_control:${DB_PASSWORD}@qualification-postgres:5432/governance_control?sslmode=disable" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic qualification-postgres \
    --from-literal=POSTGRES_USER=governance_control \
    --from-literal=POSTGRES_PASSWORD="$DB_PASSWORD" \
    --from-literal=POSTGRES_DB=governance_control >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" apply -f - >/dev/null <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: qualification-postgres
spec:
  replicas: 1
  selector:
    matchLabels: { app: qualification-postgres }
  template:
    metadata:
      labels: { app: qualification-postgres }
    spec:
      automountServiceAccountToken: false
      containers:
        - name: postgres
          image: ${POSTGRES_IMAGE}
          envFrom: [{ secretRef: { name: qualification-postgres } }]
          volumeMounts:
            - { name: data, mountPath: /var/lib/postgresql }
            - { name: run, mountPath: /var/run/postgresql }
          readinessProbe:
            exec: { command: ["pg_isready", "-U", "governance_control", "-d", "governance_control"] }
            periodSeconds: 2
            failureThreshold: 30
      volumes:
        - { name: data, emptyDir: {} }
        - { name: run, emptyDir: {} }
---
apiVersion: v1
kind: Service
metadata:
  name: qualification-postgres
spec:
  selector: { app: qualification-postgres }
  ports: [{ name: postgres, port: 5432, targetPort: 5432 }]
EOF
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status deployment/qualification-postgres --timeout=2m >/dev/null
  cat >"$WORK_DIR/governance-control-values.yaml" <<EOF
fullnameOverride: governance-control
image:
  repository: "${IMAGE_REPOSITORY}"
  digest: "${IMAGE_DIGEST}"
runtime:
  serviceBuildSha: "${IMAGE_BUILD_SHA}"
networkPolicy:
  egressPeers:
    - podSelector:
        matchLabels: { app: qualification-postgres }
EOF
  helm --kube-context "$KUBE_CONTEXT" upgrade --install "$RELEASE_NAME" \
    "$REPO_ROOT/deploy/kubernetes/charts/governance-control" \
    --namespace "$NAMESPACE" --values "$WORK_DIR/governance-control-values.yaml" \
    --wait --timeout "${OPENSLACK_K8S_HELM_TIMEOUT:-5m}" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status \
    "deployment/${RESOURCE_NAME}" --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}:8080/proxy/health/ready" >/dev/null
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}:8080/proxy/metrics" |
    grep -q 'openslack_governance_shadow_http_requests_total' ||
    fail "governance-control metrics were not exposed"
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout restart deployment/"${RESOURCE_NAME}" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status "deployment/${RESOURCE_NAME}" --timeout=2m >/dev/null
  printf 'governance-control shadow Kubernetes qualification passed in explicit context %s.\n' "$KUBE_CONTEXT"
  exit 0
fi

if [[ "$MODE" == "notification-delivery" ]]; then
  [[ "${OPENSLACK_NOTIFICATION_DELIVERY_IMAGE:-}" =~ ^[^@[:space:]]+$ ]] ||
    fail "OPENSLACK_NOTIFICATION_DELIVERY_IMAGE must be an image repository without @digest"
  [[ "${OPENSLACK_NOTIFICATION_DELIVERY_DIGEST:-}" =~ ^sha256:[0-9a-f]{64}$ ]] ||
    fail "OPENSLACK_NOTIFICATION_DELIVERY_DIGEST must be sha256:<64 lowercase hex>"
  IMAGE_REPOSITORY="${OPENSLACK_NOTIFICATION_DELIVERY_IMAGE}"
  IMAGE_DIGEST="${OPENSLACK_NOTIFICATION_DELIVERY_DIGEST}"
  RELEASE_NAME="notification-delivery-qualification"
  RESOURCE_NAME="notification-delivery"
  DB_PASSWORD="$(openssl rand -hex 24)"
  PEPPER="$(printf '{"id":"qualification-1","value":"%s"}' "$(openssl rand -hex 32)")"
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic notification-delivery-database \
    --from-literal=database-url="postgres://notification_delivery:${DB_PASSWORD}@qualification-postgres:5432/notification_delivery?sslmode=disable" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic notification-delivery-secrets \
    --from-literal=deployment-digest="$IMAGE_DIGEST" \
    --from-literal=api-key-pepper-active="$PEPPER" \
    --from-literal=vendor-a-token="$(openssl rand -hex 16)" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic qualification-postgres \
    --from-literal=POSTGRES_USER=notification_delivery \
    --from-literal=POSTGRES_PASSWORD="$DB_PASSWORD" \
    --from-literal=POSTGRES_DB=notification_delivery >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" apply -f - >/dev/null <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: qualification-postgres
spec:
  replicas: 1
  selector:
    matchLabels: { app: qualification-postgres }
  template:
    metadata:
      labels: { app: qualification-postgres }
    spec:
      automountServiceAccountToken: false
      containers:
        - name: postgres
          image: ${POSTGRES_IMAGE}
          envFrom: [{ secretRef: { name: qualification-postgres } }]
          volumeMounts:
            - { name: data, mountPath: /var/lib/postgresql }
            - { name: run, mountPath: /var/run/postgresql }
          readinessProbe:
            exec: { command: ["pg_isready", "-U", "notification_delivery", "-d", "notification_delivery"] }
            periodSeconds: 2
            failureThreshold: 30
      volumes:
        - { name: data, emptyDir: {} }
        - { name: run, emptyDir: {} }
---
apiVersion: v1
kind: Service
metadata:
  name: qualification-postgres
spec:
  selector: { app: qualification-postgres }
  ports: [{ name: postgres, port: 5432, targetPort: 5432 }]
EOF
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status deployment/qualification-postgres --timeout=2m >/dev/null
  cat >"$WORK_DIR/notification-delivery-values.yaml" <<EOF
fullnameOverride: notification-delivery
image:
  repository: "${IMAGE_REPOSITORY}"
  digest: "${IMAGE_DIGEST}"
runtime:
  workerVendorScope: vendor-demo
networkPolicy:
  egressPeers:
    - podSelector:
        matchLabels: { app: qualification-postgres }
EOF
  helm --kube-context "$KUBE_CONTEXT" upgrade --install "$RELEASE_NAME" \
    "$REPO_ROOT/deploy/kubernetes/charts/notification-delivery" \
    --namespace "$NAMESPACE" --values "$WORK_DIR/notification-delivery-values.yaml" \
    --wait --timeout "${OPENSLACK_K8S_HELM_TIMEOUT:-5m}" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status \
    "deployment/${RESOURCE_NAME}" --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}:8080/proxy/health/ready" |
    grep -q '^ready' || fail "notification-delivery did not become ready"
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}:8080/proxy/metrics" |
    grep -q '^rc_wsman_outbox_pending' || fail "notification-delivery metrics were not exposed"
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout restart deployment/"${RESOURCE_NAME}" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status "deployment/${RESOURCE_NAME}" --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}:8080/proxy/health/ready" |
    grep -q '^ready' || fail "notification-delivery was not ready after restart"
  printf 'notification-delivery single-replica Kubernetes qualification passed in explicit context %s.\n' "$KUBE_CONTEXT"
  exit 0
fi

if [[ "$MODE" == "workflow-runner" ]]; then
  for value in OPENSLACK_RUNNER_IMAGE OPENSLACK_RUNNER_DIGEST OPENSLACK_RUNNER_BUNDLE_MANIFEST_SHA256 OPENSLACK_WORKFLOW_CONTROL_IMAGE OPENSLACK_WORKFLOW_CONTROL_DIGEST; do
    [[ -n "${!value:-}" ]] || fail "$value is required"
  done
  [[ "$OPENSLACK_RUNNER_IMAGE" =~ ^[^@[:space:]]+$ && "$OPENSLACK_WORKFLOW_CONTROL_IMAGE" =~ ^[^@[:space:]]+$ ]] || fail "runner images must omit @digest"
  [[ "$OPENSLACK_RUNNER_DIGEST" =~ ^sha256:[0-9a-f]{64}$ && "$OPENSLACK_WORKFLOW_CONTROL_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "runner image digests are invalid"
  [[ "$OPENSLACK_RUNNER_BUNDLE_MANIFEST_SHA256" =~ ^[0-9a-f]{64}$ ]] || fail "runner bundle manifest hash is invalid"
  RUNNER_BUILD="${OPENSLACK_RUNNER_DIGEST#sha256:}"
  RELEASE_NAME="workflow-runner-qualification"
  RESOURCE_NAME="workflow-runner"
  DB_PASSWORD="$(openssl rand -hex 24)"
  RUNNER_TOKEN="$(printf 'r%.0s' $(seq 1 40))"
  RUN_AUTHORITY_TOKEN="$(printf 'a%.0s' $(seq 1 40))"
  BUDGET_TOKEN="$(printf 'b%.0s' $(seq 1 40))"
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic workflow-control-database \
    --from-literal=database-url="postgres://workflow_control:${DB_PASSWORD}@qualification-postgres:5432/workflow_control?sslmode=disable" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic workflow-runner-secrets \
    --from-literal=runner-bearer-token-sha256="$(printf '%s' "$RUNNER_TOKEN" | openssl dgst -sha256 -hex | awk '{print $NF}')" \
    --from-literal=runtime-delivery-bearer-token="$RUNNER_TOKEN" \
    --from-literal=budget-bearer-token="$BUDGET_TOKEN" \
    --from-literal=run-authority-bearer-token="$RUN_AUTHORITY_TOKEN" \
    --from-literal=run-authority-bearer-token-sha256="$(printf '%s' "$RUN_AUTHORITY_TOKEN" | openssl dgst -sha256 -hex | awk '{print $NF}')" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic workflow-control-secrets \
    --from-literal=authority-bearer-token-sha256="$(printf '%s' "$RUN_AUTHORITY_TOKEN" | openssl dgst -sha256 -hex | awk '{print $NF}')" \
    --from-literal=budget-bearer-token-sha256="$(printf '%s' "$BUDGET_TOKEN" | openssl dgst -sha256 -hex | awk '{print $NF}')" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic qualification-postgres \
    --from-literal=POSTGRES_USER=workflow_control --from-literal=POSTGRES_PASSWORD="$DB_PASSWORD" --from-literal=POSTGRES_DB=workflow_control >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" apply -f - >/dev/null <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: qualification-postgres
spec:
  replicas: 1
  selector: { matchLabels: { app: qualification-postgres } }
  template:
    metadata: { labels: { app: qualification-postgres } }
    spec:
      automountServiceAccountToken: false
      containers:
        - name: postgres
          image: ${POSTGRES_IMAGE}
          envFrom: [{ secretRef: { name: qualification-postgres } }]
          volumeMounts:
            - { name: data, mountPath: /var/lib/postgresql }
            - { name: run, mountPath: /var/run/postgresql }
          readinessProbe:
            exec: { command: ["pg_isready", "-U", "workflow_control", "-d", "workflow_control"] }
            periodSeconds: 2
            failureThreshold: 30
      volumes:
        - { name: data, emptyDir: {} }
        - { name: run, emptyDir: {} }
---
apiVersion: v1
kind: Service
metadata: { name: qualification-postgres }
spec:
  selector: { app: qualification-postgres }
  ports: [{ name: postgres, port: 5432, targetPort: 5432 }]
EOF
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status deployment/qualification-postgres --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: workflow-control-migrate
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  containers:
    - name: migrate
      image: "${OPENSLACK_WORKFLOW_CONTROL_IMAGE}@${OPENSLACK_WORKFLOW_CONTROL_DIGEST}"
      command: ["/migrate"]
      env:
        - name: DATABASE_URL
          valueFrom:
            secretKeyRef: { name: workflow-control-database, key: database-url }
        - { name: MIGRATION_SOURCE, value: /migrations }
EOF
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" wait --for=jsonpath='{.status.phase}'=Succeeded pod/workflow-control-migrate --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" delete pod workflow-control-migrate >/dev/null
  WC_BUILD="${OPENSLACK_WORKFLOW_CONTROL_DIGEST#sha256:}"
  cat >"$WORK_DIR/workflow-control-values.yaml" <<EOF
fullnameOverride: workflow-control
image:
  repository: "${OPENSLACK_WORKFLOW_CONTROL_IMAGE}"
  digest: "${OPENSLACK_WORKFLOW_CONTROL_DIGEST}"
runtime:
  serviceBuildSha: "${WC_BUILD}"
server:
  enabled: false
authority:
  enabled: true
  mode: new-record-canary-v1
  serviceBuildSha: "${WC_BUILD}"
  workspaceId: workspace.test
  callerId: workflow-runner-v2
  routingEpoch: "1"
  acceptNewRecords: true
budgetAuthority:
  enabled: true
  mode: local-qualification-v1
  serviceBuildSha: "${WC_BUILD}"
  workspaceId: workspace.test
  callerId: workflow-runner-budget
  routingEpoch: "1"
  policyHash: "${WC_BUILD}"
secrets:
  existingSecret: workflow-control-secrets
networkPolicy:
  egressPeers:
    - podSelector: { matchLabels: { app: qualification-postgres } }
EOF
  helm --kube-context "$KUBE_CONTEXT" upgrade --install workflow-control-qualification \
    "$REPO_ROOT/deploy/kubernetes/charts/workflow-control" \
    --namespace "$NAMESPACE" --values "$WORK_DIR/workflow-control-values.yaml" \
    --wait --timeout "${OPENSLACK_K8S_HELM_TIMEOUT:-5m}" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status deployment/workflow-control-authority --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status deployment/workflow-control-budget --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:workflow-control-authority:8082/proxy/health/ready" >/dev/null
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:workflow-control-budget:8085/proxy/health/ready" >/dev/null
  cat >"$WORK_DIR/workflow-runner-values.yaml" <<EOF
fullnameOverride: workflow-runner
image:
  repository: "${OPENSLACK_RUNNER_IMAGE}"
  digest: "${OPENSLACK_RUNNER_DIGEST}"
runtime:
  serviceBuildSha: "${RUNNER_BUILD}"
  bundleManifestSha256: "${OPENSLACK_RUNNER_BUNDLE_MANIFEST_SHA256}"
  runAuthorityBuildSha: "${WC_BUILD}"
  runtimeDeliveryOrigin: "http://workflow-runner.${NAMESPACE}.svc.cluster.local:8081"
  budgetOrigin: "http://workflow-control-budget.${NAMESPACE}.svc.cluster.local:8085"
  runAuthorityOrigin: "http://workflow-control-authority.${NAMESPACE}.svc.cluster.local:8082"
networkPolicy:
  egressPeers:
    - podSelector: { matchLabels: { app: qualification-postgres } }
    - podSelector: { matchLabels: { app.kubernetes.io/name: workflow-control, app.kubernetes.io/component: authority } }
    - podSelector: { matchLabels: { app.kubernetes.io/name: workflow-control, app.kubernetes.io/component: budget-authority } }
    - podSelector: { matchLabels: { app.kubernetes.io/name: workflow-runner, app.kubernetes.io/component: runner } }
EOF
  helm --kube-context "$KUBE_CONTEXT" upgrade --install "$RELEASE_NAME" \
    "$REPO_ROOT/deploy/kubernetes/charts/workflow-runner" \
    --namespace "$NAMESPACE" --values "$WORK_DIR/workflow-runner-values.yaml" \
    --wait --timeout "${OPENSLACK_K8S_HELM_TIMEOUT:-5m}" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status statefulset/"${RESOURCE_NAME}" --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}:8081/proxy/health/ready" >/dev/null
  PVC="$(kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" get pvc -l app.kubernetes.io/name=workflow-runner -o jsonpath='{.items[0].metadata.name}')"
  [[ -n "$PVC" ]] || fail "runner statefulset did not create a workspace PVC"
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" delete pod "${RESOURCE_NAME}-0" --wait=true >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status statefulset/"${RESOURCE_NAME}" --timeout=2m >/dev/null
  kubectl --context "$KUBE_CONTEXT" get --raw \
    "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}:8081/proxy/health/ready" >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" scale statefulset/"${RESOURCE_NAME}" --replicas=2 >/dev/null
  singleton_rejected="false"
  for _ in $(seq 1 60); do
    if kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" logs "${RESOURCE_NAME}-1" --tail=30 2>/dev/null |
      grep -q 'WORKSPACE_SINGLETON_UNAVAILABLE'; then
      singleton_rejected="true"
      break
    fi
    sleep 1
  done
  [[ "$singleton_rejected" == "true" ]] ||
    fail "second runner replica was not rejected by workspace singleton lock"
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" scale statefulset/"${RESOURCE_NAME}" --replicas=1 >/dev/null
  kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status statefulset/"${RESOURCE_NAME}" --timeout=2m >/dev/null
  printf 'workflow-runner Kubernetes startup/PVC/restart qualification passed in explicit context %s.\n' "$KUBE_CONTEXT"
  exit 0
fi

[[ "${OPENSLACK_ORGANIZATION_GRAPH_IMAGE:-}" =~ ^[^@[:space:]]+$ ]] ||
  fail "OPENSLACK_ORGANIZATION_GRAPH_IMAGE must be an image repository without @digest"
[[ "${OPENSLACK_ORGANIZATION_GRAPH_DIGEST:-}" =~ ^sha256:[0-9a-f]{64}$ ]] ||
  fail "OPENSLACK_ORGANIZATION_GRAPH_DIGEST must be sha256:<64 lowercase hex>"

readonly IMAGE_REPOSITORY="${OPENSLACK_ORGANIZATION_GRAPH_IMAGE}"
readonly IMAGE_DIGEST="${OPENSLACK_ORGANIZATION_GRAPH_DIGEST}"
readonly IMAGE_BUILD_SHA="${IMAGE_DIGEST#sha256:}"
RELEASE_NAME="organization-graph-qualification"
readonly RESOURCE_NAME="organization-graph"

DB_PASSWORD="$(openssl rand -hex 24)"
CURSOR_SECRET="$(openssl rand -hex 32)"
kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic organization-graph-database \
  --from-literal=database-url="postgres://organization_graph:${DB_PASSWORD}@qualification-postgres:5432/organization_graph?sslmode=disable" \
  >/dev/null
kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic organization-graph-secrets \
  --from-literal=query-cursor-secret="$CURSOR_SECRET" \
  >/dev/null
kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" create secret generic qualification-postgres \
  --from-literal=POSTGRES_USER=organization_graph \
  --from-literal=POSTGRES_PASSWORD="$DB_PASSWORD" \
  --from-literal=POSTGRES_DB=organization_graph \
  >/dev/null

kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" apply -f - >/dev/null <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: qualification-postgres
spec:
  replicas: 1
  selector:
    matchLabels:
      app: qualification-postgres
  template:
    metadata:
      labels:
        app: qualification-postgres
    spec:
      automountServiceAccountToken: false
      containers:
        - name: postgres
          image: ${POSTGRES_IMAGE}
          ports:
            - name: postgres
              containerPort: 5432
          envFrom:
            - secretRef:
                name: qualification-postgres
          volumeMounts:
            - name: data
              mountPath: /var/lib/postgresql
            - name: run
              mountPath: /var/run/postgresql
          readinessProbe:
            exec:
              command: ["pg_isready", "-U", "organization_graph", "-d", "organization_graph"]
            periodSeconds: 2
            failureThreshold: 30
      volumes:
        - name: data
          emptyDir: {}
        - name: run
          emptyDir: {}
---
apiVersion: v1
kind: Service
metadata:
  name: qualification-postgres
spec:
  selector:
    app: qualification-postgres
  ports:
    - name: postgres
      port: 5432
      targetPort: postgres
EOF
kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" rollout status deployment/qualification-postgres --timeout=2m >/dev/null

cat >"$WORK_DIR/organization-graph-values.yaml" <<EOF
fullnameOverride: organization-graph
replicaCount: 1
image:
  repository: "${IMAGE_REPOSITORY}"
  digest: "${IMAGE_DIGEST}"
runtime:
  serviceBuildSha: "${IMAGE_BUILD_SHA}"
networkPolicy:
  egressPeers:
    - podSelector:
        matchLabels:
          app: qualification-postgres
EOF

helm --kube-context "$KUBE_CONTEXT" upgrade --install "$RELEASE_NAME" \
  "$REPO_ROOT/deploy/kubernetes/charts/organization-graph" \
  --namespace "$NAMESPACE" \
  --values "$WORK_DIR/organization-graph-values.yaml" \
  --wait --timeout "${OPENSLACK_K8S_HELM_TIMEOUT:-5m}" >/dev/null

kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" \
  exec "deployment/${RESOURCE_NAME}" -- /container-healthcheck

kubectl --context "$KUBE_CONTEXT" get --raw \
  "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}:8080/proxy/health/ready" \
  >/dev/null
kubectl --context "$KUBE_CONTEXT" get --raw \
  "/api/v1/namespaces/${NAMESPACE}/services/http:${RESOURCE_NAME}:8080/proxy/metrics" |
  grep -q '^# HELP openslack_graph_' ||
  fail "organization-graph metrics were not exposed"

kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" \
  rollout restart "deployment/${RESOURCE_NAME}" >/dev/null
kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" \
  rollout status "deployment/${RESOURCE_NAME}" --timeout=2m >/dev/null
kubectl --context "$KUBE_CONTEXT" --namespace "$NAMESPACE" \
  exec "deployment/${RESOURCE_NAME}" -- /container-healthcheck

printf 'organization-graph Kubernetes qualification passed in explicit context %s.\n' "$KUBE_CONTEXT"
