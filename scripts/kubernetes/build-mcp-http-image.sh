#!/usr/bin/env bash

set -euo pipefail
IFS=$'\n\t'

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
readonly REPO_ROOT
readonly TAG="${1:-openslack-mcp-http:qualification}"

command -v docker >/dev/null 2>&1 || {
  printf 'docker is required\n' >&2
  exit 1
}
command -v git >/dev/null 2>&1 || {
  printf 'git is required to record the source revision\n' >&2
  exit 1
}

REVISION="$(git -C "$REPO_ROOT" rev-parse HEAD)"
if [[ -n "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=normal)" ]]; then
  REVISION="${REVISION}-dirty"
fi

# The Dockerfile builds workspace dist as root and delivers the unbundled dist
# layout. The runtime keeps per-module paths so bounded build-hash binding works.
docker build \
  -f "$REPO_ROOT/deploy/kubernetes/images/mcp-http/Dockerfile" \
  --label "org.openslack.mcp.build-revision=$REVISION" \
  -t "$TAG" "$REPO_ROOT"
printf 'mcp http image=%s\nsource_revision=%s\n' "$TAG" "$REVISION"
