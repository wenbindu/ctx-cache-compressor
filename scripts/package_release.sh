#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${DIST_DIR:-${ROOT_DIR}/dist}"
VERSION="$(awk -F '"' '/^version = / { print $2; exit }' "${ROOT_DIR}/Cargo.toml")"
HOST_TARGET="$(rustc -vV | sed -n 's/^host: //p')"
TARGET_TRIPLE="${TARGET:-${HOST_TARGET}}"
PACKAGE_NAME="ctx-cache-compressor-${VERSION}-${TARGET_TRIPLE}"
STAGE_DIR="${DIST_DIR}/${PACKAGE_NAME}"
ARCHIVE_PATH="${DIST_DIR}/${PACKAGE_NAME}.tar.gz"
TARGET_RELEASE_DIR="${ROOT_DIR}/target/${TARGET_TRIPLE}/release"

if [[ "${TARGET_TRIPLE}" == *"windows"* ]]; then
  EXE_SUFFIX=".exe"
else
  EXE_SUFFIX=""
fi

cargo build \
  --release \
  --locked \
  --target "${TARGET_TRIPLE}" \
  --manifest-path "${ROOT_DIR}/Cargo.toml" \
  --bin ctx-cache-compressor

mkdir -p "${DIST_DIR}"
rm -rf "${STAGE_DIR}"
mkdir -p \
  "${STAGE_DIR}/bin" \
  "${STAGE_DIR}/deploy/config" \
  "${STAGE_DIR}/deploy/systemd" \
  "${STAGE_DIR}/docs" \
  "${STAGE_DIR}/scripts"
mkdir -p "${STAGE_DIR}/adapters" "${STAGE_DIR}/providers"

cp "${TARGET_RELEASE_DIR}/ctx-cache-compressor${EXE_SUFFIX}" "${STAGE_DIR}/bin/"
cp "${ROOT_DIR}/README.md" "${STAGE_DIR}/"
cp "${ROOT_DIR}/README.zh-CN.md" "${STAGE_DIR}/"
cp "${ROOT_DIR}/LICENSE" "${STAGE_DIR}/"
cp "${ROOT_DIR}/adapters/openai.lua" "${ROOT_DIR}/adapters/anthropic.lua" "${STAGE_DIR}/adapters/"
cp "${ROOT_DIR}/providers/compression.example.json" "${STAGE_DIR}/providers/"
cp "${ROOT_DIR}/config.example.toml" "${STAGE_DIR}/"
cp "${ROOT_DIR}/deploy/config/prod.toml" "${STAGE_DIR}/deploy/config/"
cp "${ROOT_DIR}/deploy/systemd/ctx-cache-compressor.service" "${STAGE_DIR}/deploy/systemd/"
cp "${ROOT_DIR}/deploy/systemd/ctx-cache-compressor.env.example" "${STAGE_DIR}/deploy/systemd/"
cp "${ROOT_DIR}/docs/project-overview.md" "${STAGE_DIR}/docs/"
cp "${ROOT_DIR}/docs/project-overview.zh-CN.md" "${STAGE_DIR}/docs/"
cp "${ROOT_DIR}/docs/release.md" "${STAGE_DIR}/docs/"
cp "${ROOT_DIR}/docs/lua-adapters.md" "${STAGE_DIR}/docs/"
cp "${ROOT_DIR}/scripts/run_release.sh" "${STAGE_DIR}/scripts/"
cp "${ROOT_DIR}/scripts/smoke.sh" "${STAGE_DIR}/scripts/"

cat > "${STAGE_DIR}/MANIFEST.txt" <<EOF
ctx-cache-compressor ${VERSION}
target: ${TARGET_TRIPLE}
entrypoint: bin/ctx-cache-compressor${EXE_SUFFIX}
config: deploy/config/prod.toml
run: COMPRESSION_API_KEY=... scripts/run_release.sh
EOF

tar -czf "${ARCHIVE_PATH}" -C "${DIST_DIR}" "${PACKAGE_NAME}"

if command -v shasum >/dev/null 2>&1; then
  (cd "${DIST_DIR}" && shasum -a 256 "$(basename "${ARCHIVE_PATH}")" > "$(basename "${ARCHIVE_PATH}").sha256")
else
  (cd "${DIST_DIR}" && sha256sum "$(basename "${ARCHIVE_PATH}")" > "$(basename "${ARCHIVE_PATH}").sha256")
fi

echo "package=${ARCHIVE_PATH}"
