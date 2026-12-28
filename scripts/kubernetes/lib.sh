# Shared helpers for Kubernetes qualification scripts. This file is sourced.

sha256_file() {
  local file="$1"
  local output hash
  if command -v sha256sum >/dev/null 2>&1; then
    output="$(sha256sum -- "$file")" || return
    hash="${output%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    output="$(shasum -a 256 "$file")" || return
    hash="${output%% *}"
  elif command -v openssl >/dev/null 2>&1; then
    output="$(openssl dgst -sha256 "$file")" || return
    hash="${output##* }"
  else
    printf 'sha256sum, shasum, or openssl is required to hash %s\n' "$file" >&2
    return 127
  fi
  [[ "$hash" =~ ^[0-9a-f]{64}$ ]] || {
    printf 'sha256 helper returned an invalid digest for %s\n' "$file" >&2
    return 1
  }
  printf '%s\n' "$hash"
}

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
