#!/usr/bin/env bash
set -euo pipefail

# Build Spacefold Desk release artifacts for macOS (arm64):
#   1. Spacefold-Desk-arm64.zip        (full .app bundle preserving nested SpacefoldHost.app signature)
#   2. spacefold-app-bundle.tar.gz     (incremental ~700 KB Contents/Resources/app bundle)
#   3. latest-mac.json                 (SHA-256 verified update manifest for Spacefold Desk self-updater)
#
# Usage:
#   ./scripts/release-mac.sh [version] [--notes "Release notes"] [--repo owner/name] [--publish] [--no-bump]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

REPO="LuisTheAbysswalker/spacefold-desk"
RELEASE_NOTES=""
DO_PUBLISH="false"
NO_BUMP="false"
TARGET_VERSION=""

usage() {
  cat <<'EOF'
Usage: scripts/release-mac.sh [version] [options]

Arguments:
  version                Target semver (e.g. 0.2.0). If omitted, uses current package.json version.

Options:
  --notes "<text>"       Release notes written into latest-mac.json and GitHub Release body
  --repo <owner/repo>    GitHub repo slug (default: LuisTheAbysswalker/spacefold-desk)
  --publish              Create/update GitHub Release v<version> and upload artifacts via gh CLI
  --no-bump              Do not modify package.json version
  -h, --help             Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --notes)
      RELEASE_NOTES="${2:-}"
      shift 2
      ;;
    --repo)
      REPO="${2:-}"
      shift 2
      ;;
    --publish)
      DO_PUBLISH="true"
      shift
      ;;
    --no-bump)
      NO_BUMP="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "[release-mac] ERROR: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      if [ -z "${TARGET_VERSION}" ]; then
        TARGET_VERSION="$1"
        shift
      else
        echo "[release-mac] ERROR: Unexpected argument: $1" >&2
        exit 1
      fi
      ;;
  esac
done

if [ -n "${TARGET_VERSION}" ] && [ "${NO_BUMP}" = "false" ]; then
  if ! echo "${TARGET_VERSION}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
    echo "[release-mac] ERROR: Invalid semver version: ${TARGET_VERSION}" >&2
    exit 1
  fi
  node -e '
  const fs = require("node:fs");
  const pkgPath = process.argv[1];
  const nextVersion = process.argv[2];
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.version = nextVersion;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
  ' "${PROJECT_ROOT}/package.json" "${TARGET_VERSION}"
  echo "[release-mac] Updated package.json version -> ${TARGET_VERSION}"
fi

APP_VERSION="$(node -p "require('${PROJECT_ROOT}/package.json').version")"
TAG="v${APP_VERSION}"
OUT_DIR="${PROJECT_ROOT}/dist-releases/${TAG}"
APP_BUNDLE="${PROJECT_ROOT}/dist-app/Spacefold Desk.app"

echo "[release-mac] Building & packaging Spacefold Desk ${APP_VERSION}..."
(cd "${PROJECT_ROOT}" && pnpm run build && ./scripts/package-mac-app.sh --skip-build)

if [ ! -d "${APP_BUNDLE}" ]; then
  echo "[release-mac] ERROR: Missing packaged app at ${APP_BUNDLE}" >&2
  exit 1
fi

RUNTIME_FP_FILE="${APP_BUNDLE}/Contents/Resources/runtime-fingerprint.json"
if [ ! -f "${RUNTIME_FP_FILE}" ]; then
  echo "[release-mac] ERROR: Missing runtime-fingerprint.json in packaged app" >&2
  exit 1
fi
RUNTIME_FINGERPRINT="$(node -p "require('${RUNTIME_FP_FILE}').runtimeFingerprint")"

rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}"

FULL_ZIP_NAME="Spacefold-Desk-arm64.zip"
FULL_ZIP_PATH="${OUT_DIR}/${FULL_ZIP_NAME}"
PATCH_TAR_NAME="spacefold-app-bundle.tar.gz"
PATCH_TAR_PATH="${OUT_DIR}/${PATCH_TAR_NAME}"
MANIFEST_PATH="${OUT_DIR}/latest-mac.json"

echo "[release-mac] Creating lossless macOS zip (${FULL_ZIP_NAME}) via ditto..."
/usr/bin/ditto -c -k --sequesterRsrc --keepParent "${APP_BUNDLE}" "${FULL_ZIP_PATH}"

echo "[release-mac] Creating incremental app bundle (${PATCH_TAR_NAME})..."
COPYFILE_DISABLE=1 /usr/bin/tar -czf "${PATCH_TAR_PATH}" -C "${APP_BUNDLE}/Contents/Resources" app

FULL_SHA256="$(shasum -a 256 "${FULL_ZIP_PATH}" | awk '{print $1}')"
FULL_SIZE="$(stat -f%z "${FULL_ZIP_PATH}")"
PATCH_SHA256="$(shasum -a 256 "${PATCH_TAR_PATH}" | awk '{print $1}')"
PATCH_SIZE="$(stat -f%z "${PATCH_TAR_PATH}")"
PUBLISHED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

DOWNLOAD_BASE="https://github.com/${REPO}/releases/download/${TAG}"
RELEASES_URL="https://github.com/${REPO}/releases/tag/${TAG}"

node -e '
const fs = require("node:fs");
const [
  manifestPath,
  version,
  publishedAt,
  releaseNotes,
  runtimeFingerprint,
  releasesUrl,
  downloadBase,
  fullName,
  fullSha,
  fullSize,
  patchName,
  patchSha,
  patchSize,
] = process.argv.slice(1);

const manifest = {
  version,
  publishedAt,
  releaseNotes,
  runtimeFingerprint,
  releasesUrl,
  fullPackage: {
    url: `${downloadBase}/${fullName}`,
    sha256: fullSha,
    size: Number(fullSize),
    fileName: fullName,
  },
  appPatch: {
    url: `${downloadBase}/${patchName}`,
    sha256: patchSha,
    size: Number(patchSize),
    fileName: patchName,
  },
};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
' \
  "${MANIFEST_PATH}" \
  "${APP_VERSION}" \
  "${PUBLISHED_AT}" \
  "${RELEASE_NOTES}" \
  "${RUNTIME_FINGERPRINT}" \
  "${RELEASES_URL}" \
  "${DOWNLOAD_BASE}" \
  "${FULL_ZIP_NAME}" \
  "${FULL_SHA256}" \
  "${FULL_SIZE}" \
  "${PATCH_TAR_NAME}" \
  "${PATCH_SHA256}" \
  "${PATCH_SIZE}"

echo "[release-mac] Release artifacts ready in ${OUT_DIR}:"
echo "  Version:      ${APP_VERSION} (${TAG})"
echo "  Fingerprint:  ${RUNTIME_FINGERPRINT}"
echo "  Full bundle:  ${FULL_ZIP_NAME} ($(du -sh "${FULL_ZIP_PATH}" | awk '{print $1}'), sha256=${FULL_SHA256:0:12}...)"
echo "  App patch:    ${PATCH_TAR_NAME} ($(du -sh "${PATCH_TAR_PATH}" | awk '{print $1}'), sha256=${PATCH_SHA256:0:12}...)"
echo "  Manifest:     ${MANIFEST_PATH}"

if [ "${DO_PUBLISH}" = "true" ]; then
  if ! command -v gh >/dev/null 2>&1; then
    echo "[release-mac] ERROR: gh CLI not found. Install GitHub CLI or upload ${OUT_DIR}/* manually." >&2
    exit 1
  fi
  NOTES_BODY="${RELEASE_NOTES:-Spacefold Desk ${TAG} (macOS arm64)}"
  echo "[release-mac] Publishing ${TAG} to GitHub repo ${REPO}..."
  if gh release view "${TAG}" --repo "${REPO}" >/dev/null 2>&1; then
    gh release upload "${TAG}" \
      "${FULL_ZIP_PATH}" \
      "${PATCH_TAR_PATH}" \
      "${MANIFEST_PATH}" \
      --repo "${REPO}" \
      --clobber
    gh release edit "${TAG}" --repo "${REPO}" --notes "${NOTES_BODY}"
  else
    gh release create "${TAG}" \
      "${FULL_ZIP_PATH}" \
      "${PATCH_TAR_PATH}" \
      "${MANIFEST_PATH}" \
      --repo "${REPO}" \
      --title "Spacefold Desk ${TAG}" \
      --notes "${NOTES_BODY}"
  fi
  echo "[release-mac] Published release: ${RELEASES_URL}"
fi
