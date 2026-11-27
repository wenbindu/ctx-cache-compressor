#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"
DIST_DIR="${DIST_DIR:-$ROOT_DIR/dist}"
VERSION="$(sed -n 's/^const Version = "\([^"]*\)"/\1/p' internal/cache/http.go)"
[[ -n "$VERSION" ]] || { echo 'Cannot find release version' >&2; exit 1; }
export GOOS="${GOOS:-$(go env GOOS)}" GOARCH="${GOARCH:-$(go env GOARCH)}" CGO_ENABLED=0
PACKAGE_NAME="ctx-cache-compressor-${VERSION}-${GOOS}-${GOARCH}"
mkdir -p "$DIST_DIR"
STAGING="$(mktemp -d "$DIST_DIR/.package.XXXXXX")"
trap 'rm -rf "$STAGING"' EXIT
STAGE_DIR="$STAGING/$PACKAGE_NAME"
mkdir -p "$STAGE_DIR/bin" "$STAGE_DIR/providers" "$STAGE_DIR/deploy/config" "$STAGE_DIR/deploy/systemd" "$STAGE_DIR/docs" "$STAGE_DIR/scripts"
go build -mod=readonly -trimpath -ldflags='-s -w' -o "$STAGE_DIR/bin/ctx-cache-compressor" ./cmd/ctx-cache-compressor
cp README.md README.zh-CN.md LICENSE config.example.toml "$STAGE_DIR/"
cp providers/compression.example.json "$STAGE_DIR/providers/"
cp deploy/config/prod.toml "$STAGE_DIR/deploy/config/"
cp deploy/systemd/ctx-cache-compressor.service deploy/systemd/ctx-cache-compressor.env.example "$STAGE_DIR/deploy/systemd/"
cp docs/*.md docs/playground.png "$STAGE_DIR/docs/"
cp scripts/run_release.sh scripts/smoke.sh "$STAGE_DIR/scripts/"
printf 'ctx-cache-compressor %s\ntarget: %s/%s\nrun: COMPRESSION_API_KEY=... scripts/run_release.sh\n' "$VERSION" "$GOOS" "$GOARCH" > "$STAGE_DIR/MANIFEST.txt"
tar -czf "$DIST_DIR/$PACKAGE_NAME.tar.gz" -C "$STAGING" "$PACKAGE_NAME"
(cd "$DIST_DIR"; if command -v shasum >/dev/null; then shasum -a 256 "$PACKAGE_NAME.tar.gz" > "$PACKAGE_NAME.tar.gz.sha256"; else sha256sum "$PACKAGE_NAME.tar.gz" > "$PACKAGE_NAME.tar.gz.sha256"; fi)
printf '[ OK ] Package: %s/%s.tar.gz\n' "$DIST_DIR" "$PACKAGE_NAME"
