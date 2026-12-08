#!/usr/bin/env bash
set -euo pipefail

# Losslessly encapsulate a signed macOS RustDesk.app bundle as Spacefold Desk's
# embedded headless host runtime (`resources/runtime/SpacefoldHost.app`).
#
# Uses `ditto` without mutating any file inside the bundle so the original Apple
# Developer ID notarized signature, LSUIElement=1, and macOS TCC Screen Recording
# / Accessibility continuity are preserved intact.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUNTIME_DIR="${PROJECT_ROOT}/resources/runtime"
DEST_APP="${RUNTIME_DIR}/SpacefoldHost.app"
SOURCE_APP="${RUSTDESK_APP_PATH:-/Applications/RustDesk.app}"
REMOTEDESK_REPO="${REMOTEDESK_REPO:-$(cd "${PROJECT_ROOT}/.." && pwd)/remotedesk}"

usage() {
  cat <<'EOF'
Usage: scripts/prepare-rustdesk-runtime.sh [options]

Options:
  --source <path>   Path to signed RustDesk.app bundle (default: /Applications/RustDesk.app)
  --from-source     Print build instructions for compiling RustDesk.app from a local remotedesk checkout
  -h, --help        Show this help message

Environment:
  RUSTDESK_APP_PATH Override default source RustDesk.app path
  REMOTEDESK_REPO   Override local remotedesk repository path (default: ../remotedesk)
EOF
}

print_from_source_guide() {
  cat <<EOF
[prepare-rustdesk-runtime] Building SpacefoldHost.app from source (${REMOTEDESK_REPO}):

  1. Ensure Rust (stable + aarch64-apple-darwin), Flutter (macOS desktop), CocoaPods,
     and vcpkg / ffmpeg / libyuv dependencies are installed.
  2. Build the Rust core & Flutter macOS Release bundle inside ${REMOTEDESK_REPO}:
       cd "${REMOTEDESK_REPO}"
       cargo build --release --features flutter,flutter_texture_render
       cd flutter
       flutter build macos --release
  3. (Recommended) Sign the produced bundle with your Developer ID certificate so macOS
     preserves Screen Recording & Accessibility TCC grants across updates:
       codesign --deep --force --options runtime --sign "Developer ID Application: <Your Team>" \\
         "${REMOTEDESK_REPO}/flutter/build/macos/Build/Products/Release/RustDesk.app"
  4. Encapsulate the compiled bundle into Spacefold Desk:
       scripts/prepare-rustdesk-runtime.sh --source "${REMOTEDESK_REPO}/flutter/build/macos/Build/Products/Release/RustDesk.app"
EOF

  local built_candidate="${REMOTEDESK_REPO}/flutter/build/macos/Build/Products/Release/RustDesk.app"
  if [ -d "${built_candidate}" ]; then
    echo ""
    echo "[prepare-rustdesk-runtime] Detected existing source build at:"
    echo "  ${built_candidate}"
    echo "Run with --source \"${built_candidate}\" to package it."
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --from-source)
      print_from_source_guide
      exit 0
      ;;
    --source)
      if [ "$#" -lt 2 ]; then
        echo "[prepare-rustdesk-runtime] ERROR: --source requires a path argument." >&2
        exit 1
      fi
      SOURCE_APP="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[prepare-rustdesk-runtime] ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ ! -d "${SOURCE_APP}" ]; then
  echo "[prepare-rustdesk-runtime] ERROR: Source bundle not found: ${SOURCE_APP}" >&2
  echo "Install official RustDesk.app or pass --source <path> / --from-source for instructions." >&2
  exit 1
fi

if [ ! -x "${SOURCE_APP}/Contents/MacOS/RustDesk" ] || [ ! -x "${SOURCE_APP}/Contents/MacOS/service" ]; then
  echo "[prepare-rustdesk-runtime] ERROR: Invalid RustDesk bundle (missing Contents/MacOS/RustDesk or service): ${SOURCE_APP}" >&2
  exit 1
fi

if [ ! -f "${SOURCE_APP}/Contents/Info.plist" ]; then
  echo "[prepare-rustdesk-runtime] ERROR: Missing Contents/Info.plist in ${SOURCE_APP}" >&2
  exit 1
fi

LSUI_VAL="$(/usr/libexec/PlistBuddy -c "Print :LSUIElement" "${SOURCE_APP}/Contents/Info.plist" 2>/dev/null || echo "")"
if [ "${LSUI_VAL}" != "1" ] && [ "${LSUI_VAL}" != "true" ]; then
  echo "[prepare-rustdesk-runtime] WARNING: LSUIElement is '${LSUI_VAL}' (expected '1'); continuing without mutating bundle signature." >&2
fi

mkdir -p "${RUNTIME_DIR}"
STAGE_APP="${RUNTIME_DIR}/.SpacefoldHost.app.staging.$$"
cleanup() {
  rm -rf "${STAGE_APP}"
}
trap cleanup EXIT

echo "[prepare-rustdesk-runtime] Copying ${SOURCE_APP} -> ${DEST_APP} via ditto..."
rm -rf "${STAGE_APP}"
ditto "${SOURCE_APP}" "${STAGE_APP}"

echo "[prepare-rustdesk-runtime] Verifying code signature (codesign --verify --deep)..."
codesign --verify --deep "${STAGE_APP}"

rm -rf "${DEST_APP}"
mv "${STAGE_APP}" "${DEST_APP}"

# Re-verify final destination path
codesign --verify --deep "${DEST_APP}"

BUNDLE_ID="$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "${DEST_APP}/Contents/Info.plist" 2>/dev/null || echo "unknown")"
BUNDLE_VER="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "${DEST_APP}/Contents/Info.plist" 2>/dev/null || echo "unknown")"
BUNDLE_SIZE="$(du -sh "${DEST_APP}" | awk '{print $1}')"

echo "[prepare-rustdesk-runtime] Ready:"
echo "  Path:        ${DEST_APP}"
echo "  Identifier:  ${BUNDLE_ID}"
echo "  Version:     ${BUNDLE_VER}"
echo "  LSUIElement: ${LSUI_VAL:-unset}"
echo "  Size:        ${BUNDLE_SIZE}"
echo "  Signature:   VALID (codesign --verify --deep passed)"
