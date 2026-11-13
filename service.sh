#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLAYGROUND_DIR="${ROOT_DIR}/playground"
DIST_BIN_DIR="${ROOT_DIR}/dist/bin"
RUN_DIR="${ROOT_DIR}/.run"
RUST_BINARY="${DIST_BIN_DIR}/ctx-cache-compressor"
PLAYGROUND_BINARY="${DIST_BIN_DIR}/ctx-cache-playground"
RUST_PID_FILE="${RUN_DIR}/rust.pid"
PLAYGROUND_PID_FILE="${RUN_DIR}/playground.pid"
RUST_LOG_FILE="${RUN_DIR}/rust.log"
PLAYGROUND_LOG_FILE="${RUN_DIR}/playground.log"
RUNTIME_STATE_FILE="${RUN_DIR}/runtime.env"
REQUIRED_BUN_VERSION="1.4.0"

usage() {
  cat <<'EOF'
Usage: ./service.sh <command> [options]

Commands:
  install             Initialize local config and install Bun dependencies
  build               Build the Rust service and compiled Playground binary
  build-rust          Build only the Rust service
  build-playground    Build only the Playground binary
  start               Start both local services in the background
  stop                Stop both local services
  restart             Restart both local services
  status              Show process and endpoint status
  logs [target] [-f]  Show logs for rust, playground, or all (default: all)
  check               Run Rust tests and the Playground build check
  help                Show this help

Examples:
  ./service.sh install
  ./service.sh build
  ./service.sh start
  ./service.sh logs all -f
EOF
}

fail() {
  echo "error: $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "missing required command: $1"
}

ensure_bun() {
  local current=""
  if command -v bun >/dev/null 2>&1; then
    current="$(bun --version)"
  fi

  if [[ "${current}" == "${REQUIRED_BUN_VERSION}" ]]; then
    return
  fi

  require_command curl
  echo "Installing Bun ${REQUIRED_BUN_VERSION} (current: ${current:-missing})..."
  curl -fsSL https://bun.com/install | bash -s "bun-v${REQUIRED_BUN_VERSION}"

  local bun_bin_dir="${BUN_INSTALL:-${HOME}/.bun}/bin"
  export PATH="${bun_bin_dir}:${PATH}"
  [[ "$(bun --version 2>/dev/null || true)" == "${REQUIRED_BUN_VERSION}" ]] \
    || fail "Bun ${REQUIRED_BUN_VERSION} installation did not become active"
}

initialize_files() {
  if [[ ! -f "${ROOT_DIR}/config.toml" ]]; then
    cp "${ROOT_DIR}/config.example.toml" "${ROOT_DIR}/config.toml"
    echo "created config.toml"
  fi

  if [[ ! -f "${ROOT_DIR}/.env.local" ]]; then
    cp "${ROOT_DIR}/.env.example" "${ROOT_DIR}/.env.local"
    echo "created .env.local; set COMPRESSION_API_KEY and CHAT_API_KEY independently"
  fi
}

install() {
  require_command cargo
  ensure_bun
  initialize_files
  (
    cd "${PLAYGROUND_DIR}"
    bun install --frozen-lockfile
  )
  echo "environment ready (Bun $(bun --version), $(cargo --version))"
}

build_rust() {
  require_command cargo
  mkdir -p "${DIST_BIN_DIR}"
  (
    cd "${ROOT_DIR}"
    cargo build --release --locked --bin ctx-cache-compressor
  )
  cp "${ROOT_DIR}/target/release/ctx-cache-compressor" "${RUST_BINARY}"
  echo "built ${RUST_BINARY}"
}

build_playground() {
  ensure_bun
  mkdir -p "${DIST_BIN_DIR}"
  (
    cd "${PLAYGROUND_DIR}"
    bun run build
  )
  echo "built ${PLAYGROUND_BINARY}"
}

build_all() {
  build_rust
  build_playground
}

load_local_env() {
  local env_file="${ENV_FILE:-${ROOT_DIR}/.env.local}"
  if [[ -f "${env_file}" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "${env_file}"
    set +a
  fi
}

rust_base_url() {
  if [[ -n "${RUST_BASE_URL:-}" ]]; then
    printf '%s' "${RUST_BASE_URL%/}"
    return
  fi

  local port="${CTX_CACHE_COMPRESSOR__SERVER__PORT:-}"
  local config_file="${CTX_CACHE_COMPRESSOR_CONFIG_FILE:-${ROOT_DIR}/config.toml}"
  if [[ -z "${port}" && -f "${config_file}" ]]; then
    port="$(awk '
      /^\[server\][[:space:]]*$/ { in_server = 1; next }
      /^\[/ { in_server = 0 }
      in_server && $1 == "port" { gsub(/[^0-9]/, "", $3); print $3; exit }
    ' "${config_file}")"
  fi
  printf 'http://127.0.0.1:%s' "${port:-8080}"
}

load_runtime_state() {
  RUNTIME_RUST_BASE_URL=""
  RUNTIME_PLAYGROUND_PORT=""
  if [[ -f "${RUNTIME_STATE_FILE}" ]]; then
    # shellcheck disable=SC1090
    source "${RUNTIME_STATE_FILE}"
  fi
}

persist_runtime_state() {
  local rust_url="$1"
  local playground_port="$2"
  {
    printf 'RUNTIME_RUST_BASE_URL=%q\n' "${rust_url}"
    printf 'RUNTIME_PLAYGROUND_PORT=%q\n' "${playground_port}"
  } >"${RUNTIME_STATE_FILE}"
}

pid_is_ours() {
  local pid="$1"
  local marker="$2"
  [[ "${pid}" =~ ^[0-9]+$ ]] || return 1
  kill -0 "${pid}" 2>/dev/null || return 1
  ps -p "${pid}" -o command= 2>/dev/null | grep -F "${marker}" >/dev/null 2>&1
}

read_live_pid() {
  local pid_file="$1"
  local marker="$2"
  [[ -f "${pid_file}" ]] || return 1
  local pid
  pid="$(<"${pid_file}")"
  pid_is_ours "${pid}" "${marker}" || return 1
  printf '%s' "${pid}"
}

start_process() {
  local label="$1"
  local binary="$2"
  local pid_file="$3"
  local log_file="$4"
  local marker="$5"

  local existing_pid=""
  existing_pid="$(read_live_pid "${pid_file}" "${marker}" || true)"
  if [[ -n "${existing_pid}" ]]; then
    echo "${label} already running (pid=${existing_pid})"
    return
  fi

  rm -f "${pid_file}"
  : >>"${log_file}"
  (
    cd "${ROOT_DIR}"
    nohup "${binary}" >>"${log_file}" 2>&1 &
    echo "$!" >"${pid_file}"
  )
  echo "starting ${label} (pid=$(<"${pid_file}"))"
}

wait_for_endpoint() {
  local label="$1"
  local url="$2"
  local pid_file="$3"
  local marker="$4"
  local log_file="$5"

  for _ in {1..60}; do
    if ! read_live_pid "${pid_file}" "${marker}" >/dev/null 2>&1; then
      echo "${label} exited before becoming ready. Recent log:" >&2
      tail -n 40 "${log_file}" >&2 || true
      return 1
    fi
    if curl -fsS "${url}" >/dev/null 2>&1 \
      && read_live_pid "${pid_file}" "${marker}" >/dev/null 2>&1; then
      echo "${label} ready: ${url}"
      return
    fi
    sleep 0.25
  done

  echo "${label} did not become ready: ${url}. Recent log:" >&2
  tail -n 40 "${log_file}" >&2 || true
  return 1
}

start_all() {
  [[ -x "${RUST_BINARY}" ]] || build_rust
  [[ -x "${PLAYGROUND_BINARY}" ]] || build_playground
  mkdir -p "${RUN_DIR}"
  load_local_env

  local rust_url
  rust_url="$(rust_base_url)"
  export RUST_BASE_URL="${rust_url}"
  export PLAYGROUND_HOST="${PLAYGROUND_HOST:-127.0.0.1}"
  export PLAYGROUND_PORT="${PLAYGROUND_PORT:-3000}"

  start_process "Rust service" "${RUST_BINARY}" "${RUST_PID_FILE}" "${RUST_LOG_FILE}" "ctx-cache-compressor"
  if ! wait_for_endpoint "Rust service" "${rust_url}/health" \
    "${RUST_PID_FILE}" "ctx-cache-compressor" "${RUST_LOG_FILE}"; then
    stop_one "Rust service" "${RUST_PID_FILE}" "ctx-cache-compressor"
    fail "Rust service failed to start"
  fi

  start_process "Playground" "${PLAYGROUND_BINARY}" "${PLAYGROUND_PID_FILE}" "${PLAYGROUND_LOG_FILE}" "ctx-cache-playground"
  if ! wait_for_endpoint "Playground" "http://127.0.0.1:${PLAYGROUND_PORT}/playground/health" \
    "${PLAYGROUND_PID_FILE}" "ctx-cache-playground" "${PLAYGROUND_LOG_FILE}"; then
    stop_one "Rust service" "${RUST_PID_FILE}" "ctx-cache-compressor"
    fail "Playground failed to start"
  fi

  persist_runtime_state "${rust_url}" "${PLAYGROUND_PORT}"
  echo "open http://127.0.0.1:${PLAYGROUND_PORT}/"
}

stop_one() {
  local label="$1"
  local pid_file="$2"
  local marker="$3"
  local pid=""
  pid="$(read_live_pid "${pid_file}" "${marker}" || true)"

  if [[ -z "${pid}" ]]; then
    rm -f "${pid_file}"
    echo "${label} is not running"
    return
  fi

  kill "${pid}"
  for _ in {1..40}; do
    if ! kill -0 "${pid}" 2>/dev/null; then
      rm -f "${pid_file}"
      echo "stopped ${label} (pid=${pid})"
      return
    fi
    sleep 0.25
  done

  kill -KILL "${pid}" 2>/dev/null || true
  rm -f "${pid_file}"
  echo "force-stopped ${label} (pid=${pid})"
}

stop_all() {
  stop_one "Playground" "${PLAYGROUND_PID_FILE}" "ctx-cache-playground"
  stop_one "Rust service" "${RUST_PID_FILE}" "ctx-cache-compressor"
  rm -f "${RUNTIME_STATE_FILE}"
}

show_one_status() {
  local label="$1"
  local pid_file="$2"
  local marker="$3"
  local url="$4"
  local pid=""
  pid="$(read_live_pid "${pid_file}" "${marker}" || true)"
  if [[ -z "${pid}" ]]; then
    echo "${label}: stopped"
    return
  fi

  if curl -fsS "${url}" >/dev/null 2>&1; then
    echo "${label}: running (pid=${pid}, healthy, ${url})"
  else
    echo "${label}: running (pid=${pid}, endpoint unavailable, ${url})"
  fi
}

show_status() {
  load_local_env
  load_runtime_state
  local rust_url="${RUNTIME_RUST_BASE_URL:-}"
  local playground_port="${RUNTIME_PLAYGROUND_PORT:-}"
  rust_url="${rust_url:-$(rust_base_url)}"
  playground_port="${playground_port:-${PLAYGROUND_PORT:-3000}}"
  show_one_status "Rust service" "${RUST_PID_FILE}" "ctx-cache-compressor" "${rust_url}/health"
  show_one_status "Playground" "${PLAYGROUND_PID_FILE}" "ctx-cache-playground" \
    "http://127.0.0.1:${playground_port}/playground/health"
}

show_logs() {
  local target="${1:-all}"
  local mode="${2:-}"
  local args=(-n 100)
  if [[ "${mode}" == "-f" || "${mode}" == "--follow" ]]; then
    args=(-n 100 -f)
  fi

  mkdir -p "${RUN_DIR}"
  touch "${RUST_LOG_FILE}" "${PLAYGROUND_LOG_FILE}"
  case "${target}" in
    rust) tail "${args[@]}" "${RUST_LOG_FILE}" ;;
    playground) tail "${args[@]}" "${PLAYGROUND_LOG_FILE}" ;;
    all) tail "${args[@]}" "${RUST_LOG_FILE}" "${PLAYGROUND_LOG_FILE}" ;;
    *) fail "logs target must be rust, playground, or all" ;;
  esac
}

check_all() {
  require_command cargo
  ensure_bun
  (
    cd "${ROOT_DIR}"
    cargo fmt --check
    cargo clippy --locked --all-targets --all-features -- -D warnings
    cargo test --locked
    cargo build --locked --bin ctx-cache-compressor
  )
  (
    cd "${PLAYGROUND_DIR}"
    bun run check
    bun run test
    bun run build
  )
}

command_name="${1:-help}"
shift || true

case "${command_name}" in
  install) install ;;
  build) build_all ;;
  build-rust) build_rust ;;
  build-playground) build_playground ;;
  start) start_all ;;
  stop) stop_all ;;
  restart) stop_all; start_all ;;
  status) show_status ;;
  logs) show_logs "${1:-all}" "${2:-}" ;;
  check) check_all ;;
  help|-h|--help) usage ;;
  *) usage; fail "unknown command: ${command_name}" ;;
esac
