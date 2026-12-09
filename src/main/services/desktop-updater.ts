import { execFile as execFileCb, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import {
  access,
  chmod,
  constants as fsConstants,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_DESKTOP_RELEASES_PAGE_URL,
  DEFAULT_DESKTOP_UPDATE_FEED_URL,
  DesktopUpdateManifestSchema,
  type ActionResult,
  type DesktopUpdateManifest,
  type DesktopUpdateMode,
  type DesktopUpdatePackage,
  type DesktopUpdatePushEvent,
  type DesktopUpdateStatus,
} from '../../shared/types';
import { isTailnetIpv4 } from './mobile-companion';

const execFileAsync = promisify(execFileCb);

const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_PATCH_BYTES = 32 * 1024 * 1024;
const MAX_FULL_BYTES = 512 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MANIFEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const EXEC_HELPER_TIMEOUT_MS = 120_000;
const STALE_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PROGRESS_THROTTLE_MS = 120;
const EXPECTED_APP_NAME = 'Spacefold Desk.app';
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const LOOPBACK_IPV4_RE = /^127\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/;
const ARCHIVE_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export type NetworkInterfacesFn = () => NodeJS.Dict<NetworkInterfaceInfo[]>;

function stripIpv6Brackets(hostname: string): string {
  const lower = hostname.toLowerCase();
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
}

function parseIpv4MappedIpv6(bareHost: string): string | null {
  if (!bareHost.startsWith('::ffff:')) {
    return null;
  }
  const tail = bareHost.slice('::ffff:'.length);
  if (LOOPBACK_IPV4_RE.test(tail) || isTailnetIpv4(tail) || tail === '0.0.0.0') {
    return tail;
  }
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!hexMatch?.[1] || !hexMatch[2]) {
    return null;
  }
  const hi = Number.parseInt(hexMatch[1], 16);
  const lo = Number.parseInt(hexMatch[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isLoopbackHost(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname);
  const mappedIpv4 = parseIpv4MappedIpv6(bare);
  if (mappedIpv4 !== null) {
    return mappedIpv4 === '127.0.0.1' || LOOPBACK_IPV4_RE.test(mappedIpv4) || mappedIpv4 === '0.0.0.0';
  }
  return (
    bare === '127.0.0.1' ||
    LOOPBACK_IPV4_RE.test(bare) ||
    bare === '::1' ||
    bare === '0.0.0.0' ||
    bare === '::' ||
    bare === 'localhost' ||
    bare.endsWith('.localhost')
  );
}

function isTailnetHost(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname);
  const mappedIpv4 = parseIpv4MappedIpv6(bare);
  return isTailnetIpv4(mappedIpv4 ?? bare);
}

function isLocalOrTailnetHost(hostname: string): boolean {
  return isLoopbackHost(hostname) || isTailnetHost(hostname);
}

/**
 * Checks whether the current host has an active non-internal IPv4 network interface
 * inside the Tailscale CGNAT range (`100.64.0.0/10`).
 */
export function hasLocalTailnetInterface(
  getNetworkInterfaces: NetworkInterfacesFn = networkInterfaces,
): boolean {
  const ifaces = getNetworkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.internal) continue;
      const family = String(info.family);
      if ((family === 'IPv4' || family === '4') && isTailnetIpv4(info.address)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates raw archive entry listing (`tar -tzf` or `unzip -Z1`) BEFORE extraction.
 * Rejects empty archives, absolute paths, `..` traversal segments, and control characters.
 */
export function validateArchiveEntryList(rawListing: string): void {
  const rawLines = rawListing.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  if (rawLines.length === 0) {
    throw new Error('更新包为空或无法解析文件清单');
  }
  for (const entry of rawLines) {
    if (entry.length === 0) {
      throw new Error('更新包包含空路径条目');
    }
    if (ARCHIVE_CONTROL_CHAR_RE.test(entry)) {
      throw new Error('更新包条目路径包含非法控制字符');
    }
    if (entry.startsWith('/') || entry.startsWith('\\')) {
      throw new Error(`更新包包含非法绝对路径条目: ${entry}`);
    }
    const segments = entry.split(/[\\/]/);
    if (segments.some((seg) => seg === '..')) {
      throw new Error(`更新包包含路径穿越条目: ${entry}`);
    }
  }
}

/**
 * Extracts a non-adhoc Apple TeamIdentifier from `codesign -dvv` output.
 * Returns `null` when the signature is ad-hoc or `TeamIdentifier=not set`.
 */
export function parseCodesignTeamIdentifier(output: string): string | null {
  const lines = output.split(/\r?\n/);
  let isAdhoc = false;
  let teamId: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^Signature=adhoc$/i.test(trimmed)) {
      isAdhoc = true;
    }
    const match = /^TeamIdentifier=(.+)$/.exec(trimmed);
    const captured = match?.[1]?.trim();
    if (captured && captured.toLowerCase() !== 'not set') {
      teamId = captured;
    }
  }
  return isAdhoc ? null : teamId;
}

function readExecErrorStderr(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'stderr' in err) {
    const raw: unknown = err.stderr;
    if (typeof raw === 'string') return raw;
    if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  }
  return '';
}

async function readResponseBytesWithLimit(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
  limitErrorMessage: string,
): Promise<Buffer> {
  const contentLengthHeader = res.headers.get('content-length');
  const parsedLen = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(limitErrorMessage);
  }

  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        if (signal.aborted) {
          throw new Error('已取消更新');
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error(limitErrorMessage);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return Buffer.concat(chunks, totalBytes);
    } catch (err: unknown) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
  }

  return Buffer.alloc(0);
}

export interface DesktopUpdateUrlValidation {
  readonly ok: boolean;
  readonly normalizedUrl?: string;
  readonly reason?: string;
}

/**
 * Validates desktop update feed & artifact URLs.
 * - Allows `https://` to any non-credentialed host (GitHub Releases, CDN, HTTPS mirror).
 * - Allows `http://` ONLY to Tailnet CGNAT (`100.64.0.0/10`) or loopback (`127.0.0.1` / `[::1]`)
 *   for private Tailnet LAN self-hosted feeds.
 * - Rejects plain public HTTP, embedded credentials, control characters, and non-HTTP(S) schemes.
 */
export function validateDesktopUpdateUrl(raw: string): DesktopUpdateUrlValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: '更新地址不能为空' };
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return { ok: false, reason: '更新地址包含非法控制字符' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: '更新地址格式无效，请输入有效的 URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: '更新地址不允许内嵌账号密码' };
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'https:') {
    if (!parsed.hostname) {
      return { ok: false, reason: '更新地址缺少主机名' };
    }
    return { ok: true, normalizedUrl: parsed.toString() };
  }
  if (proto === 'http:') {
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === '::1' || host === '[::1]';
    if (isLoopback || isTailnetIpv4(host)) {
      return { ok: true, normalizedUrl: parsed.toString() };
    }
    return {
      ok: false,
      reason: '公网更新源必须使用 HTTPS（仅 Tailnet 100.64.0.0/10 或本机回环允许 HTTP）',
    };
  }
  return { ok: false, reason: '仅支持 HTTPS 或 Tailnet HTTP 更新源' };
}

/**
 * Strictly compares two semver strings (`X.Y.Z` with optional `-prerelease`).
 * Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal.
 */
export function compareSemver(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a.trim());
  const mb = SEMVER_RE.exec(b.trim());
  if (!ma || !mb) {
    return a.trim().localeCompare(b.trim());
  }
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na !== nb) {
      return na > nb ? 1 : -1;
    }
  }
  const pa = ma[4] ?? '';
  const pb = mb[4] ?? '';
  if (pa === pb) return 0;
  // Stable release outranks prerelease of the same X.Y.Z
  if (pa === '') return 1;
  if (pb === '') return -1;
  return pa > pb ? 1 : -1;
}

/**
 * Resolves the enclosing macOS `.app` bundle path when packaged (`.../<Name>.app/Contents/Resources/app`),
 * or `null` when running unpackaged in development mode.
 */
export function resolvePackagedAppBundlePath(appRoot: string): string | null {
  const normalized = resolve(appRoot);
  const marker = '/Contents/Resources/app';
  const idx = normalized.lastIndexOf(marker);
  if (idx <= 0 || idx + marker.length !== normalized.length) {
    return null;
  }
  const bundlePath = normalized.slice(0, idx);
  if (!bundlePath.endsWith('.app')) {
    return null;
  }
  return bundlePath;
}

/**
 * Reads the embedded `Contents/Resources/runtime-fingerprint.json` generated by
 * `scripts/package-mac-app.sh`. Returns `null` if unavailable (falls back to full bundle update).
 */
export function readEmbeddedRuntimeFingerprint(appBundlePath: string | null): string | null {
  if (!appBundlePath) return null;
  const fpPath = join(appBundlePath, 'Contents', 'Resources', 'runtime-fingerprint.json');
  try {
    if (!existsSync(fpPath)) return null;
    const raw: unknown = JSON.parse(readFileSync(fpPath, 'utf8'));
    if (
      typeof raw === 'object' &&
      raw !== null &&
      'runtimeFingerprint' in raw &&
      typeof raw.runtimeFingerprint === 'string'
    ) {
      const value = raw.runtimeFingerprint.trim();
      return /^[0-9a-fA-F]{64}$/.test(value) ? value.toLowerCase() : null;
    }
  } catch {
    // Fall back to full bundle update on unreadable metadata
  }
  return null;
}

export function selectDesktopUpdateMode(params: {
  readonly manifest: DesktopUpdateManifest;
  readonly currentRuntimeFingerprint: string | null;
}): { readonly mode: DesktopUpdateMode; readonly pkg: DesktopUpdatePackage } {
  const localFp = params.currentRuntimeFingerprint?.trim().toLowerCase() ?? '';
  const remoteFp = params.manifest.runtimeFingerprint.trim().toLowerCase();
  if (
    params.manifest.appPatch &&
    localFp.length === 64 &&
    remoteFp.length === 64 &&
    localFp === remoteFp
  ) {
    return { mode: 'app_patch', pkg: params.manifest.appPatch };
  }
  return { mode: 'full_bundle', pkg: params.manifest.fullPackage };
}

/**
 * Verifies that every entry inside an extracted archive stays strictly contained
 * inside `rootDir` (blocks `..` traversal and escaping symlinks).
 */
export async function assertExtractedTreeContained(rootDir: string): Promise<void> {
  const canonicalRoot = await realpath(rootDir);
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        const linkTarget = await readlink(fullPath);
        const resolvedTarget = isAbsolute(linkTarget)
          ? resolve(linkTarget)
          : resolve(dir, linkTarget);
        const rel = relative(canonicalRoot, resolvedTarget);
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          throw new Error(`更新包包含越界符号链接: ${entry.name}`);
        }
        continue;
      }
      if (st.isDirectory()) {
        await walk(fullPath);
      }
    }
  };
  await walk(canonicalRoot);
}

const APPLY_UPDATE_SCRIPT = `#!/bin/sh
set -eu
MODE="$1"
PARENT_PID="$2"
TARGET_APP="$3"
STAGED_PATH="$4"
NEW_VERSION="$5"
STAGING_ROOT="$6"
SCRIPT_PATH="$0"

cleanup() {
  rm -rf "$STAGING_ROOT" 2>/dev/null || true
  rm -f "$SCRIPT_PATH" 2>/dev/null || true
}
trap cleanup EXIT

# Wait up to 15s for the parent Electron process to exit cleanly
i=0
while [ "$i" -lt 60 ]; do
  if ! kill -0 "$PARENT_PID" 2>/dev/null; then
    break
  fi
  sleep 0.25
  i=$((i + 1))
done

if kill -0 "$PARENT_PID" 2>/dev/null; then
  exit 3
fi

if [ "$MODE" = "app_patch" ]; then
  RESOURCES_DIR="$TARGET_APP/Contents/Resources"
  LIVE_APP_DIR="$RESOURCES_DIR/app"
  BACKUP_APP_DIR="$RESOURCES_DIR/.app.prev.$$"

  rm -rf "$BACKUP_APP_DIR"
  if [ -d "$LIVE_APP_DIR" ]; then
    mv "$LIVE_APP_DIR" "$BACKUP_APP_DIR"
  fi
  if ! mv "$STAGED_PATH" "$LIVE_APP_DIR"; then
    if [ -d "$BACKUP_APP_DIR" ]; then
      mv "$BACKUP_APP_DIR" "$LIVE_APP_DIR" 2>/dev/null || true
    fi
    exit 1
  fi
  rm -rf "$BACKUP_APP_DIR" 2>/dev/null || true

  INFO_PLIST="$TARGET_APP/Contents/Info.plist"
  if [ -f "$INFO_PLIST" ]; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $NEW_VERSION" "$INFO_PLIST" 2>/dev/null || true
    /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $NEW_VERSION" "$INFO_PLIST" 2>/dev/null || true
  fi

  # Re-sign outer bundle ONLY (never --deep!) so nested SpacefoldHost.app keeps its notarized signature
  /usr/bin/codesign --force --sign - "$TARGET_APP" 2>/dev/null || true
  /usr/bin/touch "$TARGET_APP" 2>/dev/null || true
elif [ "$MODE" = "full_bundle" ]; then
  PARENT_DIR="$(dirname "$TARGET_APP")"
  APP_BASENAME="$(basename "$TARGET_APP")"
  BACKUP_APP="$PARENT_DIR/.$APP_BASENAME.prev.$$"

  rm -rf "$BACKUP_APP"
  if [ -d "$TARGET_APP" ]; then
    mv "$TARGET_APP" "$BACKUP_APP"
  fi
  if ! mv "$STAGED_PATH" "$TARGET_APP"; then
    if [ -d "$BACKUP_APP" ]; then
      mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true
    fi
    exit 1
  fi
  rm -rf "$BACKUP_APP" 2>/dev/null || true
  /usr/bin/xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true
  /usr/bin/touch "$TARGET_APP" 2>/dev/null || true
else
  exit 2
fi

/usr/bin/open -n "$TARGET_APP" >/dev/null 2>&1 || true
`;

export interface ExecFileOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options?: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

export type SpawnDetachedHelperFn = (scriptPath: string, args: readonly string[]) => void;

export interface DesktopUpdateServiceOptions {
  readonly currentVersion: string;
  readonly appRoot: string;
  readonly userDataPath: string;
  readonly initialCustomFeedUrl?: string;
  readonly appBundlePathOverride?: string | null;
  readonly runtimeFingerprintOverride?: string | null;
  readonly fetchFn?: typeof fetch;
  readonly execFileFn?: ExecFileFn;
  readonly spawnDetachedFn?: SpawnDetachedHelperFn;
  readonly networkInterfacesFn?: NetworkInterfacesFn;
  readonly allowInsecurePatchForTest?: boolean;
  readonly requestQuitFn?: () => void;
  readonly onEvent?: (event: DesktopUpdatePushEvent) => void;
}

export class DesktopUpdateService {
  private readonly currentVersion: string;
  private readonly appBundlePath: string | null;
  private readonly currentRuntimeFingerprint: string | null;
  private readonly stagingBaseDir: string;
  private readonly fetchFn: typeof fetch;
  private readonly execFileFn: ExecFileFn;
  private readonly spawnDetachedFn: SpawnDetachedHelperFn;
  private readonly networkInterfacesFn: NetworkInterfacesFn;
  private readonly allowInsecurePatchForTest: boolean;
  private readonly requestQuitFn: () => void;
  private readonly onEvent?: (event: DesktopUpdatePushEvent) => void;

  private customFeedUrl: string;
  private status: DesktopUpdateStatus;
  private cachedManifest: DesktopUpdateManifest | null = null;
  private activeAbortController: AbortController | null = null;
  private inFlightCheck: Promise<DesktopUpdateStatus> | null = null;
  private installing = false;

  constructor(options: DesktopUpdateServiceOptions) {
    this.currentVersion = options.currentVersion.trim() || '0.1.0';
    this.appBundlePath =
      options.appBundlePathOverride !== undefined
        ? options.appBundlePathOverride
        : resolvePackagedAppBundlePath(options.appRoot);
    this.currentRuntimeFingerprint =
      options.runtimeFingerprintOverride !== undefined
        ? options.runtimeFingerprintOverride
        : readEmbeddedRuntimeFingerprint(this.appBundlePath);
    this.stagingBaseDir = join(options.userDataPath, 'desktop-updates');
    this.fetchFn = options.fetchFn ?? fetch;
    this.execFileFn =
      options.execFileFn ??
      (async (file, args, opts) => {
        const res = await execFileAsync(file, [...args], {
          maxBuffer: 16 * 1024 * 1024,
          timeout: opts?.timeoutMs ?? EXEC_HELPER_TIMEOUT_MS,
          signal: opts?.signal,
        });
        return { stdout: String(res.stdout), stderr: String(res.stderr) };
      });
    this.spawnDetachedFn =
      options.spawnDetachedFn ??
      ((scriptPath, args) => {
        const child = spawn('/bin/sh', [scriptPath, ...args], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
      });
    this.networkInterfacesFn = options.networkInterfacesFn ?? networkInterfaces;
    this.allowInsecurePatchForTest = options.allowInsecurePatchForTest === true;
    this.requestQuitFn = options.requestQuitFn ?? (() => undefined);
    this.onEvent = options.onEvent;
    this.customFeedUrl = (options.initialCustomFeedUrl ?? '').trim();

    this.status = {
      currentVersion: this.currentVersion,
      currentRuntimeFingerprint: this.currentRuntimeFingerprint,
      isPackagedApp: this.appBundlePath !== null,
      appBundlePath: this.appBundlePath,
      feedUrl: this.resolveEffectiveFeedUrl(),
      customFeedUrl: this.customFeedUrl,
      phase: 'idle',
      updateAvailable: false,
      selectedMode: null,
      latestVersion: null,
      publishedAt: null,
      releaseNotes: '',
      downloadSizeBytes: null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      checkedAt: null,
      message: null,
      error: null,
      releasesPageUrl: DEFAULT_DESKTOP_RELEASES_PAGE_URL,
    };
  }

  getStatus(): DesktopUpdateStatus {
    return { ...this.status };
  }

  private resolveEffectiveFeedUrl(): string {
    return this.customFeedUrl.length > 0 ? this.customFeedUrl : DEFAULT_DESKTOP_UPDATE_FEED_URL;
  }

  private emitStatus(patch: Partial<DesktopUpdateStatus>): DesktopUpdateStatus {
    this.status = {
      ...this.status,
      ...patch,
      feedUrl: this.resolveEffectiveFeedUrl(),
      customFeedUrl: this.customFeedUrl,
    };
    const snapshot = this.getStatus();
    this.onEvent?.({ type: 'status_changed', status: snapshot });
    return snapshot;
  }

  setCustomFeedUrl(rawUrl: string): { ok: true; status: DesktopUpdateStatus; normalizedUrl: string } | { ok: false; message: string } {
    const trimmed = rawUrl.trim();
    if (trimmed.length > 0) {
      const validated = validateDesktopUpdateUrl(trimmed);
      if (!validated.ok || !validated.normalizedUrl) {
        return { ok: false, message: validated.reason ?? '更新源地址无效' };
      }
      this.customFeedUrl = validated.normalizedUrl;
    } else {
      this.customFeedUrl = '';
    }
    this.cachedManifest = null;
    const status = this.emitStatus({
      phase: 'idle',
      updateAvailable: false,
      selectedMode: null,
      latestVersion: null,
      publishedAt: null,
      releaseNotes: '',
      downloadSizeBytes: null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      message: this.customFeedUrl.length > 0 ? '已切换到自定义更新源' : '已恢复默认 GitHub Releases 更新源',
      error: null,
    });
    return { ok: true, status, normalizedUrl: this.customFeedUrl };
  }

  private assertTailnetHttpAllowed(parsed: URL): void {
    if (parsed.protocol === 'http:' && isTailnetHost(parsed.hostname)) {
      if (!hasLocalTailnetInterface(this.networkInterfacesFn)) {
        throw new Error(
          '未检测到本机 Tailnet (100.64.0.0/10) 网络接口，拒绝通过明文 HTTP 访问 Tailnet 更新源',
        );
      }
    }
  }

  private assertAppPatchTransportAllowed(patchUrl: string): void {
    const validated = validateDesktopUpdateUrl(patchUrl);
    if (!validated.ok || !validated.normalizedUrl) {
      throw new Error(`增量包下载地址不安全: ${validated.reason ?? 'invalid url'}`);
    }
    const patchParsed = new URL(validated.normalizedUrl);
    if (patchParsed.protocol === 'https:') {
      return;
    }
    this.assertTailnetHttpAllowed(patchParsed);
    if (this.allowInsecurePatchForTest) {
      return;
    }
    if (this.customFeedUrl.length > 0) {
      const feedValidation = validateDesktopUpdateUrl(this.customFeedUrl);
      if (feedValidation.ok && feedValidation.normalizedUrl) {
        const feedParsed = new URL(feedValidation.normalizedUrl);
        if (feedParsed.protocol === 'http:' && isLocalOrTailnetHost(feedParsed.hostname)) {
          this.assertTailnetHttpAllowed(feedParsed);
          return;
        }
      }
    }
    throw new Error(
      '增量更新包 (app_patch) 必须通过 HTTPS 下载（仅显式验证的本机/Tailnet 自定义更新源允许 HTTP）',
    );
  }

  private async fetchWithSafeRedirects(
    initialUrl: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<Response> {
    let currentUrl = initialUrl;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    timer.unref();

    const onExternalAbort = (): void => timeoutController.abort();
    if (signal.aborted) {
      clearTimeout(timer);
      throw new Error('已取消更新操作');
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });

    let startedFromPublicHost = false;
    let seenHttps = false;

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const validation = validateDesktopUpdateUrl(currentUrl);
        if (!validation.ok || !validation.normalizedUrl) {
          throw new Error(validation.reason ?? '目标更新地址不安全');
        }
        const currentParsed = new URL(validation.normalizedUrl);
        this.assertTailnetHttpAllowed(currentParsed);

        if (hop === 0) {
          startedFromPublicHost = !isLocalOrTailnetHost(currentParsed.hostname);
        }
        if (currentParsed.protocol === 'https:') {
          seenHttps = true;
        }

        const res = await this.fetchFn(validation.normalizedUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: timeoutController.signal,
          headers: {
            'User-Agent': `Spacefold-Desk/${this.currentVersion}`,
            Accept: 'application/json, application/octet-stream, */*',
          },
        });

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          await res.body?.cancel().catch(() => undefined);
          if (!location) {
            throw new Error(`重定向响应 (${res.status}) 缺少 Location 头`);
          }
          if (hop === MAX_REDIRECTS) {
            throw new Error('更新地址重定向次数过多');
          }
          let nextParsed: URL;
          try {
            nextParsed = new URL(location, validation.normalizedUrl);
          } catch {
            throw new Error('更新重定向目标 URL 格式无效');
          }
          if (seenHttps && nextParsed.protocol !== 'https:') {
            throw new Error('拒绝不安全的更新重定向：禁止从 HTTPS 降级为非 HTTPS');
          }
          if (startedFromPublicHost && isLocalOrTailnetHost(nextParsed.hostname)) {
            throw new Error('拒绝不安全的更新重定向：禁止从公网主机跳转至本机回环或 Tailnet 地址');
          }
          currentUrl = nextParsed.toString();
          continue;
        }
        return res;
      }
      throw new Error('更新请求失败');
    } catch (err: unknown) {
      if (signal.aborted) {
        throw new Error('已取消更新');
      }
      if (timeoutController.signal.aborted) {
        throw new Error('更新请求超时，请检查网络连接');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onExternalAbort);
    }
  }

  async checkForUpdates(): Promise<DesktopUpdateStatus> {
    if (this.installing) {
      return this.getStatus();
    }
    return this.runCheckForUpdates();
  }

  private async runCheckForUpdates(): Promise<DesktopUpdateStatus> {
    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }

    const run = (async (): Promise<DesktopUpdateStatus> => {
      const feedUrl = this.resolveEffectiveFeedUrl();
      const validated = validateDesktopUpdateUrl(feedUrl);
      if (!validated.ok || !validated.normalizedUrl) {
        return this.emitStatus({
          phase: 'error',
          error: validated.reason ?? '更新源地址无效',
          message: null,
          checkedAt: Date.now(),
        });
      }

      const abortController = new AbortController();
      this.activeAbortController = abortController;
      this.emitStatus({
        phase: 'checking',
        error: null,
        message: '正在检查新版本...',
      });

      try {
        const res = await this.fetchWithSafeRedirects(
          validated.normalizedUrl,
          abortController.signal,
          MANIFEST_TIMEOUT_MS,
        );
        if (res.status === 404) {
          await res.body?.cancel().catch(() => undefined);
          this.cachedManifest = null;
          return this.emitStatus({
            phase: 'up_to_date',
            updateAvailable: false,
            selectedMode: null,
            latestVersion: null,
            publishedAt: null,
            releaseNotes: '',
            downloadSizeBytes: null,
            checkedAt: Date.now(),
            message: '当前发布源尚未发布新版本清单（latest-mac.json）',
            error: null,
          });
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(`检查更新失败（HTTP ${res.status}）`);
        }

        const rawBuf = await readResponseBytesWithLimit(
          res,
          MAX_MANIFEST_BYTES,
          abortController.signal,
          '更新清单体积超出安全上限',
        );
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBuf.toString('utf8'));
        } catch {
          throw new Error('更新清单不是有效的 JSON 格式');
        }

        const parsedManifest = DesktopUpdateManifestSchema.safeParse(parsedJson);
        if (!parsedManifest.success) {
          const first = parsedManifest.error.issues[0];
          throw new Error(`更新清单字段校验失败: ${first?.message ?? 'invalid schema'}`);
        }
        const manifest = parsedManifest.data;

        // Validate every download URL in manifest fail-closed
        const fullUrlCheck = validateDesktopUpdateUrl(manifest.fullPackage.url);
        if (!fullUrlCheck.ok) {
          throw new Error(`完整包下载地址不安全: ${fullUrlCheck.reason}`);
        }
        if (manifest.appPatch) {
          this.assertAppPatchTransportAllowed(manifest.appPatch.url);
        }

        const releasesPageUrl =
          manifest.releasesUrl && validateDesktopUpdateUrl(manifest.releasesUrl).ok
            ? manifest.releasesUrl
            : DEFAULT_DESKTOP_RELEASES_PAGE_URL;

        this.cachedManifest = manifest;
        const newer = compareSemver(manifest.version, this.currentVersion) > 0;
        if (!newer) {
          return this.emitStatus({
            phase: 'up_to_date',
            updateAvailable: false,
            selectedMode: null,
            latestVersion: manifest.version,
            publishedAt: manifest.publishedAt || null,
            releaseNotes: manifest.releaseNotes,
            downloadSizeBytes: null,
            downloadedBytes: 0,
            totalBytes: null,
            percent: null,
            checkedAt: Date.now(),
            message: `当前已是最新版本 v${this.currentVersion}`,
            error: null,
            releasesPageUrl,
          });
        }

        const chosen = selectDesktopUpdateMode({
          manifest,
          currentRuntimeFingerprint: this.currentRuntimeFingerprint,
        });
        return this.emitStatus({
          phase: 'available',
          updateAvailable: true,
          selectedMode: chosen.mode,
          latestVersion: manifest.version,
          publishedAt: manifest.publishedAt || null,
          releaseNotes: manifest.releaseNotes,
          downloadSizeBytes: chosen.pkg.size,
          downloadedBytes: 0,
          totalBytes: chosen.pkg.size,
          percent: 0,
          checkedAt: Date.now(),
          message:
            chosen.mode === 'app_patch'
              ? `发现新版本 v${manifest.version}（支持轻量增量热更）`
              : `发现新版本 v${manifest.version}（需完整包升级）`,
          error: null,
          releasesPageUrl,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return this.emitStatus({
          phase: 'error',
          error: msg,
          message: null,
          checkedAt: Date.now(),
        });
      } finally {
        if (this.activeAbortController === abortController) {
          this.activeAbortController = null;
        }
        this.inFlightCheck = null;
      }
    })();

    this.inFlightCheck = run;
    return run;
  }

  cancelUpdate(): ActionResult {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
      return { ok: true };
    }
    return { ok: false, message: '当前没有进行中的更新任务' };
  }

  private async streamDownloadAndVerifySha256(params: {
    readonly url: string;
    readonly expectedSha256: string;
    readonly expectedSize: number;
    readonly maxBytes: number;
    readonly destPath: string;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const res = await this.fetchWithSafeRedirects(params.url, params.signal, DOWNLOAD_TIMEOUT_MS);
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`下载更新包失败（HTTP ${res.status}）`);
    }
    if (!res.body) {
      throw new Error('更新包响应体为空');
    }

    const contentLengthHeader = res.headers.get('content-length');
    const parsedHeaderLen = contentLengthHeader ? Number(contentLengthHeader) : NaN;
    const totalBytes =
      Number.isFinite(parsedHeaderLen) && parsedHeaderLen > 0
        ? parsedHeaderLen
        : params.expectedSize;
    if (totalBytes > params.maxBytes) {
      await res.body.cancel().catch(() => undefined);
      throw new Error('更新包大小超过安全上限');
    }

    const hash = createHash('sha256');
    let downloaded = 0;
    let lastEmitAt = 0;
    let streamError: Error | null = null;

    const writer = createWriteStream(params.destPath, { mode: 0o600 });
    // Attach persistent 'error' listener immediately on creation (prevent uncaughtException)
    writer.on('error', (err) => {
      streamError = err;
    });

    const reader = res.body.getReader();
    try {
      while (true) {
        if (params.signal.aborted) {
          throw new Error('已取消下载');
        }
        if (streamError) {
          throw streamError;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        downloaded += value.byteLength;
        if (downloaded > params.maxBytes) {
          throw new Error('下载内容超出允许的最大体积上限');
        }

        hash.update(value);
        if (!writer.writable || writer.destroyed || writer.writableEnded) {
          throw streamError ?? new Error('临时更新文件写入流异常中断');
        }
        if (!writer.write(value)) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            const onDrain = (): void => {
              writer.off('error', onErr);
              resolveDrain();
            };
            const onErr = (err: Error): void => {
              writer.off('drain', onDrain);
              rejectDrain(err);
            };
            writer.once('drain', onDrain);
            writer.once('error', onErr);
          });
        }

        const now = Date.now();
        if (now - lastEmitAt >= PROGRESS_THROTTLE_MS) {
          lastEmitAt = now;
          const pct = totalBytes > 0 ? Math.min(100, Math.round((downloaded / totalBytes) * 100)) : null;
          this.emitStatus({
            phase: 'downloading',
            downloadedBytes: downloaded,
            totalBytes,
            percent: pct,
            message: pct !== null ? `正在下载更新包（${pct}%）...` : '正在下载更新包...',
          });
        }
      }

      await new Promise<void>((resolveClose, rejectClose) => {
        if (streamError) {
          rejectClose(streamError);
          return;
        }
        writer.once('finish', () => resolveClose());
        writer.once('error', (err) => rejectClose(err));
        writer.end();
      });
    } catch (err: unknown) {
      writer.destroy();
      await reader.cancel().catch(() => undefined);
      await rm(params.destPath, { force: true }).catch(() => undefined);
      throw err;
    }

    const actualSha = hash.digest('hex').toLowerCase();
    if (actualSha !== params.expectedSha256.toLowerCase()) {
      await rm(params.destPath, { force: true }).catch(() => undefined);
      throw new Error('更新包 SHA-256 校验不匹配，已中止安装');
    }

    this.emitStatus({
      phase: 'verifying',
      downloadedBytes: downloaded,
      totalBytes: downloaded,
      percent: 100,
      message: 'SHA-256 校验通过，正在解包与验签...',
    });
  }

  private async pruneStaleStagingArtifacts(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.stagingBaseDir);
    } catch {
      return;
    }
    const cutoffMs = Date.now() - STALE_STAGING_MAX_AGE_MS;
    for (const name of entries) {
      const isStageDir = name.startsWith('stage-');
      const isHelperScript = name.startsWith('apply-update-') && name.endsWith('.sh');
      if (!isStageDir && !isHelperScript) {
        continue;
      }
      const fullPath = join(this.stagingBaseDir, name);
      try {
        const st = await lstat(fullPath);
        if (st.mtimeMs < cutoffMs) {
          await rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
        }
      } catch {
        // Ignore entries disappearing concurrently
      }
    }
  }

  async installUpdate(): Promise<ActionResult> {
    if (this.installing) {
      return { ok: false, message: '更新正在进行中，请稍候' };
    }
    if (!this.appBundlePath) {
      return {
        ok: false,
        message: '当前为开发运行模式，请在打包后的 Spacefold Desk.app 中执行一键更新，或点击前往 Releases 下载',
      };
    }

    // Lock synchronously BEFORE any await to eliminate TOCTOU duplicate install races
    this.installing = true;
    let abortController: AbortController | null = null;
    let stagingDir: string | null = null;
    let helperScriptPath: string | null = null;

    try {
      if (!this.cachedManifest || !this.status.updateAvailable) {
        const checked = await this.runCheckForUpdates();
        if (!checked.updateAvailable || !this.cachedManifest) {
          return {
            ok: false,
            message: checked.error ?? checked.message ?? '当前已是最新版本',
          };
        }
      }

      const manifest = this.cachedManifest;
      const chosen = selectDesktopUpdateMode({
        manifest,
        currentRuntimeFingerprint: this.currentRuntimeFingerprint,
      });
      const maxBytes = chosen.mode === 'app_patch' ? MAX_PATCH_BYTES : MAX_FULL_BYTES;

      // Verify target install location is writable before downloading
      try {
        const writeProbePath =
          chosen.mode === 'app_patch'
            ? join(this.appBundlePath, 'Contents', 'Resources')
            : dirname(this.appBundlePath);
        await access(writeProbePath, fsConstants.W_OK);
      } catch {
        const msg = `当前应用目录不可写（${this.appBundlePath}），请将 Spacefold Desk.app 移至当前用户可写目录或手动下载覆盖`;
        this.emitStatus({ phase: 'error', error: msg, message: null });
        return { ok: false, message: msg };
      }

      await this.pruneStaleStagingArtifacts();

      abortController = new AbortController();
      this.activeAbortController = abortController;
      const execOpts: ExecFileOptions = {
        signal: abortController.signal,
        timeoutMs: EXEC_HELPER_TIMEOUT_MS,
      };
      const runToken = `${Date.now()}-${randomBytes(4).toString('hex')}`;
      stagingDir = join(this.stagingBaseDir, `stage-${runToken}`);
      const extractDir = join(stagingDir, 'extracted');
      const safeArchiveName = chosen.mode === 'app_patch' ? 'app-patch.tar.gz' : 'full-bundle.zip';
      const archivePath = join(stagingDir, safeArchiveName);

      this.emitStatus({
        phase: 'downloading',
        selectedMode: chosen.mode,
        downloadedBytes: 0,
        totalBytes: chosen.pkg.size,
        percent: 0,
        error: null,
        message:
          chosen.mode === 'app_patch'
            ? '正在下载轻量增量包...'
            : '正在下载完整安装包...',
      });

      if (chosen.mode === 'app_patch') {
        this.assertAppPatchTransportAllowed(chosen.pkg.url);
      }

      await mkdir(extractDir, { recursive: true, mode: 0o700 });

      await this.streamDownloadAndVerifySha256({
        url: chosen.pkg.url,
        expectedSha256: chosen.pkg.sha256,
        expectedSize: chosen.pkg.size,
        maxBytes,
        destPath: archivePath,
        signal: abortController.signal,
      });

      let stagedPayloadPath: string;
      if (chosen.mode === 'app_patch') {
        const tarList = await this.execFileFn('/usr/bin/tar', ['-tzf', archivePath], execOpts);
        validateArchiveEntryList(tarList.stdout);

        await this.execFileFn(
          '/usr/bin/tar',
          [
            '-xzf',
            archivePath,
            '-C',
            extractDir,
            '--no-same-owner',
            '--no-same-permissions',
          ],
          execOpts,
        );
        await assertExtractedTreeContained(extractDir);

        const candidateAppDir = existsSync(join(extractDir, 'app', 'dist-electron', 'main.cjs'))
          ? join(extractDir, 'app')
          : extractDir;

        for (const reqFile of [
          'package.json',
          'dist-electron/main.cjs',
          'dist-electron/preload.cjs',
          'dist-renderer/index.html',
        ]) {
          if (!existsSync(join(candidateAppDir, reqFile))) {
            throw new Error(`增量更新包缺少关键文件: ${reqFile}`);
          }
        }
        const stagedPkgRaw: unknown = JSON.parse(
          await readFile(join(candidateAppDir, 'package.json'), 'utf8'),
        );
        if (
          typeof stagedPkgRaw === 'object' &&
          stagedPkgRaw !== null &&
          'version' in stagedPkgRaw &&
          typeof stagedPkgRaw.version === 'string' &&
          stagedPkgRaw.version.trim() !== manifest.version
        ) {
          throw new Error(
            `增量包版本号 (${stagedPkgRaw.version}) 与清单版本 (${manifest.version}) 不一致`,
          );
        }
        stagedPayloadPath = candidateAppDir;
      } else {
        const zipList = await this.execFileFn('/usr/bin/unzip', ['-Z1', archivePath], execOpts);
        validateArchiveEntryList(zipList.stdout);

        await this.execFileFn('/usr/bin/ditto', ['-xk', archivePath, extractDir], execOpts);
        await assertExtractedTreeContained(extractDir);

        const candidateBundle = join(extractDir, EXPECTED_APP_NAME);
        if (
          !existsSync(candidateBundle) ||
          !existsSync(join(candidateBundle, 'Contents', 'Info.plist')) ||
          !existsSync(join(candidateBundle, 'Contents', 'Resources', 'app', 'dist-electron', 'main.cjs'))
        ) {
          throw new Error(`完整更新包内未找到有效的 ${EXPECTED_APP_NAME}`);
        }
        // Strictly verify full bundle signature (including nested code)
        await this.execFileFn(
          '/usr/bin/codesign',
          ['--verify', '--deep', '--strict', candidateBundle],
          execOpts,
        );
        const nestedHost = join(
          candidateBundle,
          'Contents',
          'Resources',
          'runtime',
          'SpacefoldHost.app',
        );
        if (existsSync(nestedHost)) {
          await this.execFileFn(
            '/usr/bin/codesign',
            ['--verify', '--deep', '--strict', nestedHost],
            execOpts,
          );
        }

        // If the running app bundle has a non-adhoc TeamIdentifier, enforce exact TeamIdentifier match
        let currentTeamId: string | null = null;
        try {
          const currentSig = await this.execFileFn(
            '/usr/bin/codesign',
            ['-dvv', this.appBundlePath],
            execOpts,
          );
          currentTeamId = parseCodesignTeamIdentifier(`${currentSig.stdout}\n${currentSig.stderr}`);
        } catch (err: unknown) {
          const errText = `${err instanceof Error ? err.message : String(err)}\n${readExecErrorStderr(err)}`;
          if (!/not signed at all/i.test(errText)) {
            throw new Error(`无法校验当前应用签名信息: ${err instanceof Error ? err.message : String(err)}`);
          }
          currentTeamId = null;
        }
        if (currentTeamId !== null) {
          const candidateSig = await this.execFileFn(
            '/usr/bin/codesign',
            ['-dvv', candidateBundle],
            execOpts,
          );
          const candidateTeamId = parseCodesignTeamIdentifier(
            `${candidateSig.stdout}\n${candidateSig.stderr}`,
          );
          if (candidateTeamId !== currentTeamId) {
            throw new Error(
              `完整更新包签名团队标识不匹配（期望 ${currentTeamId}，实际 ${candidateTeamId ?? 'adhoc/未设置'}）`,
            );
          }
        }
        stagedPayloadPath = candidateBundle;
      }

      // Stage detached atomic swap helper (all paths passed strictly as positional argv)
      helperScriptPath = join(this.stagingBaseDir, `apply-update-${runToken}.sh`);
      await writeFile(helperScriptPath, APPLY_UPDATE_SCRIPT, { encoding: 'utf8', mode: 0o700 });
      await chmod(helperScriptPath, 0o700);

      this.emitStatus({
        phase: 'installing',
        percent: 100,
        message: `正在安装 v${manifest.version} 并自动重启 Spacefold Desk...`,
        error: null,
      });

      this.spawnDetachedFn(helperScriptPath, [
        chosen.mode,
        String(process.pid),
        this.appBundlePath,
        stagedPayloadPath,
        manifest.version,
        stagingDir,
      ]);

      this.requestQuitFn();
      return { ok: true };
    } catch (err: unknown) {
      if (stagingDir) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (helperScriptPath) {
        await rm(helperScriptPath, { force: true }).catch(() => undefined);
      }
      const msg = err instanceof Error ? err.message : String(err);
      const cancelled = abortController?.signal.aborted === true;
      this.emitStatus({
        phase: cancelled ? 'available' : 'error',
        downloadedBytes: 0,
        percent: cancelled ? 0 : null,
        error: cancelled ? null : msg,
        message: cancelled ? '已取消下载更新' : null,
      });
      return { ok: false, message: msg };
    } finally {
      this.installing = false;
      if (abortController && this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }

  dispose(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
  }
}
