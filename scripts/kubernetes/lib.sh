# Shared helpers for Kubernetes qualification scripts. This file is sourced.

# Consume kubectl's complete stdout into a temporary file before matching.
# Using `kubectl ... | grep -q` under pipefail lets grep close the pipe on its
# first match and turns a successful, large response into SIGPIPE/141.
kubectl_output_matches() {
  local pattern="$1"
  local work_dir="$2"
  shift 2
  local capture
  capture="$(mktemp "${work_dir}/kubectl-capture.XXXXXX")" || return 1
  local status=0
  kubectl "$@" >"${capture}" || status=$?
  if [[ "$status" -ne 0 ]]; then
    rm -f -- "${capture}"
    return "$status"
  fi
  local matched=0
  grep -qE -- "$pattern" "${capture}" || matched=$?
  rm -f -- "${capture}"
  return "$matched"
}
