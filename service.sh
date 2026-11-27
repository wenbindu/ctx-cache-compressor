#!/usr/bin/env bash
set -euo pipefail
umask 077

APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly APP_DIR
readonly CORE_HOST="127.0.0.1"
readonly CORE_PORT="8013"
readonly CORE_URL="http://${CORE_HOST}:${CORE_PORT}"
readonly RUN_DIR="${APP_DIR}/.run"
readonly CORE_BINARY="${APP_DIR}/dist/bin/ctx-cache-compressor"
readonly PLAYGROUND_BINARY="${APP_DIR}/dist/bin/ctx-cache-playground"
readonly CORE_PID_FILE="${RUN_DIR}/ctx-cache-compressor.pid"
readonly PLAYGROUND_PID_FILE="${RUN_DIR}/ctx-cache-playground.pid"
readonly CORE_LOG_FILE="${RUN_DIR}/ctx-cache-compressor.log"
readonly PLAYGROUND_LOG_FILE="${RUN_DIR}/ctx-cache-playground.log"
readonly LOCK_DIR="${RUN_DIR}/.service.lock"
BUN_BIN="${BUN_BIN:-bun}"
ACTION="${1:-start}"
[[ $# -eq 0 ]] || shift
FORCE=0

info() { printf '[INFO] %s\n' "$*"; }
ok() { printf '[ OK ] %s\n' "$*"; }
fail() { printf '[FAIL] %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<HELP
用法: ./service.sh [start|stop|restart|status|build|build-go|build-playground|install|check|bench|logs] [force]
默认 start；start force / restart 会停止本项目实例后重新启动。
Go API 固定地址: ${CORE_URL}
Playground 默认地址: http://127.0.0.1:3000 (PLAYGROUND_PORT 可配置)

  install          初始化缺失的配置文件并安装 Playground 依赖
  build            构建 Go 服务及独立 Playground
  check            Go 格式/vet/竞态测试/构建 + Playground 类型检查/测试/构建
  bench            运行五轮案例的本地性能基准
  logs [core|playground|all] [-f]  查看日志
  build 后执行 restart，即可运行新版本。
HELP
}
if [[ "${ACTION}" == "help" || "${ACTION}" == "--help" || "${ACTION}" == "-h" ]]; then usage; exit 0; fi
LOG_TARGET="all"; LOG_FOLLOW=""
if [[ "${ACTION}" == "logs" ]]; then
  LOG_TARGET="${1:-all}"; LOG_FOLLOW="${2:-}"
  [[ $# -le 2 ]] || fail "logs 参数过多。"
else
  for arg in "$@"; do case "${arg}" in force|--force|-f) FORCE=1;; *) fail "未知参数: ${arg}";; esac; done
fi
case "${ACTION}" in start|stop|restart|status|build|build-go|build-playground|install|check|bench|logs) ;; *) usage; fail "未知操作: ${ACTION}";; esac
if (( FORCE )) && [[ "${ACTION}" != "start" && "${ACTION}" != "restart" ]]; then fail "force 仅用于 start / restart。"; fi
require() { command -v "$1" >/dev/null 2>&1 || fail "缺少命令: $1，请安装后重试。"; }
valid_pid() { [[ "$1" =~ ^[1-9][0-9]*$ ]] && [[ "$1" != "1" ]]; }
alive() { valid_pid "$1" && kill -0 "$1" 2>/dev/null; }
read_pid() { if [[ -f "$1" ]]; then cat -- "$1"; fi; }
is_ours() {
  local pid="$1" binary="$2" command_line
  alive "${pid}" || return 1
  command_line="$(ps -p "${pid}" -o args= 2>/dev/null || true)"
  [[ "${command_line}" == "${binary}" || "${command_line}" == "${binary} "* ]]
}
load_environment() {
  local env_file="${ENV_FILE:-${APP_DIR}/.env.local}"
  if [[ -f "${env_file}" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "${env_file}"
    set +a
  fi
  # The service manager owns the API address even when an old config says 8080.
  export CTX_CACHE_COMPRESSOR__SERVER__HOST="${CORE_HOST}"
  export CTX_CACHE_COMPRESSOR__SERVER__PORT="${CORE_PORT}"
  export CORE_BASE_URL="${CORE_URL}"
  export PLAYGROUND_HOST="${PLAYGROUND_HOST:-127.0.0.1}"
  export PLAYGROUND_PORT="${PLAYGROUND_PORT:-3000}"
  [[ "${PLAYGROUND_PORT}" =~ ^[0-9]+$ ]] && (( PLAYGROUND_PORT>0 && PLAYGROUND_PORT<=65535 && PLAYGROUND_PORT!=CORE_PORT )) || fail "PLAYGROUND_PORT 无效，且不能与 8013 重复。"
}
ensure_bun() {
  require "${BUN_BIN}"
  export PATH="$(dirname "$(command -v "${BUN_BIN}")"):${PATH}"
  local version major minor
  version="$("${BUN_BIN}" --version)"; major="${version%%.*}"; minor="${version#*.}"; minor="${minor%%.*}"
  if (( major<1 || (major==1 && minor<4) )); then fail "需要 Bun >=1.4，当前为 ${version}。请升级 Bun，或通过 BUN_BIN 指定兼容版本。"; fi
}
build_go() {
  require go
  local output
  mkdir -p "${APP_DIR}/dist/bin"
  output="$(mktemp "${APP_DIR}/dist/bin/.compressor-build.XXXXXX")"
  info "构建 Go API（$(go version)）..."
  if go build -mod=readonly -trimpath -o "${output}" ./cmd/ctx-cache-compressor; then chmod 700 "${output}"; mv -f "${output}" "${CORE_BINARY}"; else rm -f "${output}"; fail "Go 构建失败，旧二进制保持不变。"; fi
  ok "Go 构建完成: ${CORE_BINARY}"
}
build_playground() { ensure_bun; info "构建 Playground（Bun $("${BUN_BIN}" --version)）..."; (cd "${APP_DIR}/playground"; "${BUN_BIN}" run build); ok "Playground 构建完成: ${PLAYGROUND_BINARY}"; }
stop_one() {
  local label="$1" binary="$2" file="$3" pid attempt
  pid="$(read_pid "${file}")"
  if ! alive "${pid}"; then rm -f "${file}"; info "${label} 已停止。"; return; fi
  if ! is_ours "${pid}" "${binary}"; then info "${label} 的旧 PID=${pid} 属于其他进程，仅清理 PID 文件。"; rm -f "${file}"; return; fi
  info "停止 ${label}，PID=${pid} ..."; kill -TERM "${pid}"
  for ((attempt=0;attempt<60;attempt++)); do if ! alive "${pid}"; then rm -f "${file}"; ok "${label} 已停止。"; return; fi; sleep 0.2; done
  if is_ours "${pid}" "${binary}"; then info "${label} 退出超时，强制结束 PID=${pid}。"; kill -KILL "${pid}"; fi
  for ((attempt=0;attempt<20;attempt++)); do if ! alive "${pid}"; then rm -f "${file}"; return; fi; sleep 0.1; done
  fail "PID=${pid} 尚未退出，未启动新实例。"
}
start_one() {
  local label="$1" binary="$2" file="$3" log="$4" url="$5" port="$6" pid attempt listeners
  pid="$(read_pid "${file}")"
  if is_ours "${pid}" "${binary}"; then
    curl --noproxy '*' -fsS --max-time 2 "${url}" >/dev/null || fail "${label} 进程存在但健康检查失败，请查看 ${log} 或执行 restart。"
    ok "${label} 已运行，PID=${pid}，${url}"; return
  fi
  listeners="$(lsof -nP -t -iTCP:"${port}" -sTCP:LISTEN 2>/dev/null || true)"
  [[ -z "${listeners}" ]] || fail "端口 ${port} 已被占用（PID: ${listeners}）。未停止未登记的进程；请先核实该进程。"
  rm -f "${file}"
  info "启动 ${label}，端口=${port} ..."
  # Separate OS session: closing a terminal/automation process group must not
  # terminate a successfully started service. Keep its real PID for stop/status.
  require python3
  pid="$(python3 "${APP_DIR}/scripts/launch_service.py" "${binary}" "${log}")"
  printf '%s\n' "${pid}" > "${file}"
  for ((attempt=0;attempt<60;attempt++)); do
    if ! alive "${pid}"; then rm -f "${file}"; tail -n 20 "${log}" >&2; fail "${label} 启动失败，日志: ${log}"; fi
    if curl --noproxy '*' -fsS --max-time 1 "${url}" >/dev/null 2>&1 && is_ours "${pid}" "${binary}"; then
      ok "${label} 已就绪，PID=${pid}"; info "健康检查: ${url}"; info "PID 文件: ${file}"; info "日志文件: ${log}"; return
    fi
    sleep 0.2
  done
  stop_one "${label}" "${binary}" "${file}"
  tail -n 20 "${log}" >&2
  fail "${label} 健康检查超时。"
}
stop_all() { stop_one Playground "${PLAYGROUND_BINARY}" "${PLAYGROUND_PID_FILE}"; stop_one 'Go API' "${CORE_BINARY}" "${CORE_PID_FILE}"; }
show_one() {
  local label="$1" binary="$2" file="$3" log="$4" url="$5" pid
  pid="$(read_pid "${file}")"
  if is_ours "${pid}" "${binary}"; then
    if curl --noproxy '*' -fsS --max-time 2 "${url}" >/dev/null 2>&1; then ok "${label} 运行正常，PID=${pid}，${url}"; else info "${label} 运行中但健康检查失败，PID=${pid}。"; fi
  else info "${label} 未运行。"; fi
  info "PID: ${file}"; info "日志: ${log}"
}
cd "${APP_DIR}"
mkdir -p "${RUN_DIR}"
# Serialize mutations, but let status and logs remain usable during builds.
case "${ACTION}" in status|logs|bench) ;; *)
  if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
    lock_pid="$(read_pid "${LOCK_DIR}/pid")"
    if valid_pid "${lock_pid}" && ! alive "${lock_pid}"; then rm -f "${LOCK_DIR}/pid"; rmdir "${LOCK_DIR}" || fail "无法清理旧锁。"; mkdir "${LOCK_DIR}" || fail "另一个服务操作正在执行。"; else fail "另一个服务操作正在执行；锁目录: ${LOCK_DIR}"; fi
  fi
  printf '%s\n' "$$" > "${LOCK_DIR}/pid"
  cleanup() { rm -f "${LOCK_DIR}/pid"; rmdir "${LOCK_DIR}" 2>/dev/null || true; }
  trap cleanup EXIT; trap 'exit 130' INT; trap 'exit 143' TERM
;; esac
load_environment
case "${ACTION}" in
  install)
    require go; ensure_bun
    for name in config.toml .env.local; do
      if [[ -f "${name}" ]]; then info "保留已有 ${name}"; elif [[ "${name}" == config.toml ]]; then cp config.example.toml "${name}"; else cp .env.example "${name}"; fi
    done
    (cd playground; "${BUN_BIN}" install --frozen-lockfile)
    ok "依赖已就绪。请在 .env.local 设置 COMPRESSION_API_KEY / CHAT_API_KEY，然后执行 ./service.sh build && ./service.sh start。"
    ;;
  build) build_go; build_playground ;;
  build-go) build_go ;;
  build-playground) build_playground ;;
  start|restart)
    require curl; require lsof
    if [[ "${ACTION}" == restart ]] || (( FORCE )); then stop_all; fi
    [[ -x "${CORE_BINARY}" ]] || build_go
    [[ -x "${PLAYGROUND_BINARY}" ]] || build_playground
    start_one 'Go API' "${CORE_BINARY}" "${CORE_PID_FILE}" "${CORE_LOG_FILE}" "${CORE_URL}/health" "${CORE_PORT}"
    start_one Playground "${PLAYGROUND_BINARY}" "${PLAYGROUND_PID_FILE}" "${PLAYGROUND_LOG_FILE}" "http://${PLAYGROUND_HOST}:${PLAYGROUND_PORT}/playground/health" "${PLAYGROUND_PORT}"
    ok "访问 Playground: http://${PLAYGROUND_HOST}:${PLAYGROUND_PORT}/"
    ok "Context Diff 演示: http://${PLAYGROUND_HOST}:${PLAYGROUND_PORT}/diff"
    info '差分示例: 载入示例 → 查看变化对照 / 本轮 JSON → 校验回放。不调用模型。'
    info '压缩演示: 载入示例 → 查看各轮提示词/变量 → 点击压缩。'
    ;;
  stop) stop_all ;;
  status)
    require curl
    show_one 'Go API' "${CORE_BINARY}" "${CORE_PID_FILE}" "${CORE_LOG_FILE}" "${CORE_URL}/health"
    show_one Playground "${PLAYGROUND_BINARY}" "${PLAYGROUND_PID_FILE}" "${PLAYGROUND_LOG_FILE}" "http://${PLAYGROUND_HOST}:${PLAYGROUND_PORT}/playground/health"
    ;;
  check)
    require go; ensure_bun
    info '检查 Go 格式、静态分析、竞态测试...'
    [[ -z "$(gofmt -l cmd internal)" ]] || fail '请先运行 gofmt -w cmd internal。'
    go vet ./...; go test -race ./...; build_go
    info '检查 Playground 类型、流式聊天与压缩集成测试...'
    (cd playground; "${BUN_BIN}" run check; "${BUN_BIN}" run test); build_playground
    ok '所有检查通过。'
    ;;
  bench) require go; info '本地五轮基准（不调用外部模型，不能代表真实 LLM 延迟）'; go test ./internal/cache -run TestFiveTurns -v -bench . -benchmem ;;
  logs)
    case "${LOG_TARGET}" in core) files=("${CORE_LOG_FILE}");; playground) files=("${PLAYGROUND_LOG_FILE}");; all) files=("${CORE_LOG_FILE}" "${PLAYGROUND_LOG_FILE}");; *) fail 'logs 目标应为 core / playground / all';; esac
    touch "${files[@]}"; args=(-n 80); if [[ "${LOG_FOLLOW}" == -f ]]; then args+=(-f); elif [[ -n "${LOG_FOLLOW}" ]]; then fail '未知 logs 参数'; fi
    tail "${args[@]}" "${files[@]}"
    ;;
esac
