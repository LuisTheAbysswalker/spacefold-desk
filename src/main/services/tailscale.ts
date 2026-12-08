import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  ActionResult,
  TailscaleDaemonInfo,
  TailscaleEngine,
  TailscalePeer,
  TailscalePingResult,
  TailscaleState,
} from '../../shared/types';
import {
  escapeAppleScriptString,
  isValidIpAddress,
  shellSingleQuote,
} from './net-validation';

const execFileAsync = promisify(execFile);

export const EMBEDDED_SOCKET_PATH = '/var/run/spacefold-tailscaled.sock';
export const EMBEDDED_LAUNCH_DAEMON_LABEL = 'com.spacefold.tailscaled';
export const EMBEDDED_PLIST_PATH = `/Library/LaunchDaemons/${EMBEDDED_LAUNCH_DAEMON_LABEL}.plist`;
export const EMBEDDED_STATE_DIR = '/Library/Application Support/Spacefold/tailscaled';
export const EMBEDDED_INSTALLED_BIN_DIR = '/Library/Application Support/Spacefold/bin';
export const EMBEDDED_LOG_DIR = '/Library/Logs/Spacefold';
export const DEFAULT_STATUS_CACHE_TTL_MS = 1500;

const SYSTEM_TAILSCALE_PATHS = [
  '/usr/local/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
];

const RawTailscaleNodeSchema = z.object({
  ID: z.union([z.string(), z.number()]).optional(),
  HostName: z.string().optional(),
  DNSName: z.string().optional(),
  OS: z.string().optional(),
  TailscaleIPs: z.array(z.string()).nullable().optional(),
  Online: z.boolean().optional(),
  Active: z.boolean().optional(),
  CurAddr: z.string().optional(),
  Relay: z.string().optional(),
});

const RawTailscaleStatusSchema = z.object({
  BackendState: z.string().optional(),
  AuthURL: z.string().optional(),
  MagicDNSSuffix: z.string().optional(),
  CurrentTailnet: z
    .object({
      Name: z.string().optional(),
      MagicDNSSuffix: z.string().optional(),
    })
    .nullable()
    .optional(),
  Self: RawTailscaleNodeSchema.nullable().optional(),
  Peer: z.record(z.string(), RawTailscaleNodeSchema).nullable().optional(),
});

const RawLocalApiPingSchema = z.object({
  IP: z.string().optional(),
  Endpoint: z.string().optional(),
  DERPRegionID: z.number().optional(),
  DERPRegionCode: z.string().optional(),
  LatencySeconds: z.number().optional(),
  Err: z.string().optional(),
});

export interface LocalApiResponse {
  statusCode: number;
  body: string;
}

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
}

export interface TailscaleServiceDeps {
  resourcesBinDir?: string;
  socketPath?: string;
  plistPath?: string;
  systemCliPaths?: string[];
  fileExists?: (path: string) => Promise<boolean>;
  localApiRequest?: (options: {
    socketPath: string;
    method: 'GET' | 'POST' | 'PATCH';
    path: string;
    body?: string;
    timeoutMs: number;
  }) => Promise<LocalApiResponse>;
  runCommand?: (
    cmd: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<ExecCommandResult>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  statusCacheTtlMs?: number;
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

function defaultLocalApiRequest(options: {
  socketPath: string;
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  body?: string;
  timeoutMs: number;
}): Promise<LocalApiResponse> {
  return new Promise((resolve, reject) => {
    const bodyBuf = options.body !== undefined ? Buffer.from(options.body, 'utf8') : null;
    const headers: Record<string, string | number> = {
      Host: 'local-tailscaled.sock',
    };
    if (bodyBuf !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = bodyBuf.length;
    }

    const req = httpRequest(
      {
        socketPath: options.socketPath,
        path: options.path,
        method: options.method,
        headers,
        timeout: options.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Tailscale LocalAPI request timed out after ${options.timeoutMs}ms`));
    });
    req.on('error', (err) => {
      reject(err);
    });

    if (bodyBuf !== null) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickPrimaryIp(ips: string[] | null | undefined): { primary: string; all: string[] } {
  const list = (ips ?? []).filter((ip) => ip.length > 0);
  const ipv4 = list.find((ip) => !ip.includes(':'));
  return {
    primary: ipv4 ?? list[0] ?? '',
    all: list,
  };
}

function normalizeNode(
  raw: z.infer<typeof RawTailscaleNodeSchema>,
  fallbackId: string,
  isSelf: boolean,
): TailscalePeer {
  const { primary, all } = pickPrimaryIp(raw.TailscaleIPs);
  const dnsName = (raw.DNSName ?? '').replace(/\.$/, '');
  const hostName = raw.HostName && raw.HostName.length > 0 ? raw.HostName : dnsName.split('.')[0] ?? primary;
  return {
    id: raw.ID !== undefined ? String(raw.ID) : fallbackId,
    hostName,
    dnsName,
    os: raw.OS ?? 'unknown',
    ip: primary,
    allIps: all,
    online: Boolean(raw.Online),
    active: Boolean(raw.Active),
    curAddr: raw.CurAddr ?? '',
    relay: raw.Relay ?? '',
    isSelf,
  };
}

/**
 * Parses Tailscale status JSON (from either LocalAPI or `tailscale status --json`)
 * into a strongly typed TailscaleState.
 */
export function parseTailscaleStatusJson(
  rawJson: string,
  engine: TailscaleEngine,
  nowMs: number = Date.now(),
): TailscaleState {
  let unknownJson: unknown;
  try {
    unknownJson = JSON.parse(rawJson);
  } catch {
    return {
      status: 'error',
      message: 'Tailscale 状态 JSON 解析失败',
    };
  }

  const parsed = RawTailscaleStatusSchema.safeParse(unknownJson);
  if (!parsed.success) {
    return {
      status: 'error',
      message: `Tailscale 状态格式异常: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
    };
  }

  const data = parsed.data;
  const backendState = data.BackendState ?? 'Unknown';
  const authUrl = data.AuthURL && data.AuthURL.trim().length > 0 ? data.AuthURL.trim() : null;

  if (backendState === 'NeedsLogin' || backendState === 'NeedsMachineAuth') {
    return {
      status: 'needs_login',
      engine,
      authUrl,
      message:
        backendState === 'NeedsMachineAuth'
          ? '节点等待 Tailnet 管理员批准接入'
          : 'Tailscale 尚未登录，请点击登录完成授权',
    };
  }

  if (backendState === 'Stopped' || backendState === 'NoState' || backendState === 'Starting') {
    return {
      status: 'stopped',
      engine,
      backendState,
      message:
        backendState === 'Starting'
          ? 'Tailscale 引擎正在启动...'
          : 'Tailscale 当前已暂停连接',
    };
  }

  if (backendState !== 'Running') {
    return {
      status: 'error',
      message: `Tailscale 处于异常状态: ${backendState}`,
    };
  }

  const selfPeer = data.Self ? normalizeNode(data.Self, 'self', true) : null;
  const peers: TailscalePeer[] = [];
  if (data.Peer) {
    for (const [key, peerRaw] of Object.entries(data.Peer)) {
      const normalized = normalizeNode(peerRaw, key, false);
      if (normalized.ip.length > 0) {
        peers.push(normalized);
      }
    }
  }

  // Sort: online first, active connections first, then alphabetically by hostname
  peers.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return a.hostName.localeCompare(b.hostName);
  });

  const magicDnsSuffix = (
    data.CurrentTailnet?.MagicDNSSuffix ??
    data.MagicDNSSuffix ??
    ''
  ).replace(/\.$/, '');
  const tailnetName = data.CurrentTailnet?.Name ?? magicDnsSuffix ?? 'Tailnet';

  return {
    status: 'ready',
    engine,
    backendState,
    tailnetName,
    magicDnsSuffix,
    self: selfPeer,
    peers,
    updatedAt: nowMs,
  };
}

/**
 * Parses `tailscale ping --c=1` text output into TailscalePingResult.
 */
export function parseTailscalePingOutput(ip: string, stdout: string, stderr: string = ''): TailscalePingResult {
  const combined = `${stdout}\n${stderr}`.trim();
  const lines = combined.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  for (const line of lines) {
    // e.g. "pong from host (100.x.x.x) via 192.168.1.5:41641 in 2.34ms"
    // or   "pong from host (100.x.x.x) via DERP(tok) in 42ms"
    const pongMatch = /pong from .*? via (.+?) in (\d+(?:\.\d+)?)\s*(ms|µs|us|s)\b/i.exec(line);
    if (pongMatch) {
      const via = (pongMatch[1] ?? '').trim();
      const rawVal = Number(pongMatch[2] ?? '0');
      const unit = (pongMatch[3] ?? 'ms').toLowerCase();
      let latencyMs = rawVal;
      if (unit === 's') {
        latencyMs = rawVal * 1000;
      } else if (unit === 'us' || unit === 'µs') {
        latencyMs = rawVal / 1000;
      }
      const roundedMs = Math.round(latencyMs * 10) / 10;

      const derpMatch = /^DERP\(([^)]+)\)$/i.exec(via);
      if (derpMatch) {
        return {
          status: 'ok',
          ip,
          latencyMs: roundedMs,
          direct: false,
          endpoint: '',
          derpRegion: (derpMatch[1] ?? '').trim(),
        };
      }
      return {
        status: 'ok',
        ip,
        latencyMs: roundedMs,
        direct: true,
        endpoint: via,
        derpRegion: '',
      };
    }

    if (/is local Tailscale IP/i.test(line)) {
      return {
        status: 'ok',
        ip,
        latencyMs: 0.1,
        direct: true,
        endpoint: 'local',
        derpRegion: '',
      };
    }
  }

  return {
    status: 'error',
    ip,
    message: lines[lines.length - 1] ?? '测速超时或节点不可达',
  };
}

/**
 * Parses LocalAPI `POST /localapi/v0/ping` JSON response.
 */
export function parseLocalApiPingJson(ip: string, body: string): TailscalePingResult {
  let unknownJson: unknown;
  try {
    unknownJson = JSON.parse(body);
  } catch {
    return { status: 'error', ip, message: 'LocalAPI Ping 响应解析失败' };
  }

  const parsed = RawLocalApiPingSchema.safeParse(unknownJson);
  if (!parsed.success) {
    return { status: 'error', ip, message: 'LocalAPI Ping 响应结构无效' };
  }

  const data = parsed.data;
  if (data.Err && data.Err.trim().length > 0) {
    return { status: 'error', ip, message: data.Err.trim() };
  }

  const latencyMs = Math.round((data.LatencySeconds ?? 0) * 1000 * 10) / 10;
  const endpoint = data.Endpoint ?? '';
  const derpRegion = data.DERPRegionCode ?? '';
  const direct = endpoint.length > 0 && derpRegion.length === 0;

  return {
    status: 'ok',
    ip: data.IP && data.IP.length > 0 ? data.IP : ip,
    latencyMs,
    direct,
    endpoint,
    derpRegion,
  };
}

/**
 * Generates the macOS LaunchDaemon plist for Spacefold's embedded utun tailscaled.
 */
export function buildLaunchDaemonPlist(binaryPath: string): string {
  const escapedBin = escapeXml(binaryPath);
  const escapedSock = escapeXml(EMBEDDED_SOCKET_PATH);
  const escapedStateDir = escapeXml(EMBEDDED_STATE_DIR);
  const escapedLogOut = escapeXml(`${EMBEDDED_LOG_DIR}/tailscaled.stdout.log`);
  const escapedLogErr = escapeXml(`${EMBEDDED_LOG_DIR}/tailscaled.stderr.log`);

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${EMBEDDED_LAUNCH_DAEMON_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapedBin}</string>
    <string>--tun=utun</string>
    <string>--socket=${escapedSock}</string>
    <string>--statedir=${escapedStateDir}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapedLogOut}</string>
  <key>StandardErrorPath</key>
  <string>${escapedLogErr}</string>
</dict>
</plist>
`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export class TailscaleService {
  private readonly resourcesBinDir: string;
  private readonly socketPath: string;
  private readonly plistPath: string;
  private readonly systemCliPaths: string[];
  private readonly fileExists: (path: string) => Promise<boolean>;
  private readonly localApiRequest: NonNullable<TailscaleServiceDeps['localApiRequest']>;
  private readonly runCommand: NonNullable<TailscaleServiceDeps['runCommand']>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly statusCacheTtlMs: number;

  private statusCache: { value: TailscaleState; expiresAt: number } | null = null;
  private inFlightStatus: { promise: Promise<TailscaleState>; generation: number } | null = null;
  private statusGeneration = 0;

  constructor(deps: TailscaleServiceDeps = {}) {
    this.resourcesBinDir = deps.resourcesBinDir ?? join(process.cwd(), 'resources', 'bin');
    this.socketPath = deps.socketPath ?? EMBEDDED_SOCKET_PATH;
    this.plistPath = deps.plistPath ?? EMBEDDED_PLIST_PATH;
    this.systemCliPaths = deps.systemCliPaths ?? SYSTEM_TAILSCALE_PATHS;
    this.fileExists = deps.fileExists ?? defaultFileExists;
    this.localApiRequest = deps.localApiRequest ?? defaultLocalApiRequest;
    this.runCommand = deps.runCommand ?? defaultRunCommand;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? (() => Date.now());
    this.statusCacheTtlMs = deps.statusCacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS;
  }

  invalidateStatusCache(): void {
    this.statusGeneration += 1;
    this.statusCache = null;
    this.inFlightStatus = null;
  }

  private get bundledDaemonPath(): string {
    return join(this.resourcesBinDir, 'spacefold-tailscaled');
  }

  private get bundledCliPath(): string {
    return join(this.resourcesBinDir, 'spacefold-tailscale');
  }

  private async findSystemCli(): Promise<string | null> {
    for (const candidate of this.systemCliPaths) {
      if (await this.fileExists(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private async isEmbeddedDaemonResponsive(): Promise<boolean> {
    const socketExists = await this.fileExists(this.socketPath);
    if (!socketExists) {
      return false;
    }
    try {
      const res = await this.localApiRequest({
        socketPath: this.socketPath,
        method: 'GET',
        path: '/localapi/v0/status',
        timeoutMs: 2500,
      });
      return res.statusCode >= 200 && res.statusCode < 500;
    } catch {
      return false;
    }
  }

  async getDaemonInfo(): Promise<TailscaleDaemonInfo> {
    const [daemonBinExists, installedBinExists, plistExists, daemonRunning, systemCli] =
      await Promise.all([
        this.fileExists(this.bundledDaemonPath),
        this.fileExists(join(EMBEDDED_INSTALLED_BIN_DIR, 'spacefold-tailscaled')),
        this.fileExists(this.plistPath),
        this.isEmbeddedDaemonResponsive(),
        this.findSystemCli(),
      ]);

    const binaryBuilt = daemonBinExists || installedBinExists;
    const systemTailscaleDetected = systemCli !== null;

    let activeEngine: TailscaleEngine = 'none';
    if (daemonRunning) {
      activeEngine = 'embedded-daemon';
    } else if (systemTailscaleDetected) {
      activeEngine = 'system';
    }

    return {
      activeEngine,
      binaryBuilt,
      launchDaemonInstalled: plistExists,
      launchDaemonRunning: daemonRunning,
      systemTailscaleDetected,
      socketPath: daemonRunning ? this.socketPath : null,
    };
  }

  async getStatus(options?: { forceRefresh?: boolean }): Promise<TailscaleState> {
    const forceRefresh = options?.forceRefresh === true;
    if (forceRefresh) {
      this.invalidateStatusCache();
    } else {
      if (this.statusCache !== null && this.now() < this.statusCache.expiresAt) {
        return this.statusCache.value;
      }
      if (this.inFlightStatus !== null) {
        return this.inFlightStatus.promise;
      }
    }

    const generation = this.statusGeneration;
    const promise = this.fetchStatusUncached()
      .then((state) => {
        if (this.statusGeneration === generation && this.statusCacheTtlMs > 0) {
          this.statusCache = {
            value: state,
            expiresAt: this.now() + this.statusCacheTtlMs,
          };
        }
        return state;
      })
      .finally(() => {
        if (this.inFlightStatus?.promise === promise) {
          this.inFlightStatus = null;
        }
      });

    this.inFlightStatus = { promise, generation };
    return promise;
  }

  private async fetchStatusUncached(): Promise<TailscaleState> {
    if (await this.fileExists(this.socketPath)) {
      try {
        const res = await this.localApiRequest({
          socketPath: this.socketPath,
          method: 'GET',
          path: '/localapi/v0/status',
          timeoutMs: 6000,
        });
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return parseTailscaleStatusJson(res.body, 'embedded-daemon', this.now());
        }
        if (res.statusCode >= 300 && res.statusCode < 500) {
          return {
            status: 'error',
            message: `内置 Tailscale 守护进程返回 HTTP ${res.statusCode}`,
          };
        }
        // Status >= 500 or 0: treat embedded daemon as unresponsive and fall back to system CLI
      } catch {
        // Socket exists on disk but daemon is unreachable: fall back to system CLI
      }
    }

    const systemCli = await this.findSystemCli();
    if (systemCli === null) {
      return {
        status: 'not_installed',
        message: '未检测到 Spacefold 内置守护进程或系统 Tailscale，请在设置页一键安装内置守护进程',
      };
    }

    try {
      const { stdout } = await this.runCommand(systemCli, ['status', '--json'], 8000);
      return parseTailscaleStatusJson(stdout, 'system', this.now());
    } catch (err: unknown) {
      const msg = extractExecErrorMessage(err);
      if (/not logged in|Logged out|NeedsLogin/i.test(msg)) {
        return {
          status: 'needs_login',
          engine: 'system',
          authUrl: null,
          message: '系统 Tailscale 尚未登录',
        };
      }
      if (/stopped|not running|failed to connect to local tailscaled/i.test(msg)) {
        return {
          status: 'stopped',
          engine: 'system',
          backendState: 'Stopped',
          message: '系统 Tailscale 服务当前未运行',
        };
      }
      return {
        status: 'error',
        message: `读取系统 Tailscale 状态失败: ${msg}`,
      };
    }
  }

  async getLocalIp(): Promise<string | null> {
    const state = await this.getStatus();
    if (state.status === 'ready' && state.self && state.self.ip.length > 0) {
      return state.self.ip;
    }
    return null;
  }

  async pingPeer(ip: string): Promise<TailscalePingResult> {
    const trimmed = ip.trim();
    if (!isValidIpAddress(trimmed)) {
      return {
        status: 'error',
        ip: trimmed,
        message: 'IP 地址格式无效',
      };
    }

    if (await this.isEmbeddedDaemonResponsive()) {
      try {
        const res = await this.localApiRequest({
          socketPath: this.socketPath,
          method: 'POST',
          path: `/localapi/v0/ping?ip=${encodeURIComponent(trimmed)}&type=disco`,
          timeoutMs: 8000,
        });
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return parseLocalApiPingJson(trimmed, res.body);
        }
        return {
          status: 'error',
          ip: trimmed,
          message: res.body.trim() || `Ping 请求失败 (HTTP ${res.statusCode})`,
        };
      } catch (err: unknown) {
        return {
          status: 'error',
          ip: trimmed,
          message: err instanceof Error ? err.message : '测速超时',
        };
      }
    }

    const systemCli = await this.findSystemCli();
    if (systemCli === null) {
      return {
        status: 'error',
        ip: trimmed,
        message: '未检测到可用的 Tailscale 引擎',
      };
    }

    try {
      const { stdout, stderr } = await this.runCommand(
        systemCli,
        ['ping', '--c=1', '--timeout=6s', '--', trimmed],
        8000,
      );
      return parseTailscalePingOutput(trimmed, stdout, stderr);
    } catch (err: unknown) {
      return {
        status: 'error',
        ip: trimmed,
        message: extractExecErrorMessage(err),
      };
    }
  }

  async installEmbeddedDaemon(): Promise<ActionResult> {
    const daemonExists = await this.fileExists(this.bundledDaemonPath);
    if (!daemonExists) {
      return {
        ok: false,
        message: '未找到内置 spacefold-tailscaled 二进制文件，请先运行 scripts/build-tailscaled.sh 编译',
      };
    }

    const cliExists = await this.fileExists(this.bundledCliPath);
    const installedDaemonPath = join(EMBEDDED_INSTALLED_BIN_DIR, 'spacefold-tailscaled');
    const installedCliPath = join(EMBEDDED_INSTALLED_BIN_DIR, 'spacefold-tailscale');

    const plistContent = buildLaunchDaemonPlist(installedDaemonPath);
    let stagingDir: string | null = null;

    try {
      stagingDir = await mkdtemp(join(tmpdir(), 'spacefold-plist-'));
      await chmod(stagingDir, 0o700);
      const stagedPlistPath = join(stagingDir, `${EMBEDDED_LAUNCH_DAEMON_LABEL}.plist`);
      await writeFile(stagedPlistPath, plistContent, { encoding: 'utf8', mode: 0o600 });

      const supportDir = dirname(EMBEDDED_INSTALLED_BIN_DIR);
      const commands: string[] = [
        `mkdir -p ${shellSingleQuote(EMBEDDED_INSTALLED_BIN_DIR)} ${shellSingleQuote(EMBEDDED_STATE_DIR)} ${shellSingleQuote(EMBEDDED_LOG_DIR)}`,
        `chown root:wheel ${shellSingleQuote(supportDir)} ${shellSingleQuote(EMBEDDED_INSTALLED_BIN_DIR)}`,
        `chmod 755 ${shellSingleQuote(supportDir)} ${shellSingleQuote(EMBEDDED_INSTALLED_BIN_DIR)}`,
        `cp ${shellSingleQuote(this.bundledDaemonPath)} ${shellSingleQuote(installedDaemonPath)}`,
        `chown root:wheel ${shellSingleQuote(installedDaemonPath)}`,
        `chmod 755 ${shellSingleQuote(installedDaemonPath)}`,
      ];

      if (cliExists) {
        commands.push(
          `cp ${shellSingleQuote(this.bundledCliPath)} ${shellSingleQuote(installedCliPath)}`,
          `chown root:wheel ${shellSingleQuote(installedCliPath)}`,
          `chmod 755 ${shellSingleQuote(installedCliPath)}`,
        );
      }

      commands.push(
        `cp ${shellSingleQuote(stagedPlistPath)} ${shellSingleQuote(this.plistPath)}`,
        `chown root:wheel ${shellSingleQuote(this.plistPath)}`,
        `chmod 644 ${shellSingleQuote(this.plistPath)}`,
        `launchctl bootout system ${shellSingleQuote(this.plistPath)} 2>/dev/null || true`,
        `launchctl bootstrap system ${shellSingleQuote(this.plistPath)}`,
        `launchctl kickstart -k system/${EMBEDDED_LAUNCH_DAEMON_LABEL} 2>/dev/null || true`,
      );

      const shellScript = commands.join(' && ');
      const appleScript = `do shell script "${escapeAppleScriptString(shellScript)}" with administrator privileges`;
      await this.runCommand('/usr/bin/osascript', ['-e', appleScript], 60_000);

      // Poll up to 5 seconds for the Unix socket to become responsive
      for (let attempt = 0; attempt < 10; attempt += 1) {
        if (await this.isEmbeddedDaemonResponsive()) {
          return { ok: true };
        }
        await this.sleep(500);
      }

      return {
        ok: false,
        message: 'LaunchDaemon 已安装，但等待 /var/run/spacefold-tailscaled.sock 就绪超时，请检查 /Library/Logs/Spacefold/tailscaled.stderr.log',
      };
    } catch (err: unknown) {
      const msg = extractExecErrorMessage(err);
      if (/User canceled|-128/i.test(msg)) {
        return { ok: false, message: '已取消管理员授权安装' };
      }
      return { ok: false, message: `安装内置守护进程失败: ${msg}` };
    } finally {
      this.invalidateStatusCache();
      if (stagingDir !== null) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  async uninstallEmbeddedDaemon(): Promise<ActionResult> {
    try {
      const commands = [
        `launchctl bootout system ${shellSingleQuote(this.plistPath)} 2>/dev/null || true`,
        `rm -f ${shellSingleQuote(this.plistPath)} ${shellSingleQuote(this.socketPath)}`,
      ];
      const shellScript = commands.join(' && ');
      const appleScript = `do shell script "${escapeAppleScriptString(shellScript)}" with administrator privileges`;
      await this.runCommand('/usr/bin/osascript', ['-e', appleScript], 60_000);
      return { ok: true };
    } catch (err: unknown) {
      const msg = extractExecErrorMessage(err);
      if (/User canceled|-128/i.test(msg)) {
        return { ok: false, message: '已取消管理员授权卸载' };
      }
      return { ok: false, message: `卸载内置守护进程失败: ${msg}` };
    } finally {
      this.invalidateStatusCache();
    }
  }

  async startLogin(): Promise<{ ok: true; authUrl?: string } | { ok: false; message: string }> {
    this.invalidateStatusCache();
    try {
      if (await this.isEmbeddedDaemonResponsive()) {
        try {
          await this.localApiRequest({
            socketPath: this.socketPath,
            method: 'PATCH',
            path: '/localapi/v0/prefs',
            body: JSON.stringify({ WantRunning: true, WantRunningSet: true }),
            timeoutMs: 6000,
          });
          await this.localApiRequest({
            socketPath: this.socketPath,
            method: 'POST',
            path: '/localapi/v0/login-interactive',
            timeoutMs: 6000,
          });

          // Wait briefly for control plane to populate AuthURL
          for (let attempt = 0; attempt < 8; attempt += 1) {
            const status = await this.getStatus({ forceRefresh: true });
            if (status.status === 'needs_login' && status.authUrl) {
              return { ok: true, authUrl: status.authUrl };
            }
            if (status.status === 'ready') {
              return { ok: true };
            }
            await this.sleep(400);
          }
          return { ok: true };
        } catch (err: unknown) {
          return {
            ok: false,
            message: err instanceof Error ? err.message : '发起内置守护进程登录失败',
          };
        }
      }

      const systemCli = await this.findSystemCli();
      if (systemCli === null) {
        return { ok: false, message: '未检测到可用的 Tailscale 引擎' };
      }

      // First check if AuthURL is already present in status
      const current = await this.getStatus({ forceRefresh: true });
      if (current.status === 'needs_login' && current.authUrl) {
        return { ok: true, authUrl: current.authUrl };
      }

      try {
        const { stdout, stderr } = await this.runCommand(systemCli, ['up', '--timeout=5s'], 8000);
        const urlMatch = /https:\/\/login\.tailscale\.com\/\S+/i.exec(`${stdout}\n${stderr}`);
        if (urlMatch) {
          return { ok: true, authUrl: urlMatch[0] };
        }
        const after = await this.getStatus({ forceRefresh: true });
        if (after.status === 'needs_login' && after.authUrl) {
          return { ok: true, authUrl: after.authUrl };
        }
        return { ok: true };
      } catch (err: unknown) {
        const msg = extractExecErrorMessage(err);
        const urlMatch = /https:\/\/login\.tailscale\.com\/\S+/i.exec(msg);
        if (urlMatch) {
          return { ok: true, authUrl: urlMatch[0] };
        }
        return { ok: false, message: `拉起 Tailscale 登录失败: ${msg}` };
      }
    } finally {
      this.invalidateStatusCache();
    }
  }

  async setConnected(connected: boolean): Promise<ActionResult> {
    this.invalidateStatusCache();
    try {
      if (await this.isEmbeddedDaemonResponsive()) {
        try {
          const res = await this.localApiRequest({
            socketPath: this.socketPath,
            method: 'PATCH',
            path: '/localapi/v0/prefs',
            body: JSON.stringify({
              WantRunning: connected,
              WantRunningSet: true,
            }),
            timeoutMs: 8000,
          });
          if (res.statusCode >= 200 && res.statusCode < 300) {
            return { ok: true };
          }
          return {
            ok: false,
            message: res.body.trim() || `切换连接状态失败 (HTTP ${res.statusCode})`,
          };
        } catch (err: unknown) {
          return {
            ok: false,
            message: err instanceof Error ? err.message : '切换内置守护进程连接状态失败',
          };
        }
      }

      const systemCli = await this.findSystemCli();
      if (systemCli === null) {
        return { ok: false, message: '未检测到可用的 Tailscale 引擎' };
      }

      try {
        const args = connected ? ['up', '--timeout=8s'] : ['down'];
        await this.runCommand(systemCli, args, 10_000);
        return { ok: true };
      } catch (err: unknown) {
        return {
          ok: false,
          message: `切换系统 Tailscale 状态失败: ${extractExecErrorMessage(err)}`,
        };
      }
    } finally {
      this.invalidateStatusCache();
    }
  }
}

function extractExecErrorMessage(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const stderr = 'stderr' in err && typeof err.stderr === 'string' ? err.stderr.trim() : '';
    const stdout = 'stdout' in err && typeof err.stdout === 'string' ? err.stdout.trim() : '';
    const message = 'message' in err && typeof err.message === 'string' ? err.message.trim() : '';
    return stderr || stdout || message || '命令执行失败';
  }
  return String(err);
}
