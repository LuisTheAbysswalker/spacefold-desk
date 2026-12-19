import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { createConnection, isIPv4, isIPv6 } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  MacPrivacyPaneSchema,
  UpdateRustDeskAccessConfigInputSchema,
  type ActionResult,
  type MacPrivacyPane,
  type RustDeskAccessConfig,
  type RustDeskEngine,
  type RustDeskLaunchResult,
  type RustDeskStatus,
  type UpdateRustDeskAccessConfigInput,
  type UpdateRustDeskAccessConfigResult,
} from '../../shared/types';
import {
  escapeAppleScriptString,
  formatIpForUrl,
  isValidIpAddress,
  shellSingleQuote,
} from './net-validation';
import {
  createRustDeskIpcClient,
  resolveRustDeskIpcSocketPaths,
  type RustDeskIpcOptionsAdapter,
} from './rustdesk-ipc';

const execFileAsync = promisify(execFile);

export const EMBEDDED_SUPPORT_DIR = '/Library/Application Support/Spacefold';
export const EMBEDDED_HOST_APP = `${EMBEDDED_SUPPORT_DIR}/SpacefoldHost.app`;
export const EMBEDDED_SERVICE_LABEL = 'com.spacefold.rustdesk_service';
export const EMBEDDED_SERVER_LABEL = 'com.spacefold.rustdesk_server';
export const EMBEDDED_SERVICE_PLIST_PATH = `/Library/LaunchDaemons/${EMBEDDED_SERVICE_LABEL}.plist`;
export const EMBEDDED_SERVER_PLIST_PATH = `/Library/LaunchAgents/${EMBEDDED_SERVER_LABEL}.plist`;
export const EMBEDDED_LOG_DIR = '/Library/Logs/Spacefold';

export const LEGACY_SERVICE_LABEL = 'com.carriez.RustDesk_service';
export const LEGACY_SERVER_LABEL = 'com.carriez.RustDesk_server';
export const LEGACY_SERVICE_PLIST_PATH = `/Library/LaunchDaemons/${LEGACY_SERVICE_LABEL}.plist`;
export const LEGACY_SERVER_PLIST_PATH = `/Library/LaunchAgents/${LEGACY_SERVER_LABEL}.plist`;

export const RUSTDESK_DIRECT_HOST = '127.0.0.1';
export const RUSTDESK_DIRECT_PORT = 21118;
export const RUSTDESK_PROBE_TIMEOUT_MS = 500;

const DEFAULT_SYSTEM_RUSTDESK_APP_PATHS = [
  '/Applications/RustDesk.app',
  '/Applications/Utilities/RustDesk.app',
];

export const MAC_PRIVACY_PANE_URLS: Record<MacPrivacyPane, string> = {
  'screen-recording':
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility:
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
};

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
}

export interface MacPermissionStatus {
  screenRecordingGranted: boolean | null;
  accessibilityGranted: boolean | null;
}

export interface RustDeskServiceDeps {
  resourcesRuntimeDir?: string;
  embeddedHostAppPath?: string;
  servicePlistPath?: string;
  serverPlistPath?: string;
  systemAppPaths?: string[];
  configPath?: string;
  ipcSocketPaths?: readonly string[];
  ipcClient?: RustDeskIpcOptionsAdapter | null;
  platform?: NodeJS.Platform;
  getUid?: () => number | null;
  fileExists?: (path: string) => Promise<boolean>;
  readBundleVersion?: (appBundlePath: string) => Promise<string | null>;
  readBundleDigest?: (appBundlePath: string) => Promise<string | null>;
  checkServiceRunning?: () => Promise<boolean>;
  probePort21118?: () => Promise<boolean>;
  checkMacPermissions?: () => Promise<MacPermissionStatus>;
  openExternal?: (url: string) => Promise<void>;
  showItemInFolder?: (fullPath: string) => void;
  spawnDetached?: (command: string, args: string[]) => Promise<void>;
  runCommand?: (cmd: string, args: string[], timeoutMs: number) => Promise<ExecCommandResult>;
  getLocalTailscaleIp?: () => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
}

async function defaultFileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function defaultRunCommand(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<ExecCommandResult> {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout, stderr };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultGetUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function defaultSpawnDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.once('spawn', () => {
      if (!settled) {
        settled = true;
        child.unref();
        resolve();
      }
    });
  });
}

async function defaultCheckServiceRunning(): Promise<boolean> {
  try {
    // Bracketed first character prevents pgrep -f from matching its own command line
    const { stdout } = await execFileAsync(
      '/usr/bin/pgrep',
      [
        '-f',
        '[R]ustDesk.*--(service|server|tray)|[S]pacefoldHost\\.app/Contents/MacOS/(RustDesk|service)|/Applications/[R]ustDesk\\.app/Contents/MacOS/(RustDesk|service)',
      ],
      { timeout: 3000 },
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Performs a bounded TCP connect probe to check whether a local host/port is listening.
 */
export function probeTcpPort(
  host: string,
  port: number,
  timeoutMs: number = RUSTDESK_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ host, port });

    const finish = (listening: boolean): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(listening);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Builds the root LaunchDaemon plist (`com.spacefold.rustdesk_service`) running SpacefoldHost's service binary.
 */
export function buildRustDeskServicePlist(hostAppPath: string = EMBEDDED_HOST_APP): string {
  const macosDir = `${hostAppPath}/Contents/MacOS/`;
  const serviceBin = `${hostAppPath}/Contents/MacOS/service`;
  const stdoutLog = `${EMBEDDED_LOG_DIR}/rustdesk_service.stdout.log`;
  const stderrLog = `${EMBEDDED_LOG_DIR}/rustdesk_service.stderr.log`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${EMBEDDED_SERVICE_LABEL}</string>
  <key>AssociatedBundleIdentifiers</key>
  <string>com.carriez.rustdesk</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(serviceBin)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(macosDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>1</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrLog)}</string>
</dict>
</plist>
`;
}

/**
 * Builds the GUI LaunchAgent plist (`com.spacefold.rustdesk_server`) running SpacefoldHost `--server`.
 */
export function buildRustDeskServerPlist(hostAppPath: string = EMBEDDED_HOST_APP): string {
  const macosDir = `${hostAppPath}/Contents/MacOS/`;
  const serverBin = `${hostAppPath}/Contents/MacOS/RustDesk`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${EMBEDDED_SERVER_LABEL}</string>
  <key>AssociatedBundleIdentifiers</key>
  <string>com.carriez.rustdesk</string>
  <key>LimitLoadToSessionType</key>
  <array>
    <string>Aqua</string>
    <string>LoginWindow</string>
  </array>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(serverBin)}</string>
    <string>--server</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(macosDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>1</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

export interface InstallHostScriptOptions {
  bundledHostAppPath: string;
  embeddedHostAppPath: string;
  stagedServicePlistPath: string;
  stagedServerPlistPath: string;
  servicePlistPath: string;
  serverPlistPath: string;
  uid: number;
}

/**
 * Builds the single elevated shell script to install SpacefoldHost.app losslessly via `ditto`,
 * bootout legacy `com.carriez.RustDesk_*` jobs if present, install Spacefold plists, and bootstrap
 * both the LaunchDaemon and the current user's GUI LaunchAgent.
 */
export function buildInstallHostShellScript(options: InstallHostScriptOptions): string {
  if (!Number.isInteger(options.uid) || options.uid < 0) {
    throw new Error('Invalid macOS UID for LaunchAgent bootstrap');
  }

  const guiDomain = `gui/${options.uid}`;
  const commands: string[] = [
    `mkdir -p ${shellSingleQuote(EMBEDDED_SUPPORT_DIR)} ${shellSingleQuote(EMBEDDED_LOG_DIR)} /Library/LaunchDaemons /Library/LaunchAgents`,
    // Cleanly stop & remove legacy official RustDesk launchd services so port 21118 has no conflict
    `launchctl bootout system/${LEGACY_SERVICE_LABEL} 2>/dev/null || true`,
    `launchctl bootout system ${shellSingleQuote(LEGACY_SERVICE_PLIST_PATH)} 2>/dev/null || true`,
    `launchctl bootout ${guiDomain}/${LEGACY_SERVER_LABEL} 2>/dev/null || true`,
    `launchctl bootout ${guiDomain} ${shellSingleQuote(LEGACY_SERVER_PLIST_PATH)} 2>/dev/null || true`,
    `rm -f ${shellSingleQuote(LEGACY_SERVICE_PLIST_PATH)} ${shellSingleQuote(LEGACY_SERVER_PLIST_PATH)}`,
    // Stop any previous Spacefold embedded host before replacing the app bundle
    `launchctl bootout system/${EMBEDDED_SERVICE_LABEL} 2>/dev/null || true`,
    `launchctl bootout system ${shellSingleQuote(options.servicePlistPath)} 2>/dev/null || true`,
    `launchctl bootout ${guiDomain}/${EMBEDDED_SERVER_LABEL} 2>/dev/null || true`,
    `launchctl bootout ${guiDomain} ${shellSingleQuote(options.serverPlistPath)} 2>/dev/null || true`,
    // Losslessly copy SpacefoldHost.app via ditto to keep Apple Developer ID signature & TCC continuity
    `rm -rf ${shellSingleQuote(options.embeddedHostAppPath)}`,
    `ditto ${shellSingleQuote(options.bundledHostAppPath)} ${shellSingleQuote(options.embeddedHostAppPath)}`,
    // Lock ownership & permissions so non-root processes cannot tamper with the root LaunchDaemon bundle
    `chown root:wheel ${shellSingleQuote(EMBEDDED_SUPPORT_DIR)}`,
    `chmod 755 ${shellSingleQuote(EMBEDDED_SUPPORT_DIR)}`,
    ...(dirname(options.embeddedHostAppPath) !== EMBEDDED_SUPPORT_DIR
      ? [
          `chown root:wheel ${shellSingleQuote(dirname(options.embeddedHostAppPath))}`,
          `chmod 755 ${shellSingleQuote(dirname(options.embeddedHostAppPath))}`,
        ]
      : []),
    `chown -R root:wheel ${shellSingleQuote(options.embeddedHostAppPath)}`,
    `chmod -R go-w ${shellSingleQuote(options.embeddedHostAppPath)}`,
    // Install Spacefold LaunchDaemon & LaunchAgent plists
    `cp ${shellSingleQuote(options.stagedServicePlistPath)} ${shellSingleQuote(options.servicePlistPath)}`,
    `chown root:wheel ${shellSingleQuote(options.servicePlistPath)}`,
    `chmod 644 ${shellSingleQuote(options.servicePlistPath)}`,
    `cp ${shellSingleQuote(options.stagedServerPlistPath)} ${shellSingleQuote(options.serverPlistPath)}`,
    `chown root:wheel ${shellSingleQuote(options.serverPlistPath)}`,
    `chmod 644 ${shellSingleQuote(options.serverPlistPath)}`,
    // Bootstrap and start both services
    `launchctl enable system/${EMBEDDED_SERVICE_LABEL} 2>/dev/null || true`,
    `launchctl bootstrap system ${shellSingleQuote(options.servicePlistPath)}`,
    `launchctl kickstart -k system/${EMBEDDED_SERVICE_LABEL} 2>/dev/null || true`,
    `launchctl enable ${guiDomain}/${EMBEDDED_SERVER_LABEL} 2>/dev/null || true`,
    `launchctl bootstrap ${guiDomain} ${shellSingleQuote(options.serverPlistPath)}`,
    `launchctl kickstart -k ${guiDomain}/${EMBEDDED_SERVER_LABEL} 2>/dev/null || true`,
  ];

  return commands.join(' && ');
}

export interface UninstallHostScriptOptions {
  embeddedHostAppPath: string;
  servicePlistPath: string;
  serverPlistPath: string;
  uid: number | null;
}

/**
 * Builds the single elevated shell script to bootout and remove Spacefold's embedded RustDesk host.
 */
export function buildUninstallHostShellScript(options: UninstallHostScriptOptions): string {
  const commands: string[] = [
    `launchctl bootout system/${EMBEDDED_SERVICE_LABEL} 2>/dev/null || true`,
    `launchctl bootout system ${shellSingleQuote(options.servicePlistPath)} 2>/dev/null || true`,
  ];

  if (options.uid !== null && Number.isInteger(options.uid) && options.uid >= 0) {
    const guiDomain = `gui/${options.uid}`;
    commands.push(
      `launchctl bootout ${guiDomain}/${EMBEDDED_SERVER_LABEL} 2>/dev/null || true`,
      `launchctl bootout ${guiDomain} ${shellSingleQuote(options.serverPlistPath)} 2>/dev/null || true`,
    );
  }

  commands.push(
    `rm -f ${shellSingleQuote(options.servicePlistPath)} ${shellSingleQuote(options.serverPlistPath)}`,
    `rm -rf ${shellSingleQuote(options.embeddedHostAppPath)}`,
  );

  return commands.join(' && ');
}

function extractExecErrorMessage(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    if ('stderr' in err && typeof err.stderr === 'string' && err.stderr.trim().length > 0) {
      return err.stderr.trim();
    }
    if ('stdout' in err && typeof err.stdout === 'string' && err.stdout.trim().length > 0) {
      return err.stdout.trim();
    }
    if ('message' in err && typeof err.message === 'string' && err.message.trim().length > 0) {
      return err.message.trim();
    }
  }
  return '命令执行失败';
}

/**
 * Extracts `CFBundleShortVersionString` from a macOS XML Info.plist without spawning PlistBuddy.
 */
export function parsePlistShortVersion(plistXml: string): string | null {
  const match =
    /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<\r\n]+?)\s*<\/string>/i.exec(
      plistXml,
    );
  const version = match?.[1]?.trim();
  return version && version.length > 0 ? version : null;
}

async function readBundleShortVersion(appBundlePath: string): Promise<string | null> {
  try {
    const xml = await readFile(join(appBundlePath, 'Contents', 'Info.plist'), 'utf8');
    return parsePlistShortVersion(xml);
  } catch {
    return null;
  }
}

interface CachedDigestEntry {
  size: number;
  mtimeMs: number;
  sha256: string;
}

const bundleDigestCache = new Map<string, CachedDigestEntry>();

async function readBundleBinaryDigest(appBundlePath: string): Promise<string | null> {
  const exePath = join(appBundlePath, 'Contents', 'MacOS', 'RustDesk');
  try {
    const info = await stat(exePath);
    const cached = bundleDigestCache.get(exePath);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      return cached.sha256;
    }
    const sha256 = await new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = createReadStream(exePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
    bundleDigestCache.set(exePath, { size: info.size, mtimeMs: info.mtimeMs, sha256 });
    return sha256;
  } catch {
    return null;
  }
}

export const TAILNET_IPV4_CIDR = '100.64.0.0/10';

/**
 * Resolves the user-level RustDesk2.toml path read by SpacefoldHost.app / RustDesk --server.
 */
export function defaultRustDeskConfigPath(homeDir: string = homedir()): string {
  return join(homeDir, 'Library', 'Preferences', 'com.carriez.RustDesk', 'RustDesk2.toml');
}

/**
 * Strictly validates a single RustDesk IP whitelist entry (IPv4, IPv6, IPv4 CIDR, or IPv6 CIDR).
 * Returns the normalized entry or null when invalid.
 */
export function normalizeRustDeskWhitelistEntry(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    return null;
  }
  // Reject quotes, spaces, commas, or control characters (TOML injection guard)
  if (!/^[0-9a-fA-F.:/]+$/.test(trimmed)) {
    return null;
  }
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx === -1) {
    if (isIPv4(trimmed) || isIPv6(trimmed)) {
      return trimmed;
    }
    return null;
  }
  if (trimmed.indexOf('/', slashIdx + 1) !== -1) {
    return null;
  }
  const addr = trimmed.slice(0, slashIdx);
  const prefixRaw = trimmed.slice(slashIdx + 1);
  if (!/^\d{1,3}$/.test(prefixRaw)) {
    return null;
  }
  const prefix = Number(prefixRaw);
  if (isIPv4(addr) && prefix >= 0 && prefix <= 32) {
    return `${addr}/${prefix}`;
  }
  if (isIPv6(addr) && prefix >= 0 && prefix <= 128) {
    return `${addr}/${prefix}`;
  }
  return null;
}

function parseTomlStringValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.startsWith("'") && trimmed.length >= 2) {
    const endIdx = trimmed.indexOf("'", 1);
    if (endIdx !== -1) {
      return trimmed.slice(1, endIdx);
    }
  }
  if (trimmed.startsWith('"') && trimmed.length >= 2) {
    let out = '';
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === '\\' && i + 1 < trimmed.length) {
        out += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') {
        return out;
      }
      out += ch;
    }
    return out;
  }
  // Bare value up to optional inline comment
  const commentIdx = trimmed.indexOf('#');
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
}

function isTruthyRustDeskOption(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'y' || normalized === '1' || normalized === 'true';
}

function parseSectionHeader(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const match = /^\[{1,2}\s*([^\]]+?)\s*\]{1,2}\s*(?:#.*)?$/.exec(trimmed);
  return match?.[1]?.trim() ?? null;
}

function parseWhitelistCsv(raw: string | undefined): string[] {
  const seen = new Set<string>();
  const ipWhitelist: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ipWhitelist.push(trimmed);
  }
  return ipWhitelist;
}

/**
 * Extracts `direct-server` and `whitelist` from a live RustDesk IPC `Options` dictionary.
 */
export function parseRustDeskOptionsAccessConfig(options: Readonly<Record<string, string>>): {
  readonly directServerEnabled: boolean;
  readonly ipWhitelist: string[];
} {
  return {
    directServerEnabled: isTruthyRustDeskOption(options['direct-server']),
    ipWhitelist: parseWhitelistCsv(options['whitelist']),
  };
}

function matchesAccessConfig(
  actual: { readonly directServerEnabled: boolean; readonly ipWhitelist: readonly string[] },
  expected: { readonly directServerEnabled: boolean; readonly ipWhitelist: readonly string[] },
): boolean {
  if (actual.directServerEnabled !== expected.directServerEnabled) {
    return false;
  }
  if (actual.ipWhitelist.length !== expected.ipWhitelist.length) {
    return false;
  }
  return actual.ipWhitelist.every((entry, idx) => entry === expected.ipWhitelist[idx]);
}

/**
 * Extracts `direct-server` and `whitelist` from the `[options]` section of `RustDesk2.toml`.
 */
export function parseRustDesk2TomlAccessConfig(content: string): {
  readonly directServerEnabled: boolean;
  readonly ipWhitelist: string[];
} {
  let inOptions = false;
  let rawDirectServer: string | undefined;
  let rawWhitelist: string | undefined;

  for (const line of content.split(/\r?\n/)) {
    const section = parseSectionHeader(line);
    if (section !== null) {
      inOptions = section === 'options';
      continue;
    }
    if (!inOptions) continue;
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed
      .slice(0, eqIdx)
      .trim()
      .replace(/^['"]|['"]$/g, '');
    const value = parseTomlStringValue(trimmed.slice(eqIdx + 1));
    if (key === 'direct-server') {
      rawDirectServer = value;
    } else if (key === 'whitelist') {
      rawWhitelist = value;
    }
  }

  return {
    directServerEnabled: isTruthyRustDeskOption(rawDirectServer),
    ipWhitelist: parseWhitelistCsv(rawWhitelist),
  };
}

/**
 * Losslessly updates `direct-server` and/or `whitelist` inside the `[options]` section of
 * `RustDesk2.toml` while preserving all other sections, keys, and comments verbatim.
 */
export function updateRustDesk2TomlOptions(
  content: string,
  updates: {
    readonly directServerEnabled?: boolean;
    readonly ipWhitelist?: readonly string[];
  },
): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.length > 0 ? content.split(/\r?\n/) : [];
  // Drop a single trailing empty element produced by trailing newline; we restore a trailing newline at the end
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  let optionsStart = -1;
  let optionsEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const section = parseSectionHeader(lines[i] ?? '');
    if (section === null) continue;
    if (optionsStart === -1) {
      if (section === 'options') {
        optionsStart = i;
      }
    } else {
      optionsEnd = i;
      break;
    }
  }

  const desiredKeys = new Map<string, string | null>();
  if (updates.directServerEnabled !== undefined) {
    desiredKeys.set('direct-server', updates.directServerEnabled ? "direct-server = 'Y'" : null);
  }
  if (updates.ipWhitelist !== undefined) {
    desiredKeys.set(
      'whitelist',
      updates.ipWhitelist.length > 0 ? `whitelist = '${updates.ipWhitelist.join(',')}'` : null,
    );
  }

  if (desiredKeys.size === 0) {
    return content;
  }

  if (optionsStart === -1) {
    const newOptionLines: string[] = [];
    for (const replacement of desiredKeys.values()) {
      if (replacement !== null) {
        newOptionLines.push(replacement);
      }
    }
    if (newOptionLines.length === 0) {
      return lines.length > 0 ? `${lines.join(eol)}${eol}` : '';
    }
    const prefix = lines.length > 0 ? [...lines, ''] : [];
    return `${[...prefix, '[options]', ...newOptionLines].join(eol)}${eol}`;
  }

  const before = lines.slice(0, optionsStart + 1);
  const body = lines.slice(optionsStart + 1, optionsEnd);
  const after = lines.slice(optionsEnd);

  const handled = new Set<string>();
  const nextBody: string[] = [];

  for (const line of body) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      nextBody.push(line);
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) {
      nextBody.push(line);
      continue;
    }
    const key = trimmed
      .slice(0, eqIdx)
      .trim()
      .replace(/^['"]|['"]$/g, '');
    if (!desiredKeys.has(key)) {
      nextBody.push(line);
      continue;
    }
    if (handled.has(key)) {
      // Collapse duplicate occurrences of the managed key
      continue;
    }
    handled.add(key);
    const replacement = desiredKeys.get(key);
    if (replacement !== null && replacement !== undefined) {
      nextBody.push(replacement);
    }
  }

  // Insert any newly added keys right before trailing blank lines inside [options]
  let insertAt = nextBody.length;
  while (insertAt > 0 && nextBody[insertAt - 1]?.trim() === '') {
    insertAt -= 1;
  }
  const additions: string[] = [];
  for (const [key, replacement] of desiredKeys.entries()) {
    if (!handled.has(key) && replacement !== null) {
      additions.push(replacement);
    }
  }
  if (additions.length > 0) {
    nextBody.splice(insertAt, 0, ...additions);
  }

  return `${[...before, ...nextBody, ...after].join(eol)}${eol}`;
}

/**
 * Manages Spacefold Desk's dual-engine RustDesk remote desktop host & outbound launcher:
 * - Primary engine: Spacefold's self-hosted embedded `SpacefoldHost.app` LaunchDaemon + LaunchAgent
 * - Fallback engine: System-installed `/Applications/RustDesk.app`
 */
export class RustDeskService {
  private readonly resourcesRuntimeDir: string;
  private readonly embeddedHostAppPath: string;
  private readonly servicePlistPath: string;
  private readonly serverPlistPath: string;
  private readonly systemAppPaths: string[];
  private readonly configPath: string;
  private readonly ipcClient: RustDeskIpcOptionsAdapter | null;
  private readonly platform: NodeJS.Platform;
  private readonly getUid: () => number | null;
  private readonly fileExists: (path: string) => Promise<boolean>;
  private readonly readBundleVersion: (appBundlePath: string) => Promise<string | null>;
  private readonly readBundleDigest: (appBundlePath: string) => Promise<string | null>;
  private readonly checkServiceRunning: () => Promise<boolean>;
  private readonly probePort21118: () => Promise<boolean>;
  private readonly checkMacPermissions: () => Promise<MacPermissionStatus>;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly showItemInFolder: (fullPath: string) => void;
  private readonly spawnDetached: (command: string, args: string[]) => Promise<void>;
  private readonly runCommand: NonNullable<RustDeskServiceDeps['runCommand']>;
  private readonly getLocalTailscaleIp: () => Promise<string | null>;
  private readonly sleep: (ms: number) => Promise<void>;
  private configWriteQueue: Promise<void> = Promise.resolve();

  constructor(deps: RustDeskServiceDeps = {}) {
    this.resourcesRuntimeDir =
      deps.resourcesRuntimeDir ?? join(process.cwd(), 'resources', 'runtime');
    this.embeddedHostAppPath = deps.embeddedHostAppPath ?? EMBEDDED_HOST_APP;
    this.servicePlistPath = deps.servicePlistPath ?? EMBEDDED_SERVICE_PLIST_PATH;
    this.serverPlistPath = deps.serverPlistPath ?? EMBEDDED_SERVER_PLIST_PATH;
    this.systemAppPaths = deps.systemAppPaths ?? DEFAULT_SYSTEM_RUSTDESK_APP_PATHS;
    this.configPath = deps.configPath ?? defaultRustDeskConfigPath();
    this.platform = deps.platform ?? process.platform;
    this.getUid = deps.getUid ?? defaultGetUid;
    if (deps.ipcClient !== undefined) {
      this.ipcClient = deps.ipcClient;
    } else if (deps.ipcSocketPaths !== undefined) {
      this.ipcClient =
        deps.ipcSocketPaths.length > 0 ? createRustDeskIpcClient(deps.ipcSocketPaths) : null;
    } else if (deps.configPath !== undefined) {
      // Isolated custom configPath callers (e.g. temp-dir tests) do not implicitly hit live host IPC.
      this.ipcClient = null;
    } else {
      const defaultSocketPaths = resolveRustDeskIpcSocketPaths(this.getUid(), this.platform);
      this.ipcClient =
        defaultSocketPaths.length > 0 ? createRustDeskIpcClient(defaultSocketPaths) : null;
    }
    this.fileExists = deps.fileExists ?? defaultFileExists;
    this.readBundleVersion = deps.readBundleVersion ?? readBundleShortVersion;
    this.readBundleDigest = deps.readBundleDigest ?? readBundleBinaryDigest;
    this.checkServiceRunning = deps.checkServiceRunning ?? defaultCheckServiceRunning;
    this.probePort21118 =
      deps.probePort21118 ??
      (() => probeTcpPort(RUSTDESK_DIRECT_HOST, RUSTDESK_DIRECT_PORT, RUSTDESK_PROBE_TIMEOUT_MS));
    this.checkMacPermissions =
      deps.checkMacPermissions ??
      (async () => ({
        screenRecordingGranted: null,
        accessibilityGranted: null,
      }));
    this.openExternal =
      deps.openExternal ??
      (async () => {
        throw new Error('openExternal handler is not configured');
      });
    this.showItemInFolder =
      deps.showItemInFolder ??
      (() => {
        throw new Error('showItemInFolder handler is not configured');
      });
    this.spawnDetached = deps.spawnDetached ?? defaultSpawnDetached;
    this.runCommand = deps.runCommand ?? defaultRunCommand;
    this.getLocalTailscaleIp = deps.getLocalTailscaleIp ?? (async () => null);
    this.sleep = deps.sleep ?? defaultSleep;
  }

  private get bundledHostAppPath(): string {
    return join(this.resourcesRuntimeDir, 'SpacefoldHost.app');
  }

  private hostExecutablePath(appBundlePath: string): string {
    return join(appBundlePath, 'Contents', 'MacOS', 'RustDesk');
  }

  private hostServiceBinaryPath(appBundlePath: string): string {
    return join(appBundlePath, 'Contents', 'MacOS', 'service');
  }

  private async findSystemApp(): Promise<string | null> {
    for (const candidate of this.systemAppPaths) {
      if (await this.fileExists(this.hostExecutablePath(candidate))) {
        return candidate;
      }
    }
    return null;
  }

  private async resolveEmbeddedExecutable(): Promise<string | null> {
    const installedExe = this.hostExecutablePath(this.embeddedHostAppPath);
    if (await this.fileExists(installedExe)) {
      return installedExe;
    }
    const bundledExe = this.hostExecutablePath(this.bundledHostAppPath);
    if (await this.fileExists(bundledExe)) {
      return bundledExe;
    }
    return null;
  }

  async getStatus(): Promise<RustDeskStatus> {
    const [
      bundledAppExists,
      installedAppExists,
      servicePlistExists,
      serverPlistExists,
      systemAppPath,
      serviceRunning,
      port21118Listening,
      permissions,
      localIp,
    ] = await Promise.all([
      this.fileExists(this.hostExecutablePath(this.bundledHostAppPath)),
      this.fileExists(this.hostExecutablePath(this.embeddedHostAppPath)),
      this.fileExists(this.servicePlistPath),
      this.fileExists(this.serverPlistPath),
      this.findSystemApp(),
      this.checkServiceRunning().catch(() => false),
      this.probePort21118().catch(() => false),
      this.platform === 'darwin'
        ? this.checkMacPermissions().catch(() => ({
            screenRecordingGranted: null,
            accessibilityGranted: null,
          }))
        : Promise.resolve({
            screenRecordingGranted: null,
            accessibilityGranted: null,
          }),
      this.getLocalTailscaleIp().catch(() => null),
    ]);

    const embeddedBundled = bundledAppExists || installedAppExists;
    const embeddedDaemonInstalled =
      installedAppExists && servicePlistExists && serverPlistExists;
    const systemAppDetected = systemAppPath !== null;

    let engine: RustDeskEngine = 'none';
    let appPath: string | null = null;
    if (embeddedDaemonInstalled) {
      engine = 'embedded-host';
      appPath = this.embeddedHostAppPath;
    } else if (systemAppDetected) {
      engine = 'system';
      appPath = systemAppPath;
    } else if (installedAppExists) {
      appPath = this.embeddedHostAppPath;
    } else if (bundledAppExists) {
      appPath = this.bundledHostAppPath;
    }

    const [bundledHostVersion, installedHostVersion] = await Promise.all([
      bundledAppExists ? this.readBundleVersion(this.bundledHostAppPath) : Promise.resolve(null),
      installedAppExists
        ? this.readBundleVersion(this.embeddedHostAppPath)
        : systemAppPath !== null
          ? this.readBundleVersion(systemAppPath)
          : Promise.resolve(null),
    ]);

    let bundledHostBuildMismatch = false;
    if (
      bundledAppExists &&
      installedAppExists &&
      bundledHostVersion !== null &&
      installedHostVersion !== null &&
      bundledHostVersion === installedHostVersion
    ) {
      const [bundledDigest, installedDigest] = await Promise.all([
        this.readBundleDigest(this.bundledHostAppPath),
        this.readBundleDigest(this.embeddedHostAppPath),
      ]);
      if (bundledDigest !== null && installedDigest !== null && bundledDigest !== installedDigest) {
        bundledHostBuildMismatch = true;
      }
    }

    return {
      engine,
      installed: engine !== 'none',
      embeddedBundled,
      embeddedDaemonInstalled,
      systemAppDetected,
      appPath,
      serviceRunning,
      port21118Listening,
      screenRecordingGranted: permissions.screenRecordingGranted,
      accessibilityGranted: permissions.accessibilityGranted,
      directIpHint: localIp ?? '',
      installedHostVersion,
      bundledHostVersion,
      ...(bundledHostBuildMismatch ? { bundledHostBuildMismatch: true } : {}),
    };
  }

  async installEmbeddedHost(): Promise<ActionResult> {
    if (this.platform !== 'darwin') {
      return { ok: false, message: '内置远控核心一键安装仅支持 macOS' };
    }

    const [bundledExeExists, bundledServiceExists] = await Promise.all([
      this.fileExists(this.hostExecutablePath(this.bundledHostAppPath)),
      this.fileExists(this.hostServiceBinaryPath(this.bundledHostAppPath)),
    ]);

    if (!bundledExeExists || !bundledServiceExists) {
      return {
        ok: false,
        message:
          '未找到内置 SpacefoldHost.app 核心，请先运行 scripts/prepare-rustdesk-runtime.sh 封装',
      };
    }

    const uid = this.getUid();
    if (uid === null || !Number.isInteger(uid) || uid < 0) {
      return { ok: false, message: '无法获取当前用户 UID，取消安装内置远控核心' };
    }

    let stagingDir: string | null = null;

    try {
      stagingDir = await mkdtemp(join(tmpdir(), 'spacefold-plist-'));
      await chmod(stagingDir, 0o700);
      const stagedServicePlist = join(stagingDir, `${EMBEDDED_SERVICE_LABEL}.plist`);
      const stagedServerPlist = join(stagingDir, `${EMBEDDED_SERVER_LABEL}.plist`);

      await Promise.all([
        writeFile(stagedServicePlist, buildRustDeskServicePlist(this.embeddedHostAppPath), {
          encoding: 'utf8',
          mode: 0o600,
        }),
        writeFile(stagedServerPlist, buildRustDeskServerPlist(this.embeddedHostAppPath), {
          encoding: 'utf8',
          mode: 0o600,
        }),
      ]);

      const shellScript = buildInstallHostShellScript({
        bundledHostAppPath: this.bundledHostAppPath,
        embeddedHostAppPath: this.embeddedHostAppPath,
        stagedServicePlistPath: stagedServicePlist,
        stagedServerPlistPath: stagedServerPlist,
        servicePlistPath: this.servicePlistPath,
        serverPlistPath: this.serverPlistPath,
        uid,
      });

      const appleScript = `do shell script "${escapeAppleScriptString(shellScript)}" with administrator privileges`;
      await this.runCommand('/usr/bin/osascript', ['-e', appleScript], 60_000);

      // Poll up to 6 seconds for 127.0.0.1:21118 to accept TCP connections
      for (let attempt = 0; attempt < 12; attempt += 1) {
        if (await this.probePort21118().catch(() => false)) {
          return { ok: true };
        }
        await this.sleep(500);
      }

      return {
        ok: false,
        message:
          'Spacefold 内置远控核心已安装，但等待 127.0.0.1:21118 端口就绪超时，请确认已开启直接 IP 访问并授予屏幕录制权限',
      };
    } catch (err: unknown) {
      const msg = extractExecErrorMessage(err);
      if (/User canceled|-128/i.test(msg)) {
        return { ok: false, message: '已取消管理员授权安装' };
      }
      return { ok: false, message: `安装 Spacefold 内置远控核心失败: ${msg}` };
    } finally {
      if (stagingDir !== null) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  async uninstallEmbeddedHost(): Promise<ActionResult> {
    if (this.platform !== 'darwin') {
      return { ok: false, message: '内置远控核心卸载仅支持 macOS' };
    }

    try {
      const shellScript = buildUninstallHostShellScript({
        embeddedHostAppPath: this.embeddedHostAppPath,
        servicePlistPath: this.servicePlistPath,
        serverPlistPath: this.serverPlistPath,
        uid: this.getUid(),
      });
      const appleScript = `do shell script "${escapeAppleScriptString(shellScript)}" with administrator privileges`;
      await this.runCommand('/usr/bin/osascript', ['-e', appleScript], 60_000);
      return { ok: true };
    } catch (err: unknown) {
      const msg = extractExecErrorMessage(err);
      if (/User canceled|-128/i.test(msg)) {
        return { ok: false, message: '已取消管理员授权卸载' };
      }
      return { ok: false, message: `卸载 Spacefold 内置远控核心失败: ${msg}` };
    }
  }

  async restartHost(): Promise<ActionResult> {
    if (this.platform !== 'darwin') {
      return { ok: false, message: '重启远控服务仅支持 macOS' };
    }

    const status = await this.getStatus();
    const uid = this.getUid();

    if (status.engine === 'embedded-host') {
      if (uid === null || !Number.isInteger(uid) || uid < 0) {
        return { ok: false, message: '无法获取当前用户 UID，无法重启内置远控服务' };
      }
      const guiTarget = `gui/${uid}/${EMBEDDED_SERVER_LABEL}`;

      // Fast path: kickstart the user GUI LaunchAgent without elevation
      try {
        await this.runCommand('/bin/launchctl', ['kickstart', '-k', guiTarget], 10_000);
      } catch {
        // Agent might not yet be bootstrapped into the current GUI domain
        await this.runCommand(
          '/bin/launchctl',
          ['bootstrap', `gui/${uid}`, this.serverPlistPath],
          10_000,
        ).catch(() => undefined);
        await this.runCommand('/bin/launchctl', ['kickstart', '-k', guiTarget], 10_000).catch(
          () => undefined,
        );
      }

      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (await this.probePort21118().catch(() => false)) {
          return { ok: true };
        }
        await this.sleep(500);
      }

      // Elevated fallback: kickstart both root LaunchDaemon and user LaunchAgent
      try {
        const shellScript = [
          `launchctl kickstart -k system/${EMBEDDED_SERVICE_LABEL} 2>/dev/null || launchctl bootstrap system ${shellSingleQuote(this.servicePlistPath)}`,
          `launchctl kickstart -k ${guiTarget} 2>/dev/null || launchctl bootstrap gui/${uid} ${shellSingleQuote(this.serverPlistPath)}`,
        ].join(' && ');
        const appleScript = `do shell script "${escapeAppleScriptString(shellScript)}" with administrator privileges`;
        await this.runCommand('/usr/bin/osascript', ['-e', appleScript], 60_000);

        for (let attempt = 0; attempt < 8; attempt += 1) {
          if (await this.probePort21118().catch(() => false)) {
            return { ok: true };
          }
          await this.sleep(500);
        }

        return {
          ok: false,
          message: '已触发远控服务重启，但 127.0.0.1:21118 尚未恢复监听',
        };
      } catch (err: unknown) {
        const msg = extractExecErrorMessage(err);
        if (/User canceled|-128/i.test(msg)) {
          return { ok: false, message: '已取消管理员授权重启' };
        }
        return { ok: false, message: `重启内置远控服务失败: ${msg}` };
      }
    }

    if (status.engine === 'system' && status.appPath !== null) {
      let kicked = false;
      if (uid !== null && Number.isInteger(uid) && uid >= 0) {
        try {
          await this.runCommand(
            '/bin/launchctl',
            ['kickstart', '-k', `gui/${uid}/${LEGACY_SERVER_LABEL}`],
            10_000,
          );
          kicked = true;
        } catch {
          kicked = false;
        }
      }

      if (!kicked) {
        try {
          await this.spawnDetached(this.hostExecutablePath(status.appPath), ['--server']);
        } catch (err: unknown) {
          return {
            ok: false,
            message: err instanceof Error ? err.message : '启动系统 RustDesk --server 失败',
          };
        }
      }

      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (await this.probePort21118().catch(() => false)) {
          return { ok: true };
        }
        await this.sleep(500);
      }

      if (await this.checkServiceRunning().catch(() => false)) {
        return { ok: true };
      }

      return { ok: false, message: '系统 RustDesk 服务重启后仍未就绪' };
    }

    return {
      ok: false,
      message: '未检测到已安装的 Spacefold 内置核心或系统 RustDesk，请先安装内置远控核心',
    };
  }

  async openMacPrivacySettings(pane: MacPrivacyPane): Promise<ActionResult> {
    const parsed = MacPrivacyPaneSchema.safeParse(pane);
    if (!parsed.success) {
      return { ok: false, message: '无效的系统隐私设置面板参数' };
    }
    if (this.platform !== 'darwin') {
      return { ok: false, message: '仅支持在 macOS 上打开系统隐私与安全设置' };
    }

    const url = MAC_PRIVACY_PANE_URLS[parsed.data];
    try {
      await this.openExternal(url);
      return { ok: true };
    } catch (err: unknown) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : '打开 macOS 隐私设置失败',
      };
    }
  }

  async revealHostAppInFinder(): Promise<ActionResult> {
    if (this.platform !== 'darwin') {
      return { ok: false, message: '仅支持在 macOS 访达中定位远控核心' };
    }

    const candidates = [
      this.embeddedHostAppPath,
      await this.findSystemApp(),
      this.bundledHostAppPath,
    ].filter((item): item is string => typeof item === 'string' && item.length > 0);

    for (const appPath of candidates) {
      if (await this.fileExists(this.hostExecutablePath(appPath))) {
        try {
          this.showItemInFolder(appPath);
          return { ok: true };
        } catch (err: unknown) {
          return {
            ok: false,
            message: err instanceof Error ? err.message : '在访达中定位 SpacefoldHost.app 失败',
          };
        }
      }
    }

    return {
      ok: false,
      message: '未找到已安装的 SpacefoldHost.app，请先点击「安装内置远控核心」',
    };
  }

  async launchRemoteDesktop(ip: string): Promise<RustDeskLaunchResult> {
    const trimmed = ip.trim();
    if (!isValidIpAddress(trimmed)) {
      return {
        ok: false,
        message: '目标 IP 地址无效，仅允许直连合法的 IPv4 / IPv6 地址',
      };
    }

    // Priority 1: self-hosted embedded SpacefoldHost.app (works even after uninstalling official RustDesk.app)
    const embeddedExe = await this.resolveEmbeddedExecutable();
    if (embeddedExe !== null) {
      try {
        await this.spawnDetached(embeddedExe, ['--connect', trimmed]);
        return { ok: true, target: `spacefold-host://${formatIpForUrl(trimmed)}` };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : '拉起内置 SpacefoldHost 远控失败';
        return { ok: false, message: msg };
      }
    }

    // Priority 2: fallback to system RustDesk.app URL scheme
    const systemApp = await this.findSystemApp();
    if (systemApp === null) {
      return {
        ok: false,
        message:
          '未检测到 Spacefold 内置远控核心或 /Applications/RustDesk.app，请先在设置页安装内置远控核心',
      };
    }

    const target = `rustdesk://${formatIpForUrl(trimmed)}`;
    try {
      await this.openExternal(target);
      return { ok: true, target };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '拉起 RustDesk 失败';
      return { ok: false, message: msg };
    }
  }

  async getAccessConfig(): Promise<RustDeskAccessConfig> {
    let diskParsed: { readonly directServerEnabled: boolean; readonly ipWhitelist: string[] } | null =
      null;
    let fileExists = false;

    try {
      const raw = await readFile(this.configPath, 'utf8');
      diskParsed = parseRustDesk2TomlAccessConfig(raw);
      fileExists = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }

    if (this.ipcClient !== null) {
      const liveOptions = await this.ipcClient.getOptions().catch(() => null);
      if (liveOptions !== null) {
        const parsed = parseRustDeskOptionsAccessConfig(liveOptions);
        return {
          directServerEnabled: parsed.directServerEnabled,
          ipWhitelist: parsed.ipWhitelist,
          configPath: this.configPath,
          fileExists,
        };
      }
    }

    return {
      directServerEnabled: diskParsed?.directServerEnabled ?? false,
      ipWhitelist: diskParsed?.ipWhitelist ?? [],
      configPath: this.configPath,
      fileExists,
    };
  }

  async updateAccessConfig(
    rawInput: UpdateRustDeskAccessConfigInput,
  ): Promise<UpdateRustDeskAccessConfigResult> {
    const parsedInput = UpdateRustDeskAccessConfigInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      return {
        ok: false,
        message: parsedInput.error.issues[0]?.message ?? '远控访问配置参数无效',
      };
    }

    let normalizedWhitelist: string[] | undefined;
    if (parsedInput.data.ipWhitelist !== undefined) {
      const dedup = new Set<string>();
      normalizedWhitelist = [];
      for (const rawEntry of parsedInput.data.ipWhitelist) {
        const trimmed = rawEntry.trim();
        if (trimmed.length === 0) continue;
        const valid = normalizeRustDeskWhitelistEntry(trimmed);
        if (!valid) {
          return {
            ok: false,
            message: `无效的 IP 或 CIDR 网段：${trimmed}（示例：100.64.0.10 或 100.64.0.0/10）`,
          };
        }
        if (!dedup.has(valid)) {
          dedup.add(valid);
          normalizedWhitelist.push(valid);
        }
      }
    }

    const executeWrite = async (): Promise<UpdateRustDeskAccessConfigResult> => {
      const status = await this.getStatus();
      const isMacManagedDaemon =
        this.platform === 'darwin' &&
        (status.engine === 'embedded-host' || status.engine === 'system');

      // Primary path: update live RustDesk --server through its official main IPC (`Data::Options`).
      // Directly editing user RustDesk2.toml + restarting `--server` fails on macOS because the root
      // LaunchDaemon (`service`) immediately overwrites user RustDesk2.toml via `SyncConfig` on boot.
      // Updating via main IPC mutates `--server` in place, writes user RustDesk2.toml synchronously,
      // takes effect immediately without restart, and lets `--server`'s background watch loop sync
      // the new config up to the root `service` daemon cleanly without elevation.
      if (this.ipcClient !== null) {
        let liveOptions: Record<string, string> | null;
        try {
          liveOptions = await this.ipcClient.getOptions();
        } catch (err: unknown) {
          return {
            ok: false,
            message:
              err instanceof Error
                ? `读取远控核心当前配置失败：${err.message}`
                : '读取远控核心当前配置失败',
          };
        }

        if (liveOptions === null && isMacManagedDaemon) {
          const started = await this.ensureUserServerIpcReady(status.engine);
          if (started.ok) {
            liveOptions = started.options;
          } else if (started.errorMessage) {
            return { ok: false, message: started.errorMessage };
          }
        }

        if (liveOptions !== null) {
          return this.applyAccessConfigViaIpc(
            liveOptions,
            parsedInput.data.directServerEnabled,
            normalizedWhitelist,
          );
        }

        if (isMacManagedDaemon) {
          return {
            ok: false,
            message:
              '无法连接远控核心 IPC 通道，当前修改无法持久同步到系统守护。请先点击「重启远控服务」后再保存。',
          };
        }
      }

      // Offline / pre-install / non-macOS / isolated configPath fallback: atomic file write.
      let existingContent = '';
      let existingMode = 0o600;
      try {
        existingContent = await readFile(this.configPath, 'utf8');
        const info = await stat(this.configPath).catch(() => null);
        if (info) {
          existingMode = info.mode & 0o777;
        }
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT') {
          return {
            ok: false,
            message: err instanceof Error ? `读取远控配置文件失败：${err.message}` : '读取远控配置文件失败',
          };
        }
      }

      const nextContent = updateRustDesk2TomlOptions(existingContent, {
        directServerEnabled: parsedInput.data.directServerEnabled,
        ipWhitelist: normalizedWhitelist,
      });

      const parentDir = dirname(this.configPath);
      const tmpPath = `${this.configPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
      try {
        await mkdir(parentDir, { recursive: true, mode: 0o700 });
        await writeFile(tmpPath, nextContent, { encoding: 'utf8', mode: existingMode });
        await chmod(tmpPath, existingMode).catch(() => undefined);
        await rename(tmpPath, this.configPath);
      } catch (err: unknown) {
        await unlink(tmpPath).catch(() => undefined);
        return {
          ok: false,
          message: err instanceof Error ? `写入远控配置文件失败：${err.message}` : '写入远控配置文件失败',
        };
      }

      const updated = parseRustDesk2TomlAccessConfig(nextContent);
      const config: RustDeskAccessConfig = {
        directServerEnabled: updated.directServerEnabled,
        ipWhitelist: updated.ipWhitelist,
        configPath: this.configPath,
        fileExists: true,
      };

      const warning =
        this.platform !== 'darwin'
          ? '配置已写入，请在当前平台手动重启远控服务使其生效'
          : isMacManagedDaemon
            ? '配置已写入本地文件；当前未连接远控核心 IPC，请确认守护配置同步状态'
            : '配置已写入，安装并启动远控核心后将自动加载新白名单';

      return {
        ok: true,
        config,
        reloaded: false,
        warning,
      };
    };

    const run = this.configWriteQueue.then(executeWrite, executeWrite);
    this.configWriteQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async ensureUserServerIpcReady(
    engine: RustDeskEngine,
  ): Promise<
    | { readonly ok: true; readonly options: Record<string, string> }
    | { readonly ok: false; readonly errorMessage?: string }
  > {
    if (this.ipcClient === null) {
      return { ok: false };
    }
    const uid = this.getUid();
    const label =
      engine === 'embedded-host'
        ? EMBEDDED_SERVER_LABEL
        : engine === 'system'
          ? LEGACY_SERVER_LABEL
          : null;
    if (!label || uid === null || !Number.isInteger(uid) || uid < 0) {
      return { ok: false };
    }

    try {
      await this.runCommand('/bin/launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], 10_000);
    } catch {
      return { ok: false };
    }

    for (let attempt = 0; attempt < 8; attempt += 1) {
      await this.sleep(500);
      try {
        const probed = await this.ipcClient.getOptions();
        if (probed !== null) {
          // Wait briefly for `--server`'s initial `wait_initial_config_sync()` (`sync config from root`)
          // to settle before mutating options so our update is pushed UP to root instead of overwritten.
          await this.sleep(800);
          const settled = await this.ipcClient.getOptions();
          if (settled !== null) {
            return { ok: true, options: settled };
          }
        }
      } catch (err: unknown) {
        return {
          ok: false,
          errorMessage:
            err instanceof Error
              ? `等待远控核心 IPC 就绪失败：${err.message}`
              : '等待远控核心 IPC 就绪失败',
        };
      }
    }

    return { ok: false };
  }

  private async applyAccessConfigViaIpc(
    initialOptions: Record<string, string>,
    directServerEnabled: boolean | undefined,
    normalizedWhitelist: string[] | undefined,
  ): Promise<UpdateRustDeskAccessConfigResult> {
    if (this.ipcClient === null) {
      return { ok: false, message: '远控核心 IPC 客户端未初始化' };
    }

    const initialParsed = parseRustDeskOptionsAccessConfig(initialOptions);
    const expected = {
      directServerEnabled: directServerEnabled ?? initialParsed.directServerEnabled,
      ipWhitelist: normalizedWhitelist ?? initialParsed.ipWhitelist,
    };

    let currentOptions = { ...initialOptions };
    let verified = false;

    // Apply & verify persistence across RustDesk's 0.3s root-sync cycle; retry once on initial-sync race.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const nextOptions: Record<string, string> = { ...currentOptions };
      if (directServerEnabled !== undefined) {
        if (directServerEnabled) {
          nextOptions['direct-server'] = 'Y';
        } else {
          delete nextOptions['direct-server'];
        }
      }
      if (normalizedWhitelist !== undefined) {
        if (normalizedWhitelist.length > 0) {
          nextOptions['whitelist'] = normalizedWhitelist.join(',');
        } else {
          delete nextOptions['whitelist'];
        }
      }

      const setRes = await this.ipcClient.setOptions(nextOptions);
      if (!setRes.ok) {
        return {
          ok: false,
          message: `保存远控访问配置失败：${setRes.message}`,
        };
      }

      // Allow `--server`'s `sync_and_watch_config_dir` loop (0.3s interval) to flush to root `service`
      // and catch any unexpected revert from the root daemon.
      await this.sleep(600);

      let confirmedOptions: Record<string, string> | null;
      try {
        confirmedOptions = await this.ipcClient.getOptions();
      } catch (err: unknown) {
        return {
          ok: false,
          message:
            err instanceof Error
              ? `校验远控核心配置持久化失败：${err.message}`
              : '校验远控核心配置持久化失败',
        };
      }

      if (
        confirmedOptions !== null &&
        matchesAccessConfig(parseRustDeskOptionsAccessConfig(confirmedOptions), expected)
      ) {
        verified = true;
        break;
      }

      if (confirmedOptions !== null) {
        currentOptions = { ...confirmedOptions };
      }
    }

    if (!verified) {
      return {
        ok: false,
        message:
          '远控核心已接收配置但未能持久保留（可能被系统守护覆盖或策略锁定），请重启远控服务后重试',
      };
    }

    const fileExists = await access(this.configPath).then(
      () => true,
      () => false,
    );
    const config: RustDeskAccessConfig = {
      directServerEnabled: expected.directServerEnabled,
      ipWhitelist: [...expected.ipWhitelist],
      configPath: this.configPath,
      fileExists,
    };

    // RustDesk's `direct_server` loop polls `direct-server` every <= 1s without needing a restart.
    if (expected.directServerEnabled) {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (await this.probePort21118().catch(() => false)) {
          return { ok: true, config, reloaded: true };
        }
        await this.sleep(400);
      }
      return {
        ok: true,
        config,
        reloaded: false,
        warning: '配置已同步至远控核心，但 21118 直连端口尚未就绪，可稍后点击刷新确认',
      };
    }

    // When disabling direct-server, briefly wait for `:21118` to close so UI reflects the new state immediately.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!(await this.probePort21118().catch(() => false))) {
        break;
      }
      await this.sleep(400);
    }

    return { ok: true, config, reloaded: true };
  }
}
