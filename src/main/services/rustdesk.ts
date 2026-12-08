import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  MacPrivacyPaneSchema,
  type ActionResult,
  type MacPrivacyPane,
  type RustDeskEngine,
  type RustDeskLaunchResult,
  type RustDeskStatus,
} from '../../shared/types';
import {
  escapeAppleScriptString,
  formatIpForUrl,
  isValidIpAddress,
  shellSingleQuote,
} from './net-validation';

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
  platform?: NodeJS.Platform;
  getUid?: () => number | null;
  fileExists?: (path: string) => Promise<boolean>;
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
  private readonly platform: NodeJS.Platform;
  private readonly getUid: () => number | null;
  private readonly fileExists: (path: string) => Promise<boolean>;
  private readonly checkServiceRunning: () => Promise<boolean>;
  private readonly probePort21118: () => Promise<boolean>;
  private readonly checkMacPermissions: () => Promise<MacPermissionStatus>;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly showItemInFolder: (fullPath: string) => void;
  private readonly spawnDetached: (command: string, args: string[]) => Promise<void>;
  private readonly runCommand: NonNullable<RustDeskServiceDeps['runCommand']>;
  private readonly getLocalTailscaleIp: () => Promise<string | null>;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(deps: RustDeskServiceDeps = {}) {
    this.resourcesRuntimeDir =
      deps.resourcesRuntimeDir ?? join(process.cwd(), 'resources', 'runtime');
    this.embeddedHostAppPath = deps.embeddedHostAppPath ?? EMBEDDED_HOST_APP;
    this.servicePlistPath = deps.servicePlistPath ?? EMBEDDED_SERVICE_PLIST_PATH;
    this.serverPlistPath = deps.serverPlistPath ?? EMBEDDED_SERVER_PLIST_PATH;
    this.systemAppPaths = deps.systemAppPaths ?? DEFAULT_SYSTEM_RUSTDESK_APP_PATHS;
    this.platform = deps.platform ?? process.platform;
    this.getUid = deps.getUid ?? defaultGetUid;
    this.fileExists = deps.fileExists ?? defaultFileExists;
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
}
