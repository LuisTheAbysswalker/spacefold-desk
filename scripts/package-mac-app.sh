#!/usr/bin/env bash
set -euo pipefail

# Assemble a standalone, double-clickable macOS `.app` bundle (`dist-app/Spacefold Desk.app`)
# from the installed Electron.app runtime, compiled main/preload/renderer bundles,
# embedded Tailscale utun daemon binaries, and signed SpacefoldHost.app core.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

APP_NAME="Spacefold Desk"
BUNDLE_ID="com.spacefold.desk"
ELECTRON_APP="${PROJECT_ROOT}/node_modules/electron/dist/Electron.app"
OUT_DIR="${PROJECT_ROOT}/dist-app"
OUT_APP="${OUT_DIR}/${APP_NAME}.app"

RUN_BUILD="auto"

usage() {
  cat <<'EOF'
Usage: scripts/package-mac-app.sh [options]

Options:
  --build        Run `pnpm run build` before packaging
  --skip-build   Use existing dist-electron/ and dist-renderer/ outputs without building
  -h, --help     Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --build)
      RUN_BUILD="always"
      shift
      ;;
    --skip-build)
      RUN_BUILD="never"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[package-mac-app] ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ ! -d "${ELECTRON_APP}" ]; then
  echo "[package-mac-app] ERROR: Electron.app not found at ${ELECTRON_APP}. Run 'pnpm install' first." >&2
  exit 1
fi

if [ "${RUN_BUILD}" = "always" ] || {
  [ "${RUN_BUILD}" = "auto" ] && {
    [ ! -f "${PROJECT_ROOT}/dist-electron/main.cjs" ] ||
    [ ! -f "${PROJECT_ROOT}/dist-electron/preload.cjs" ] ||
    [ ! -f "${PROJECT_ROOT}/dist-renderer/index.html" ]
  };
}; then
  echo "[package-mac-app] Building main, preload, and renderer bundles..."
  (cd "${PROJECT_ROOT}" && pnpm run build)
fi

for required_file in \
  "${PROJECT_ROOT}/dist-electron/main.cjs" \
  "${PROJECT_ROOT}/dist-electron/preload.cjs" \
  "${PROJECT_ROOT}/dist-renderer/index.html" \
  "${PROJECT_ROOT}/scripts/pty_helper.py" \
  "${PROJECT_ROOT}/scripts/maintenance-mcp-bridge.mjs"; do
  if [ ! -f "${required_file}" ]; then
    echo "[package-mac-app] ERROR: Missing required build artifact: ${required_file}" >&2
    exit 1
  fi
done

if [ ! -x "${PROJECT_ROOT}/resources/bin/spacefold-tailscaled" ]; then
  echo "[package-mac-app] ERROR: Missing spacefold-tailscaled binary in resources/bin/. Run 'scripts/build-tailscaled.sh' first." >&2
  exit 1
fi

if [ ! -d "${PROJECT_ROOT}/resources/runtime/SpacefoldHost.app" ]; then
  echo "[package-mac-app] ERROR: Missing resources/runtime/SpacefoldHost.app. Run 'scripts/prepare-rustdesk-runtime.sh' first." >&2
  exit 1
fi

if [ ! -f "${PROJECT_ROOT}/resources/icons/SpacefoldDesk.icns" ] || \
   [ ! -f "${PROJECT_ROOT}/resources/icons/app-icon.png" ] || \
   [ ! -f "${PROJECT_ROOT}/resources/icons/trayTemplate.png" ] || \
   [ ! -f "${PROJECT_ROOT}/resources/icons/trayTemplate@2x.png" ]; then
  echo "[package-mac-app] ERROR: Missing macOS app/tray icons in resources/icons/." >&2
  exit 1
fi

APP_VERSION="$(node -p "require('${PROJECT_ROOT}/package.json').version || '0.1.0'")"

mkdir -p "${OUT_DIR}"
STAGE_APP="${OUT_DIR}/.${APP_NAME}.app.staging.$$"
cleanup() {
  rm -rf "${STAGE_APP}"
}
trap cleanup EXIT

echo "[package-mac-app] Copying Electron.app base bundle via ditto..."
rm -rf "${STAGE_APP}"
ditto "${ELECTRON_APP}" "${STAGE_APP}"

RESOURCES_DIR="${STAGE_APP}/Contents/Resources"
APP_BUNDLE_DIR="${RESOURCES_DIR}/app"

# Remove Electron's default app & default Electron icon so Finder/Dock use Spacefold Desk's authentic icon
rm -f "${RESOURCES_DIR}/default_app.asar" "${RESOURCES_DIR}/electron.icns"
rm -rf "${APP_BUNDLE_DIR}"
mkdir -p "${APP_BUNDLE_DIR}" "${RESOURCES_DIR}/scripts" "${RESOURCES_DIR}/bin" "${RESOURCES_DIR}/runtime" "${RESOURCES_DIR}/icons"

echo "[package-mac-app] Copying compiled app bundles, app icons, and runtime helpers..."
ditto "${PROJECT_ROOT}/dist-electron" "${APP_BUNDLE_DIR}/dist-electron"
ditto "${PROJECT_ROOT}/dist-renderer" "${APP_BUNDLE_DIR}/dist-renderer"
# Strip renderer source maps from the production .app bundle (~2.4MB saved)
find "${APP_BUNDLE_DIR}/dist-renderer" -type f -name '*.map' -delete
ditto "${PROJECT_ROOT}/resources/icons/SpacefoldDesk.icns" "${RESOURCES_DIR}/SpacefoldDesk.icns"
ditto "${PROJECT_ROOT}/resources/icons/app-icon.png" "${RESOURCES_DIR}/icons/app-icon.png"
ditto "${PROJECT_ROOT}/resources/icons/trayTemplate.png" "${RESOURCES_DIR}/icons/trayTemplate.png"
ditto "${PROJECT_ROOT}/resources/icons/trayTemplate@2x.png" "${RESOURCES_DIR}/icons/trayTemplate@2x.png"
ditto "${PROJECT_ROOT}/scripts/pty_helper.py" "${RESOURCES_DIR}/scripts/pty_helper.py"
chmod 755 "${RESOURCES_DIR}/scripts/pty_helper.py"
ditto "${PROJECT_ROOT}/scripts/maintenance-mcp-bridge.mjs" "${RESOURCES_DIR}/scripts/maintenance-mcp-bridge.mjs"
chmod 755 "${RESOURCES_DIR}/scripts/maintenance-mcp-bridge.mjs"

# Minimal production manifest for Electron boot
node -e '
const fs = require("node:fs");
const src = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const minimal = {
  name: src.name || "spacefold-desk",
  productName: "Spacefold Desk",
  version: src.version || "0.1.0",
  private: true,
  description: src.description || "Spacefold Desk",
  main: "dist-electron/main.cjs",
};
fs.writeFileSync(process.argv[2], JSON.stringify(minimal, null, 2) + "\n", "utf8");
' "${PROJECT_ROOT}/package.json" "${APP_BUNDLE_DIR}/package.json"

echo "[package-mac-app] Embedding Tailscale daemon binary and signed SpacefoldHost.app..."
ditto "${PROJECT_ROOT}/resources/bin/spacefold-tailscaled" "${RESOURCES_DIR}/bin/spacefold-tailscaled"
chmod 755 "${RESOURCES_DIR}/bin/spacefold-tailscaled"

# Lossless ditto preserves SpacefoldHost.app's Apple Developer ID notarized signature
ditto "${PROJECT_ROOT}/resources/runtime/SpacefoldHost.app" "${RESOURCES_DIR}/runtime/SpacefoldHost.app"

# Compute deterministic runtime fingerprint so desktop self-updater knows when a ~700 KB
# incremental app-bundle hot-patch is safe vs when a full .zip bundle upgrade is required.
RUNTIME_FINGERPRINT="$(node -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
const electronPkg = JSON.parse(fs.readFileSync(path.join(root, "node_modules/electron/package.json"), "utf8"));
const hash = crypto.createHash("sha256");
hash.update(`electron:${electronPkg.version || ""}\n`);
const hashFile = (label, filePath) => {
  if (!fs.existsSync(filePath)) return;
  const fh = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  hash.update(`${label}:${fh}\n`);
};
hashFile("tailscaled", path.join(root, "resources/bin/spacefold-tailscaled"));
hashFile("pty_helper", path.join(root, "scripts/pty_helper.py"));
hashFile("maintenance_mcp_bridge", path.join(root, "scripts/maintenance-mcp-bridge.mjs"));
hashFile("icon_icns", path.join(root, "resources/icons/SpacefoldDesk.icns"));
hashFile("icon_png", path.join(root, "resources/icons/app-icon.png"));
hashFile("tray_1x", path.join(root, "resources/icons/trayTemplate.png"));
hashFile("tray_2x", path.join(root, "resources/icons/trayTemplate@2x.png"));
hashFile("host_plist", path.join(root, "resources/runtime/SpacefoldHost.app/Contents/Info.plist"));
const hostMacOsDir = path.join(root, "resources/runtime/SpacefoldHost.app/Contents/MacOS");
if (fs.existsSync(hostMacOsDir)) {
  for (const name of fs.readdirSync(hostMacOsDir).sort()) {
    const p = path.join(hostMacOsDir, name);
    if (fs.statSync(p).isFile()) {
      hashFile(`host_bin:${name}`, p);
    }
  }
}
process.stdout.write(hash.digest("hex"));
' "${PROJECT_ROOT}")"

node -e '
const fs = require("node:fs");
const payload = {
  runtimeFingerprint: process.argv[2],
  electronVersion: process.argv[3],
  appVersion: process.argv[4],
};
fs.writeFileSync(process.argv[1], JSON.stringify(payload, null, 2) + "\n", "utf8");
' "${RESOURCES_DIR}/runtime-fingerprint.json" "${RUNTIME_FINGERPRINT}" "$(node -p "require('${PROJECT_ROOT}/node_modules/electron/package.json').version")" "${APP_VERSION}"

INFO_PLIST="${STAGE_APP}/Contents/Info.plist"
set_plist_key() {
  local key="$1"
  local val="$2"
  /usr/libexec/PlistBuddy -c "Set :${key} ${val}" "${INFO_PLIST}" 2>/dev/null || \
    /usr/libexec/PlistBuddy -c "Add :${key} string ${val}" "${INFO_PLIST}"
}

echo "[package-mac-app] Updating Info.plist and renaming main executable (${APP_NAME} / ${BUNDLE_ID} / ${APP_VERSION})..."
if [ -f "${STAGE_APP}/Contents/MacOS/Electron" ]; then
  mv "${STAGE_APP}/Contents/MacOS/Electron" "${STAGE_APP}/Contents/MacOS/${APP_NAME}"
fi
set_plist_key "CFBundleExecutable" "${APP_NAME}"
set_plist_key "CFBundleIconFile" "SpacefoldDesk"
set_plist_key "CFBundleName" "${APP_NAME}"
set_plist_key "CFBundleDisplayName" "${APP_NAME}"
set_plist_key "CFBundleIdentifier" "${BUNDLE_ID}"
set_plist_key "CFBundleShortVersionString" "${APP_VERSION}"
set_plist_key "CFBundleVersion" "${APP_VERSION}"
set_plist_key "LSApplicationCategoryType" "public.app-category.developer-tools"
set_plist_key "NSHumanReadableCopyright" "Spacefold Desk"

# Sign Electron's nested Frameworks/Helpers + bundled tailscaled + the outer bundle inside-out
# (NEVER `--deep` on the outer bundle!) so:
#   1. `codesign --verify --deep --strict` passes across the entire app bundle, allowing macOS
#      Keychain ("Always Allow" for safeStorage) and TCC permissions to persist across rebuilds.
#   2. Nested `Contents/Resources/runtime/SpacefoldHost.app` keeps its original Apple Developer ID
#      notarized signature untouched.
resolve_codesign_identity() {
  if [ "${SPACEFOLD_CODESIGN_IDENTITY+x}" = "x" ] && [ -n "${SPACEFOLD_CODESIGN_IDENTITY}" ]; then
    printf '%s' "${SPACEFOLD_CODESIGN_IDENTITY}"
    return 0
  fi
  local identities
  identities="$(security find-identity -v -p codesigning 2>/dev/null || true)"
  local sha
  sha="$(printf '%s\n' "${identities}" | awk '/"Developer ID Application:/ { print $2; exit }')"
  if [ -n "${sha}" ]; then
    printf '%s' "${sha}"
    return 0
  fi
  sha="$(printf '%s\n' "${identities}" | awk '/"Apple Development:/ { print $2; exit }')"
  if [ -n "${sha}" ]; then
    printf '%s' "${sha}"
    return 0
  fi
  printf '%s' "-"
}

CODESIGN_IDENTITY="$(resolve_codesign_identity)"
sign_component() {
  local target="$1"
  if [ "${CODESIGN_IDENTITY}" = "-" ]; then
    codesign --force --sign - "${target}"
  else
    codesign --force --sign "${CODESIGN_IDENTITY}" --timestamp=none "${target}"
  fi
}

if [ "${CODESIGN_IDENTITY}" = "-" ]; then
  echo "[package-mac-app] Applying inside-out ad-hoc codesign (preserving nested SpacefoldHost.app signature)..."
else
  echo "[package-mac-app] Applying inside-out codesign with local certificate (${CODESIGN_IDENTITY:0:12}..., preserving nested SpacefoldHost.app signature)..."
fi

FRAMEWORKS_DIR="${STAGE_APP}/Contents/Frameworks"
ELECTRON_FW="${FRAMEWORKS_DIR}/Electron Framework.framework"

# 1. Nested dylibs and helper binaries inside Electron Framework & Squirrel
if [ -d "${ELECTRON_FW}/Versions/A/Libraries" ]; then
  while IFS= read -r dylib_path; do
    sign_component "${dylib_path}"
  done < <(find "${ELECTRON_FW}/Versions/A/Libraries" -maxdepth 1 -type f -name '*.dylib' | sort)
fi
if [ -f "${ELECTRON_FW}/Versions/A/Helpers/chrome_crashpad_handler" ]; then
  sign_component "${ELECTRON_FW}/Versions/A/Helpers/chrome_crashpad_handler"
fi
if [ -f "${FRAMEWORKS_DIR}/Squirrel.framework/Versions/A/Resources/ShipIt" ]; then
  sign_component "${FRAMEWORKS_DIR}/Squirrel.framework/Versions/A/Resources/ShipIt"
fi

# 2. Frameworks themselves (Electron Framework, Mantle, ReactiveObjC, Squirrel)
for fw_name in \
  "Electron Framework.framework" \
  "Mantle.framework" \
  "ReactiveObjC.framework" \
  "Squirrel.framework"; do
  if [ -d "${FRAMEWORKS_DIR}/${fw_name}" ]; then
    sign_component "${FRAMEWORKS_DIR}/${fw_name}"
  fi
done

# 3. Electron Helper app bundles
while IFS= read -r helper_app; do
  sign_component "${helper_app}"
done < <(find "${FRAMEWORKS_DIR}" -maxdepth 1 -type d -name '*.app' | sort)

# 4. Bundled Tailscale daemon helper (SpacefoldHost.app stays untouched)
if [ -f "${RESOURCES_DIR}/bin/spacefold-tailscaled" ]; then
  sign_component "${RESOURCES_DIR}/bin/spacefold-tailscaled"
fi

# 5. Outer Spacefold Desk.app bundle (no --deep, preserving SpacefoldHost.app's Developer ID signature)
sign_component "${STAGE_APP}"

rm -rf "${OUT_APP}"
mv "${STAGE_APP}" "${OUT_APP}"
touch "${OUT_APP}"

echo "[package-mac-app] Verifying outer and nested signatures..."
codesign --verify --deep --strict "${OUT_APP}"
codesign --verify --deep --strict "${OUT_APP}/Contents/Resources/runtime/SpacefoldHost.app"

APP_SIZE="$(du -sh "${OUT_APP}" | awk '{print $1}')"
echo "[package-mac-app] Packaged successfully:"
echo "  App:       ${OUT_APP}"
echo "  Bundle ID: ${BUNDLE_ID}"
echo "  Version:   ${APP_VERSION}"
echo "  Signature: $([ "${CODESIGN_IDENTITY}" = "-" ] && echo "ad-hoc" || echo "certificate (${CODESIGN_IDENTITY:0:12}...)")"
echo "  Size:      ${APP_SIZE}"
