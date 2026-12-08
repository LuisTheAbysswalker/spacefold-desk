#!/usr/bin/env bash
set -euo pipefail

# Build open-source tailscaled & tailscale binaries for Spacefold Desk (macOS utun).
# Uses the local Go toolchain and tailscale.com module (v1.106.0 from local module cache).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${PROJECT_ROOT}/resources/bin"
TS_VERSION="${TAILSCALE_VERSION:-v1.106.0}"

if ! command -v go >/dev/null 2>&1; then
  echo "[build-tailscaled] ERROR: 'go' toolchain not found in PATH." >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"

GOMODCACHE="$(go env GOMODCACHE)"
CACHED_SRC="${GOMODCACHE}/tailscale.com@${TS_VERSION}"

if [ ! -d "${CACHED_SRC}" ]; then
  echo "[build-tailscaled] Module tailscale.com@${TS_VERSION} not in cache; downloading..."
  go mod download "tailscale.com@${TS_VERSION}"
fi

if [ ! -d "${CACHED_SRC}" ]; then
  echo "[build-tailscaled] ERROR: tailscale.com@${TS_VERSION} not found at ${CACHED_SRC}." >&2
  exit 1
fi

TMP_SRC="$(mktemp -d "${TMPDIR:-/tmp}/spacefold-ts-build.XXXXXX")"
cleanup() {
  rm -rf "${TMP_SRC}"
}
trap cleanup EXIT

# Copy cached module to a writable temp directory so Go can resolve module build cleanly
# without modifying the read-only GOMODCACHE.
cp -R "${CACHED_SRC}/." "${TMP_SRC}/"
chmod -R u+w "${TMP_SRC}"

SHORT_VER="${TS_VERSION#v}"
LONG_VER="${SHORT_VER}-spacefold"
LDFLAGS="-s -w -X tailscale.com/version.longStamp=${LONG_VER} -X tailscale.com/version.shortStamp=${SHORT_VER}"

echo "[build-tailscaled] Building tailscale.com@${TS_VERSION} with $(go version)..."
(
  cd "${TMP_SRC}"
  go build -trimpath -ldflags "${LDFLAGS}" -o "${OUT_DIR}/spacefold-tailscaled" ./cmd/tailscaled
  go build -trimpath -ldflags "${LDFLAGS}" -o "${OUT_DIR}/spacefold-tailscale" ./cmd/tailscale
)

chmod 755 "${OUT_DIR}/spacefold-tailscaled" "${OUT_DIR}/spacefold-tailscale"

echo "[build-tailscaled] Built successfully:"
echo "  - ${OUT_DIR}/spacefold-tailscaled"
echo "  - ${OUT_DIR}/spacefold-tailscale"
"${OUT_DIR}/spacefold-tailscaled" --version
"${OUT_DIR}/spacefold-tailscale" --version
