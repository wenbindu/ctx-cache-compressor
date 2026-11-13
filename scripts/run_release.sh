#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXE_SUFFIX=""
if [[ "${OS:-}" == "Windows_NT" ]]; then
  EXE_SUFFIX=".exe"
fi

BINARY="${BINARY:-${ROOT_DIR}/bin/ctx-cache-compressor${EXE_SUFFIX}}"
CONFIG_FILE="${CONFIG_FILE:-${ROOT_DIR}/deploy/config/prod.toml}"

if [[ ! -x "${BINARY}" ]]; then
  echo "release binary not found or not executable: ${BINARY}" >&2
  exit 1
fi

if [[ -f "${CONFIG_FILE}" ]]; then
  export CTX_CACHE_COMPRESSOR_CONFIG_FILE="${CONFIG_FILE}"
elif [[ -n "${CONFIG_FILE}" ]]; then
  echo "config file not found: ${CONFIG_FILE}" >&2
  exit 1
fi

echo "binary=${BINARY}"
echo "config=${CTX_CACHE_COMPRESSOR_CONFIG_FILE:-<built-in defaults>}"

exec "${BINARY}"
