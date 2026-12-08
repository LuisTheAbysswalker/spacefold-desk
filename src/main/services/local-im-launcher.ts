import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import {
  access,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  LocalImServiceActionResult,
  LocalImServiceLogsResult,
  LocalImServiceState,
  LocalImServiceStatus,
  LocalImStatus,
} from '../../shared/local-im-types';

const execFileAsync = promisify(execFile);

const MANAGED_PID_FILENAME = 'local-im-managed.json';
const DESK_LAUNCH_LOG_FILENAME = 'desk-launched.log';
const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LOG_TAIL_READ_BYTES = 64 * 1024;
const DEFAULT_STARTUP_TIMEOUT_MS = 12_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_STOP_TIMEOUT_MS = 4_000;
const MIN_NODE_MAJOR = 22;

const ManagedProcessRecordSchema = z.object({
  pid: z.number().int().positive(),
  projectPath: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
  logPath: z.string().min(1),
  processStartTime: z.string().min(1).optional(),
});
type ManagedProcessRecord = z.infer<typeof ManagedProcessRecordSchema>;

export interface ProjectValidationResult {
  readonly valid: boolean;
  readonly resolvedPath: string;
  readonly hasDistBuild: boolean;
  readonly hasTsxFallback: boolean;
  readonly error: string | null;
}

export interface NodeResolutionResult {
  readonly ok: true;
  readonly nodePath: string;
  readonly version: string;
  readonly major: number;
}

export interface NodeResolutionFailure {
  readonly ok: false;
  readonly message: string;
}

export interface LauncherChildLike {
  readonly pid?: number;
  once(event: 'error', listener: (err: Error) => void): this;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  unref(): void;
}

export interface LocalImLauncherOptions {
  readonly userDataPath: string;
  readonly initialProjectPath?: string;
  readonly getBridgeStatus: () => LocalImStatus;
  readonly refreshBridgeStatus: () => Promise<LocalImStatus>;
  readonly reconnectBridge: () => Promise<LocalImStatus>;
  readonly onServiceStatusChanged?: (status: LocalImServiceStatus) => void;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly startupTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly stopTimeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly probeNodeVersion?: (nodePath: string, env: NodeJS.ProcessEnv) => Promise<string | null>;
  readonly readProcessCommand?: (pid: number) => Promise<string | null>;
  readonly readProcessStartTime?: (pid: number) => Promise<string | null>;
  readonly signalProcess?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly spawnDetached?: (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
  ) => LauncherChildLike;
}

const SECRET_REDACTION_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(?:xox[a-z]-[A-Za-z0-9-]{8,}|xapp-[A-Za-z0-9-]{8,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,})\b/g,
  /\bbot\d{6,}:[A-Za-z0-9_-]{16,}\b/g,
  /((?:TOKEN|SECRET|API_KEY|PASSWORD|COOKIE)\s*[=:]\s*)([^\s'"`,;]+)/gi,
];

export function redactLauncherSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_REDACTION_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      if (typeof prefix === 'string' && prefix.length > 0 && pattern.source.startsWith('((')) {
        return `${prefix}[REDACTED]`;
      }
      if (match.toLowerCase().startsWith('bearer ')) {
        return 'Bearer [REDACTED]';
      }
      return '[REDACTED]';
    });
  }
  return out;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((res) => {
    const t = setTimeout(res, Math.max(0, ms));
    t.unref();
  });
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function parseNodeMajor(rawVersion: string): number | null {
  const m = /^v?(\d+)\./.exec(rawVersion.trim());
  if (!m) {
    return null;
  }
  const major = Number(m[1]);
  return Number.isInteger(major) && major > 0 ? major : null;
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a
    .replace(/^v/i, '')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = b
    .replace(/^v/i, '')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

async function defaultProbeNodeVersion(
  nodePath: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(nodePath, ['-v'], {
      env,
      timeout: 3_000,
    });
    const first = stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
    return first.length > 0 ? first : null;
  } catch {
    return null;
  }
}

async function defaultReadProcessCommand(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      timeout: 2_000,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

async function defaultReadProcessStartTime(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === 'win32') {
    return null;
  }
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      timeout: 2_000,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function defaultSignalProcess(pid: number, signal: NodeJS.Signals | 0): void {
  process.kill(pid, signal);
}

function defaultSpawnDetached(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
): LauncherChildLike {
  const logFd = openSync(options.logPath, 'a', 0o600);
  let child: ChildProcess;
  try {
    child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
  } finally {
    try {
      closeSync(logFd);
    } catch {
      // Ignore close errors
    }
  }
  return child;
}

export function buildEnrichedNodeEnv(
  homeDir: string,
  nodePath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const extraDirs = [
    dirname(nodePath),
    join(homeDir, '.local', 'bin'),
    join(homeDir, '.volta', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const currentPath = baseEnv.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin';
  const merged = [...extraDirs, ...currentPath.split(':').filter((p) => p.length > 0)];
  return {
    ...baseEnv,
    PATH: Array.from(new Set(merged)).join(':'),
    ADMIN_ENABLED: baseEnv.ADMIN_ENABLED || 'true',
    LOCAL_IM_ENABLED: baseEnv.LOCAL_IM_ENABLED || 'true',
  };
}

export async function validateLocalImProjectDir(
  rawPath: string,
  homeDir: string = osHomedir(),
): Promise<ProjectValidationResult> {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      resolvedPath: '',
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '尚未选择 local-im-agent 项目目录',
    };
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return {
      valid: false,
      resolvedPath: trimmed,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '项目路径包含非法控制字符',
    };
  }

  let candidate = trimmed;
  if (candidate === '~') {
    candidate = homeDir;
  } else if (candidate.startsWith('~/')) {
    candidate = join(homeDir, candidate.slice(2));
  }
  if (!isAbsolute(candidate)) {
    return {
      valid: false,
      resolvedPath: trimmed,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '请输入绝对路径（或以 ~/ 开头的路径）',
    };
  }

  let resolvedDir: string;
  try {
    resolvedDir = await realpath(resolve(candidate));
    const dirStat = await stat(resolvedDir);
    if (!dirStat.isDirectory()) {
      return {
        valid: false,
        resolvedPath: resolvedDir,
        hasDistBuild: false,
        hasTsxFallback: false,
        error: '所选路径不是有效目录',
      };
    }
  } catch {
    return {
      valid: false,
      resolvedPath: trimmed,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '项目目录不存在或无法访问',
    };
  }

  const pkgPath = join(resolvedDir, 'package.json');
  let pkgObj: { name?: unknown; scripts?: Record<string, unknown> };
  try {
    const rawPkg = await readFile(pkgPath, 'utf8');
    const parsed = JSON.parse(rawPkg) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('invalid package.json');
    }
    pkgObj = parsed as { name?: unknown; scripts?: Record<string, unknown> };
  } catch {
    return {
      valid: false,
      resolvedPath: resolvedDir,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '目录下缺少有效的 package.json，请确认选择的是 local-im-agent 项目根目录',
    };
  }

  const distEntry = join(resolvedDir, 'dist', 'index.js');
  const srcEntry = join(resolvedDir, 'src', 'index.ts');
  const tsxCli = join(resolvedDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const nodeModulesDir = join(resolvedDir, 'node_modules');

  const [hasDistBuild, hasSrcEntry, hasTsxCli, hasNodeModules] = await Promise.all([
    fileExists(distEntry),
    fileExists(srcEntry),
    fileExists(tsxCli),
    fileExists(nodeModulesDir),
  ]);

  const pkgName = typeof pkgObj.name === 'string' ? pkgObj.name.trim() : '';
  const hasStartScript =
    typeof pkgObj.scripts?.start === 'string' || typeof pkgObj.scripts?.dev === 'string';
  const looksLikeLocalIm = pkgName === 'local-im-agent' || ((hasDistBuild || hasSrcEntry) && hasStartScript);

  if (!looksLikeLocalIm) {
    return {
      valid: false,
      resolvedPath: resolvedDir,
      hasDistBuild,
      hasTsxFallback: hasSrcEntry && hasTsxCli,
      error: `目录 "${pkgName || resolvedDir}" 不像 local-im-agent 项目（缺少 dist/index.js 或 start 脚本）`,
    };
  }

  if (!hasNodeModules) {
    return {
      valid: false,
      resolvedPath: resolvedDir,
      hasDistBuild,
      hasTsxFallback: false,
      error: '项目尚未安装依赖（缺少 node_modules），请先执行 npm install && npm run build',
    };
  }

  const hasTsxFallback = hasSrcEntry && hasTsxCli;
  if (!hasDistBuild && !hasTsxFallback) {
    return {
      valid: false,
      resolvedPath: resolvedDir,
      hasDistBuild: false,
      hasTsxFallback: false,
      error: '未找到 dist/index.js（且缺少 tsx 依赖），请先在项目目录执行 npm run build',
    };
  }

  return {
    valid: true,
    resolvedPath: resolvedDir,
    hasDistBuild,
    hasTsxFallback,
    error: null,
  };
}

export async function resolveNode22Binary(options?: {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly probeNodeVersion?: (nodePath: string, env: NodeJS.ProcessEnv) => Promise<string | null>;
}): Promise<NodeResolutionResult | NodeResolutionFailure> {
  const homeDir = options?.homeDir ?? osHomedir();
  const env = options?.env ?? process.env;
  const probe = options?.probeNodeVersion ?? defaultProbeNodeVersion;

  const candidates: string[] = [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    join(homeDir, '.volta', 'bin', 'node'),
    join(homeDir, '.fnm', 'current', 'bin', 'node'),
    join(homeDir, '.asdf', 'shims', 'node'),
  ];

  // Discover nvm installed Node versions (highest semver first)
  const nvmDir = join(homeDir, '.nvm', 'versions', 'node');
  try {
    const entries = await readdir(nvmDir);
    const sorted = entries.filter((e) => /^v?\d+\./.test(e)).sort(compareSemverDesc);
    for (const ver of sorted) {
      candidates.push(join(nvmDir, ver, 'bin', 'node'));
    }
  } catch {
    // No nvm directory
  }

  // Append entries from PATH
  const pathEnv = env.PATH ?? '';
  for (const dir of pathEnv.split(':')) {
    const trimmed = dir.trim();
    if (trimmed.length > 0) {
      candidates.push(join(trimmed, 'node'));
    }
  }

  const seen = new Set<string>();
  let highestOlder: { version: string; major: number } | null = null;

  for (const candidate of candidates) {
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (!(await fileExists(candidate))) {
      continue;
    }
    const version = await probe(candidate, env);
    if (!version) {
      continue;
    }
    const major = parseNodeMajor(version);
    if (major === null) {
      continue;
    }
    if (major >= MIN_NODE_MAJOR) {
      return { ok: true, nodePath: candidate, version, major };
    }
    if (!highestOlder || major > highestOlder.major) {
      highestOlder = { version, major };
    }
  }

  if (highestOlder) {
    return {
      ok: false,
      message: `仅检测到 Node ${highestOlder.version}，local-im-agent 需要 Node ${MIN_NODE_MAJOR}+（请先升级 Node）`,
    };
  }
  return {
    ok: false,
    message: `未在本机找到 Node ${MIN_NODE_MAJOR}+ 可执行文件（已排查 Homebrew / nvm / volta / PATH）`,
  };
}

const AUTH_ERROR_CODES = new Set(['AUTH_REQUIRED', 'INVALID_TOKEN', 'UNAUTHORIZED', 'FORBIDDEN']);

function isAuthErrorStatus(status: LocalImStatus): boolean {
  if (status.errorCode && AUTH_ERROR_CODES.has(status.errorCode.toUpperCase())) {
    return true;
  }
  return Boolean(status.error && /\b(401|403)\b|令牌|token|未授权/i.test(status.error));
}

function isNodeOrTsxExecutableName(name: string): boolean {
  return (
    name === 'node' ||
    name === 'node.exe' ||
    name === 'tsx' ||
    name === 'tsx.cmd' ||
    /^node(?:v?\d+)?$/.test(name)
  );
}

export function isCommandMatchingProject(commandLine: string, projectPath: string): boolean {
  const trimmed = commandLine.trim();
  if (!trimmed) {
    return false;
  }

  // Require Node or tsx runtime as the process executable (reject vim/tail/cat/etc.).
  const rawFirstToken = trimmed.split(/\s+/)[0] ?? '';
  let execBase = basename(rawFirstToken.replace(/^['"]|['"]$/g, '')).toLowerCase();
  if (!isNodeOrTsxExecutableName(execBase) && trimmed.startsWith('/')) {
    // Support absolute paths to node containing spaces (e.g. "/Users/My Name/bin/node /proj/dist/index.js")
    const execCandidate = trimmed.split(/\s+(?=[-/])/)[0] ?? '';
    execBase = basename(execCandidate.replace(/^['"]|['"]$/g, '')).toLowerCase();
  }
  if (!isNodeOrTsxExecutableName(execBase)) {
    return false;
  }

  const normalizedCmd = trimmed.replace(/\\/g, '/').toLowerCase();
  const normalizedProj = projectPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

  const matchesTokenBoundary = (entry: string): boolean => {
    let fromIndex = 0;
    while (fromIndex < normalizedCmd.length) {
      const idx = normalizedCmd.indexOf(entry, fromIndex);
      if (idx === -1) {
        return false;
      }
      const before = idx === 0 ? ' ' : normalizedCmd[idx - 1];
      const after = normalizedCmd[idx + entry.length];
      const beforeOk = before === ' ' || before === '\t' || before === '"' || before === "'";
      const afterOk =
        after === undefined || after === ' ' || after === '\t' || after === '"' || after === "'";
      if (beforeOk && afterOk) {
        return true;
      }
      fromIndex = idx + 1;
    }
    return false;
  };

  if (normalizedProj.length > 0) {
    return (
      matchesTokenBoundary(`${normalizedProj}/dist/index.js`) ||
      matchesTokenBoundary(`${normalizedProj}/src/index.ts`)
    );
  }

  return (
    /(?:^|[\s/])dist\/index\.js(?:\s|$)/.test(normalizedCmd) ||
    /(?:^|[\s/])src\/index\.ts(?:\s|$)/.test(normalizedCmd)
  );
}

async function readTailLines(filePath: string, maxLines: number): Promise<string[]> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size === 0) {
      return [];
    }
    const readSize = Math.min(st.size, MAX_LOG_TAIL_READ_BYTES);
    const offset = Math.max(0, st.size - readSize);
    const buf = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await fh.read(buf, 0, readSize, offset);
    const rawText = buf.subarray(0, bytesRead).toString('utf8');
    const redacted = redactLauncherSecrets(rawText);
    const lines = redacted
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    return lines.slice(-Math.max(1, Math.min(300, maxLines)));
  } catch {
    return [];
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

export function extractCrashSummary(lines: readonly string[]): string {
  const meaningful = lines
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('=== Spacefold Desk launch'));
  if (meaningful.length === 0) {
    return '';
  }
  const errorLine = meaningful.find(
    (l) =>
      !/^at\s+/.test(l) &&
      /(?:^|\b)(?:Error|TypeError|SyntaxError|RangeError|Fatal|Exception|Missing|EADDRINUSE|EACCES|ENOENT)\b/i.test(
        l,
      ),
  );
  if (errorLine) {
    return errorLine;
  }
  const nonStack = meaningful.filter((l) => !/^at\s+/.test(l));
  if (nonStack.length > 0) {
    return nonStack.slice(-2).join(' | ');
  }
  return meaningful.slice(-2).join(' | ');
}

export class LocalImLauncherService {
  private readonly managedPidPath: string;
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly startupTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly stopTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly probeNodeVersion: (
    nodePath: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<string | null>;
  private readonly readProcessCommand: (pid: number) => Promise<string | null>;
  private readonly readProcessStartTime: (pid: number) => Promise<string | null>;
  private readonly signalProcess: (pid: number, signal: NodeJS.Signals | 0) => void;
  private readonly spawnDetached: (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
  ) => LauncherChildLike;

  private projectPath: string;
  private managed: ManagedProcessRecord | null = null;
  private state: LocalImServiceState = 'idle';
  private cachedNodePath: string | null = null;
  private cachedNodeVersion: string | null = null;
  private lastError: string | null = null;
  private opInFlight: Promise<unknown> | null = null;
  private disposed = false;

  constructor(private readonly options: LocalImLauncherOptions) {
    this.managedPidPath = join(options.userDataPath, MANAGED_PID_FILENAME);
    this.homeDir = options.homeDir ?? osHomedir();
    this.env = options.env ?? process.env;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.probeNodeVersion = options.probeNodeVersion ?? defaultProbeNodeVersion;
    this.readProcessCommand = options.readProcessCommand ?? defaultReadProcessCommand;
    this.readProcessStartTime = options.readProcessStartTime ?? defaultReadProcessStartTime;
    this.signalProcess = options.signalProcess ?? defaultSignalProcess;
    this.spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
    this.projectPath = (options.initialProjectPath ?? '').trim();
  }

  getProjectPath(): string {
    return this.projectPath;
  }

  async setProjectPath(rawPath: string): Promise<LocalImServiceStatus> {
    this.projectPath = rawPath.trim();
    this.lastError = null;
    const status = await this.getStatus();
    this.emitStatus(status);
    return status;
  }

  private emitStatus(status: LocalImServiceStatus): void {
    if (this.disposed) {
      return;
    }
    this.options.onServiceStatusChanged?.(status);
  }

  private async loadManagedRecord(): Promise<ManagedProcessRecord | null> {
    if (this.managed) {
      return this.managed;
    }
    try {
      const raw = await readFile(this.managedPidPath, 'utf8');
      const parsed = ManagedProcessRecordSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.managed = parsed.data;
        return parsed.data;
      }
    } catch {
      // No saved PID file
    }
    return null;
  }

  private async saveManagedRecord(record: ManagedProcessRecord): Promise<void> {
    this.managed = record;
    await mkdir(dirname(this.managedPidPath), { recursive: true });
    const tmpPath = `${this.managedPidPath}.tmp.${process.pid}.${this.now()}`;
    await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(tmpPath, this.managedPidPath);
  }

  private async clearManagedRecord(): Promise<void> {
    this.managed = null;
    await unlink(this.managedPidPath).catch(() => undefined);
  }

  private isPidSignallable(pid: number): boolean {
    try {
      this.signalProcess(pid, 0);
      return true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return code === 'EPERM';
    }
  }

  private signalManagedProcess(pid: number, signal: NodeJS.Signals): void {
    if (process.platform !== 'win32') {
      try {
        this.signalProcess(-pid, signal);
        return;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ESRCH') {
          throw err;
        }
        // Fallback to direct PID if process group does not exist
      }
    }
    this.signalProcess(pid, signal);
  }

  private async verifyRecordIdentity(
    record: ManagedProcessRecord,
  ): Promise<'match' | 'mismatch' | 'unverifiable'> {
    const cmd = await this.readProcessCommand(record.pid);
    if (!cmd) {
      return 'unverifiable';
    }
    if (!isCommandMatchingProject(cmd, record.projectPath)) {
      return 'mismatch';
    }
    if (record.processStartTime) {
      const currentStartTime = await this.readProcessStartTime(record.pid);
      if (!currentStartTime) {
        return 'unverifiable';
      }
      if (currentStartTime !== record.processStartTime) {
        return 'mismatch';
      }
    }
    return 'match';
  }

  private async verifyManagedAlive(): Promise<ManagedProcessRecord | null> {
    const record = await this.loadManagedRecord();
    if (!record) {
      return null;
    }
    if (!this.isPidSignallable(record.pid)) {
      await this.clearManagedRecord();
      return null;
    }
    const verdict = await this.verifyRecordIdentity(record);
    if (verdict === 'mismatch') {
      // PID was recycled by another unrelated process — never touch it!
      await this.clearManagedRecord();
      return null;
    }
    if (verdict !== 'match') {
      // Fail-closed: cannot verify PID command/start time — never treat as owned or signal it.
      return null;
    }
    return record;
  }

  private resolveDefaultLogPath(resolvedProjectPath: string): string | null {
    if (!resolvedProjectPath) {
      return null;
    }
    return join(resolvedProjectPath, '.agent-runs', DESK_LAUNCH_LOG_FILENAME);
  }

  async getStatus(): Promise<LocalImServiceStatus> {
    const validation = await validateLocalImProjectDir(this.projectPath, this.homeDir);
    const managedAlive = await this.verifyManagedAlive();
    const bridgeConnected = this.options.getBridgeStatus().connected;

    let effectiveState: LocalImServiceState = this.state;
    if (this.state !== 'starting' && this.state !== 'stopping') {
      if (managedAlive || bridgeConnected) {
        effectiveState = 'running';
      } else if (this.lastError) {
        effectiveState = 'error';
      } else {
        effectiveState = 'idle';
      }
    }

    const resolvedProject = validation.resolvedPath || this.projectPath;
    const logPath = managedAlive?.logPath ?? this.resolveDefaultLogPath(resolvedProject);

    return {
      projectPath: resolvedProject,
      projectValid: validation.valid,
      projectError: validation.valid ? null : validation.error,
      state: effectiveState,
      managedByDesk: Boolean(managedAlive),
      externalRunning: !managedAlive && bridgeConnected,
      pid: managedAlive?.pid ?? null,
      startedAt: managedAlive?.startedAt ?? null,
      nodePath: this.cachedNodePath,
      hasDistBuild: validation.hasDistBuild,
      logPath,
      lastError: this.lastError,
    };
  }

  async startService(): Promise<LocalImServiceActionResult> {
    if (this.opInFlight) {
      const current = await this.getStatus();
      return { ok: false, message: '服务正在启动或停止中，请稍候', service: current };
    }

    const op = this.runStartService();
    this.opInFlight = op;
    try {
      return await op;
    } finally {
      this.opInFlight = null;
    }
  }

  private async runStartService(): Promise<LocalImServiceActionResult> {
    this.lastError = null;
    const validation = await validateLocalImProjectDir(this.projectPath, this.homeDir);
    if (!validation.valid) {
      const msg = validation.error ?? '请先选择有效的 local-im-agent 项目目录';
      this.lastError = msg;
      this.state = 'error';
      const service = await this.getStatus();
      this.emitStatus(service);
      return { ok: false, message: msg, service };
    }

    // Prevent double-spawn if already running (managed or external)
    const managedAlive = await this.verifyManagedAlive();
    const liveBridge = await this.options.refreshBridgeStatus();
    if (managedAlive && liveBridge.connected) {
      this.state = 'running';
      const service = await this.getStatus();
      this.emitStatus(service);
      return {
        ok: true,
        service,
        status: liveBridge,
        message: `服务已在运行中（PID ${managedAlive.pid}）`,
      };
    }
    if (!managedAlive && liveBridge.connected) {
      this.state = 'running';
      const service = await this.getStatus();
      this.emitStatus(service);
      return {
        ok: true,
        service,
        status: liveBridge,
        message: '检测到外部 local-im-agent 服务已在线并连接成功',
      };
    }
    if (managedAlive && !liveBridge.connected) {
      // Previously managed process is alive but bridge wasn't connected yet; trigger reconnect
      const reconnected = await this.options.reconnectBridge();
      const service = await this.getStatus();
      this.emitStatus(service);
      if (reconnected.connected) {
        return {
          ok: true,
          service,
          status: reconnected,
          message: `已重新连接运行中的服务（PID ${managedAlive.pid}）`,
        };
      }
      return {
        ok: false,
        message: reconnected.error ?? `进程 PID ${managedAlive.pid} 正在运行但端口暂不可达，请核对地址或 Token`,
        service,
      };
    }

    let resolvedNodePath: string;
    let resolvedNodeVersion: string;
    if (this.cachedNodePath && (await fileExists(this.cachedNodePath))) {
      resolvedNodePath = this.cachedNodePath;
      resolvedNodeVersion = this.cachedNodeVersion ?? 'cached';
    } else {
      const nodeRes = await resolveNode22Binary({
        homeDir: this.homeDir,
        env: this.env,
        probeNodeVersion: this.probeNodeVersion,
      });
      if (!nodeRes.ok) {
        this.cachedNodePath = null;
        this.cachedNodeVersion = null;
        this.lastError = nodeRes.message;
        this.state = 'error';
        const service = await this.getStatus();
        this.emitStatus(service);
        return { ok: false, message: nodeRes.message, service };
      }
      this.cachedNodePath = nodeRes.nodePath;
      this.cachedNodeVersion = nodeRes.version;
      resolvedNodePath = nodeRes.nodePath;
      resolvedNodeVersion = nodeRes.version;
    }

    const runsDir = join(validation.resolvedPath, '.agent-runs');
    await mkdir(runsDir, { recursive: true, mode: 0o700 });
    const logPath = join(runsDir, DESK_LAUNCH_LOG_FILENAME);
    try {
      const existingStat = await stat(logPath);
      if (existingStat.size > MAX_LOG_FILE_BYTES) {
        await truncate(logPath, 0);
      }
    } catch {
      // Log file does not exist yet
    }
    const startHeader = `\n=== Spacefold Desk launch @ ${new Date(this.now()).toISOString()} (${resolvedNodeVersion}) ===\n`;
    await writeFile(logPath, startHeader, { flag: 'a', mode: 0o600 }).catch(() => undefined);

    const args = validation.hasDistBuild
      ? [join(validation.resolvedPath, 'dist', 'index.js')]
      : [
          join(validation.resolvedPath, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
          join(validation.resolvedPath, 'src', 'index.ts'),
        ];

    const childEnv = buildEnrichedNodeEnv(this.homeDir, resolvedNodePath, this.env);

    this.state = 'starting';
    this.emitStatus(await this.getStatus());

    const launchState: {
      spawnError: Error | null;
      exitedEarly: { code: number | null; signal: NodeJS.Signals | null } | null;
    } = {
      spawnError: null,
      exitedEarly: null,
    };
    let child: LauncherChildLike;
    try {
      child = this.spawnDetached(resolvedNodePath, args, {
        cwd: validation.resolvedPath,
        env: childEnv,
        logPath,
      });
    } catch (err: unknown) {
      this.cachedNodePath = null;
      this.cachedNodeVersion = null;
      const msg = err instanceof Error ? `拉起进程失败：${err.message}` : '拉起 local-im-agent 失败';
      this.lastError = redactLauncherSecrets(msg);
      this.state = 'error';
      const service = await this.getStatus();
      this.emitStatus(service);
      return { ok: false, message: this.lastError, service };
    }

    // Attach persistent error & exit listeners immediately to avoid uncaught exceptions
    child.once('error', (err) => {
      launchState.spawnError = err;
    });
    child.once('exit', (code, signal) => {
      launchState.exitedEarly = { code, signal };
    });

    const pid = child.pid;
    if (!pid || pid <= 0) {
      this.lastError = '子进程未返回有效 PID';
      this.state = 'error';
      const service = await this.getStatus();
      this.emitStatus(service);
      return { ok: false, message: this.lastError, service };
    }

    child.unref();
    const processStartTime = await this.readProcessStartTime(pid);
    await this.saveManagedRecord({
      pid,
      projectPath: validation.resolvedPath,
      startedAt: this.now(),
      logPath,
      ...(processStartTime ? { processStartTime } : {}),
    });

    const deadline = this.now() + this.startupTimeoutMs;
    while (!this.disposed && this.now() < deadline) {
      if (launchState.spawnError || launchState.exitedEarly) {
        break;
      }
      const cachedBridge = this.options.getBridgeStatus();
      const status = cachedBridge.connected
        ? cachedBridge
        : await this.options.refreshBridgeStatus();
      if (status.connected) {
        this.state = 'running';
        this.lastError = null;
        const reconnected = await this.options.reconnectBridge();
        const service = await this.getStatus();
        this.emitStatus(service);
        return {
          ok: true,
          service,
          status: reconnected,
          message: `已启动 local-im-agent（PID ${pid}）并建立连接`,
        };
      }
      // If upstream responded with 401/403, the daemon IS running; token just needs to be entered!
      if (isAuthErrorStatus(status)) {
        this.state = 'running';
        this.lastError = null;
        const service = await this.getStatus();
        this.emitStatus(service);
        return {
          ok: true,
          service,
          status,
          message: `服务已启动（PID ${pid}），但需要匹配认证令牌：${status.error ?? status.errorCode ?? '认证失败'}`,
        };
      }
      await this.sleep(this.pollIntervalMs);
    }

    if (launchState.spawnError || launchState.exitedEarly) {
      await this.clearManagedRecord();
      const tail = await readTailLines(logPath, 24);
      const exitDetail = launchState.spawnError
        ? launchState.spawnError.message
        : launchState.exitedEarly?.signal
          ? `被信号 ${launchState.exitedEarly.signal} 终止`
          : `退出码 ${launchState.exitedEarly?.code ?? 'unknown'}`;
      const summary = extractCrashSummary(tail);
      const tailSnippet = summary.length > 0 ? `：${summary}` : '';
      this.lastError = redactLauncherSecrets(`服务启动后异常退出（${exitDetail}）${tailSnippet}`);
      this.state = 'error';
      const service = await this.getStatus();
      this.emitStatus(service);
      return { ok: false, message: this.lastError, service };
    }

    // Still alive after timeout, maybe slow boot or different port
    const stillAlive = await this.verifyManagedAlive();
    const cachedFinalBridge = this.options.getBridgeStatus();
    const finalBridge = cachedFinalBridge.connected
      ? cachedFinalBridge
      : await this.options.refreshBridgeStatus();
    if (finalBridge.connected) {
      this.state = 'running';
      this.lastError = null;
      const reconnected = await this.options.reconnectBridge();
      const service = await this.getStatus();
      this.emitStatus(service);
      return {
        ok: true,
        service,
        status: reconnected,
        message: `已启动 local-im-agent（PID ${pid}）并建立连接`,
      };
    }

    const msg = stillAlive
      ? `进程已启动（PID ${pid}），但在 ${Math.round(this.startupTimeoutMs / 1000)}s 内未探测到 ${finalBridge.url} 就绪，请检查端口或启动日志`
      : '服务启动超时且进程已退出，请查看启动日志';
    this.lastError = msg;
    this.state = stillAlive ? 'running' : 'error';
    const service = await this.getStatus();
    this.emitStatus(service);
    return { ok: false, message: msg, service };
  }

  async stopService(): Promise<LocalImServiceActionResult> {
    if (this.opInFlight) {
      const current = await this.getStatus();
      return { ok: false, message: '服务正在执行其他操作，请稍候', service: current };
    }
    const op = this.runStopService();
    this.opInFlight = op;
    try {
      return await op;
    } finally {
      this.opInFlight = null;
    }
  }

  private async runStopService(): Promise<LocalImServiceActionResult> {
    const managedAlive = await this.verifyManagedAlive();
    if (!managedAlive) {
      const bridge = await this.options.refreshBridgeStatus();
      const service = await this.getStatus();
      if (bridge.connected) {
        return {
          ok: false,
          message: '当前运行中的 local-im-agent 由外部终端或 launchd 启动，请通过原启动方式停止',
          service,
        };
      }
      return { ok: true, service, status: bridge, message: '服务当前未运行' };
    }

    this.state = 'stopping';
    this.emitStatus(await this.getStatus());

    try {
      this.signalManagedProcess(managedAlive.pid, 'SIGTERM');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ESRCH') {
        const msg = err instanceof Error ? `停止服务失败：${err.message}` : '停止服务失败';
        this.lastError = msg;
        this.state = 'error';
        const service = await this.getStatus();
        this.emitStatus(service);
        return { ok: false, message: msg, service };
      }
    }

    const deadline = this.now() + this.stopTimeoutMs;
    while (!this.disposed && this.now() < deadline) {
      if (!this.isPidSignallable(managedAlive.pid)) {
        break;
      }
      await this.sleep(150);
    }

    if (this.isPidSignallable(managedAlive.pid)) {
      const verdict = await this.verifyRecordIdentity(managedAlive);
      if (verdict === 'match') {
        try {
          this.signalManagedProcess(managedAlive.pid, 'SIGKILL');
        } catch {
          // Already exited
        }
        await this.sleep(200);
      }
    }

    await this.clearManagedRecord();
    this.state = 'idle';
    this.lastError = null;
    const bridge = await this.options.refreshBridgeStatus();
    const service = await this.getStatus();
    this.emitStatus(service);
    return {
      ok: true,
      service,
      status: bridge,
      message: `已停止 local-im-agent（PID ${managedAlive.pid}）`,
    };
  }

  async restartService(): Promise<LocalImServiceActionResult> {
    if (this.opInFlight) {
      const current = await this.getStatus();
      return { ok: false, message: '服务正在执行其他操作，请稍候', service: current };
    }
    const op = (async (): Promise<LocalImServiceActionResult> => {
      const managedAlive = await this.verifyManagedAlive();
      if (managedAlive) {
        const stopped = await this.runStopService();
        if (!stopped.ok) {
          return stopped;
        }
      }
      return this.runStartService();
    })();
    this.opInFlight = op;
    try {
      return await op;
    } finally {
      this.opInFlight = null;
    }
  }

  async getLogs(maxLines: number = 80): Promise<LocalImServiceLogsResult> {
    const validation = await validateLocalImProjectDir(this.projectPath, this.homeDir);
    const managedRecord = await this.loadManagedRecord();
    const resolvedProject = validation.resolvedPath || managedRecord?.projectPath || '';

    const candidateLogs: string[] = [];
    if (managedRecord?.logPath) {
      candidateLogs.push(managedRecord.logPath);
    }
    if (resolvedProject) {
      candidateLogs.push(join(resolvedProject, '.agent-runs', DESK_LAUNCH_LOG_FILENAME));
      candidateLogs.push(join(resolvedProject, '.agent-runs', 'app.log'));
    }

    for (const candidate of candidateLogs) {
      if (await fileExists(candidate)) {
        const lines = await readTailLines(candidate, maxLines);
        return { ok: true, logPath: candidate, lines };
      }
    }

    return {
      ok: true,
      logPath: candidateLogs[0] ?? null,
      lines: [],
    };
  }

  dispose(): void {
    // Intentionally keep detached local-im-agent daemon alive across Desk restarts (Decision 2A).
    this.disposed = true;
  }
}
