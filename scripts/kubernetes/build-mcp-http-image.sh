#!/usr/bin/env bash

set -euo pipefail
IFS=$'\n\t'

readonly REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
readonly TAG="${1:-openslack-mcp-http:qualification}"
readonly WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/openslack-mcp-http-image.XXXXXX")"

cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || {
  printf 'docker is required\n' >&2
  exit 1
}
command -v bun >/dev/null 2>&1 || {
  printf 'bun is required to build the MCP HTTP bundle\n' >&2
  exit 1
}

readonly HASH_DIR="$WORK_DIR/hash"
mkdir -p "$HASH_DIR"
# Compute the label from the same frozen-source Bun build. The Dockerfile
# independently builds the self-contained bundle from the repository root.
bun build \
  "$REPO_ROOT/apps/mcp/src/http-main.ts" \
  --target=node \
  --format=esm \
  --packages=bundle \
  --outfile="$HASH_DIR/http-main.mjs" >/dev/null

BUNDLE_SHA256="$(shasum -a 256 "$HASH_DIR/http-main.mjs" | awk '{print $1}')"
docker build \
  -f "$REPO_ROOT/deploy/kubernetes/images/mcp-http/Dockerfile" \
  --label "org.openslack.mcp.http-bundle-sha256=$BUNDLE_SHA256" \
  -t "$TAG" "$REPO_ROOT"
printf 'mcp http image=%s\nbundle_sha256=%s\n' "$TAG" "$BUNDLE_SHA256"
