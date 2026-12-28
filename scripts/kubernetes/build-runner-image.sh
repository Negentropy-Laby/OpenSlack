#!/usr/bin/env bash

set -euo pipefail
IFS=$'\n\t'

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
readonly REPO_ROOT
# shellcheck source=scripts/kubernetes/lib.sh
source "${REPO_ROOT}/scripts/kubernetes/lib.sh"
readonly NODE_IMAGE="node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202"
readonly TAG="${1:-openslack-workflow-runner:qualification}"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/openslack-runner-image.XXXXXX")"
readonly WORK_DIR

cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || {
  printf 'docker is required\n' >&2
  exit 1
}
command -v bun >/dev/null 2>&1 || {
  printf 'bun is required to build the sealed runner bundle\n' >&2
  exit 1
}

TSC_BIN="$REPO_ROOT/node_modules/.bin/tsc"
if [[ ! -x "$TSC_BIN" ]]; then
  printf 'workspace TypeScript compiler is required at node_modules/.bin/tsc\n' >&2
  exit 1
fi
# Stage resolves workspace package exports to gitignored dist files. Force the
# referenced projects to compile from the current checkout before bundling, so
# a clean tree or stale incremental output cannot supply missing/old packages.
"$TSC_BIN" --build --force "$REPO_ROOT/packages/workflows/tsconfig.json"

readonly CONTEXT="$WORK_DIR/context"
mkdir -p "$CONTEXT"
cp "$REPO_ROOT/services/workflow-control/go.mod" "$REPO_ROOT/services/workflow-control/go.sum" "$CONTEXT/"
for entry in cmd internal authoritycontract budgetcontract runnerbindingcontract runnerprotocol; do
  cp -R "$REPO_ROOT/services/workflow-control/$entry" "$CONTEXT/$entry"
done
cp "$REPO_ROOT"/services/workflow-control/*.go "$CONTEXT/"

CONTAINER_ID="$(docker create "$NODE_IMAGE")"
docker cp "$CONTAINER_ID:/usr/local/bin/node" "$WORK_DIR/runner-node" >/dev/null
docker rm "$CONTAINER_ID" >/dev/null

(
  cd "$REPO_ROOT"
  bun scripts/qualification/workflow-runner-bundle.ts stage \
    --bundle-root "$CONTEXT/runner-bundle" \
    --node-executable "$WORK_DIR/runner-node"
)
MANIFEST_HASH="$(sha256_file "$CONTEXT/runner-bundle/workflow-runner-bundle.v1.json")"
docker build \
  -f "$REPO_ROOT/deploy/kubernetes/images/workflow-runner/Dockerfile" \
  --label "org.openslack.runner.bundle-manifest-sha256=$MANIFEST_HASH" \
  -t "$TAG" "$CONTEXT"
printf 'runner image=%s\nbundle_manifest_sha256=%s\n' "$TAG" "$MANIFEST_HASH"
