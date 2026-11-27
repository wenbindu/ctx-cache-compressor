#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-quick}" in
  quick) go test -race ./... ;;
  load-1000|bench) go test ./internal/cache -run TestConcurrentSessions -bench . -benchmem ;;
  all) ./service.sh check; ./service.sh bench ;;
  *) echo 'Usage: scripts/test_suite.sh [quick|bench|all]' >&2; exit 2 ;;
esac
