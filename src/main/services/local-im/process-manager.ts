import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import {
  access,
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

export const MANAGED_PID_FILENAME = 'local-im-managed.json';
export const DESK_LAUNCH_LOG_FILENAME = 'desk-launched.log';
const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LOG_TAIL_READ_BYTES = 64 * 1024;

export const ManagedProcessRecordSchema = z.object({
  pid: z.number().int().positive(),
  projectPath: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
  logPath: z.string().min(1),
  processStartTime: z.string().min(1).optional(),
});
export type ManagedProcessRecord = z.infer<typeof ManagedProcessRecordSchema>;

export interface LauncherChildLike {
  readonly pid?: number;
  once(event: 'error', listener: (err: Error) => void): this;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  unref(): void;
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

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export async function defaultReadProcessCommand(pid: number): Promise<string | null> {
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

export async function defaultReadProcessStartTime(pid: number): Promise<string | null> {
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

export function defaultSignalProcess(pid: number, signal: NodeJS.Signals | 0): void {
  process.kill(pid, signal);
}

export function defaultSpawnDetached(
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

export async function readRedactedTailLines(filePath: string, maxLines: number): Promise<string[]> {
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

export interface ManagedProcessManagerOptions {
  readonly userDataPath: string;
  readonly now?: () => number;
  readonly readProcessCommand?: (pid: number) => Promise<string | null>;
  readonly readProcessStartTime?: (pid: number) => Promise<string | null>;
  readonly signalProcess?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly spawnDetached?: (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
  ) => LauncherChildLike;
}

/**
 * Manages persisted PID records, fail-closed `ps` command/`lstart` identity verification,
 * POSIX process-group signaling, log rotation/preparation, and secret-redacted log tailing.
 */
export class ManagedProcessManager {
  private readonly managedPidPath: string;
  private readonly now: () => number;
  private readonly readProcessCommand: (pid: number) => Promise<string | null>;
  private readonly readProcessStartTime: (pid: number) => Promise<string | null>;
  private readonly signalProcess: (pid: number, signal: NodeJS.Signals | 0) => void;
  private readonly spawnDetachedFn: (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
  ) => LauncherChildLike;

  private managed: ManagedProcessRecord | null = null;

  constructor(options: ManagedProcessManagerOptions) {
    this.managedPidPath = join(options.userDataPath, MANAGED_PID_FILENAME);
    this.now = options.now ?? (() => Date.now());
    this.readProcessCommand = options.readProcessCommand ?? defaultReadProcessCommand;
    this.readProcessStartTime = options.readProcessStartTime ?? defaultReadProcessStartTime;
    this.signalProcess = options.signalProcess ?? defaultSignalProcess;
    this.spawnDetachedFn = options.spawnDetached ?? defaultSpawnDetached;
  }

  resolveDefaultLogPath(resolvedProjectPath: string): string | null {
    if (!resolvedProjectPath) {
      return null;
    }
    return join(resolvedProjectPath, '.agent-runs', DESK_LAUNCH_LOG_FILENAME);
  }

  async prepareLaunchLog(resolvedProjectPath: string, nodeVersion: string): Promise<string> {
    const runsDir = join(resolvedProjectPath, '.agent-runs');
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
    const startHeader = `\n=== Spacefold Desk launch @ ${new Date(this.now()).toISOString()} (${nodeVersion}) ===\n`;
    await writeFile(logPath, startHeader, { flag: 'a', mode: 0o600 }).catch(() => undefined);
    return logPath;
  }

  spawnDetached(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
  ): LauncherChildLike {
    return this.spawnDetachedFn(command, args, options);
  }

  readStartTime(pid: number): Promise<string | null> {
    return this.readProcessStartTime(pid);
  }

  async loadRecord(): Promise<ManagedProcessRecord | null> {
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

  async saveRecord(record: ManagedProcessRecord): Promise<void> {
    await mkdir(dirname(this.managedPidPath), { recursive: true });
    const tmpPath = `${this.managedPidPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, this.managedPidPath);
      this.managed = record;
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  async clearRecord(): Promise<void> {
    this.managed = null;
    await unlink(this.managedPidPath).catch(() => undefined);
  }

  isPidSignallable(pid: number): boolean {
    try {
      this.signalProcess(pid, 0);
      return true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return code === 'EPERM';
    }
  }

  signalManagedProcess(pid: number, signal: NodeJS.Signals): void {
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

  async verifyRecordIdentity(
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

  async verifyManagedAlive(): Promise<ManagedProcessRecord | null> {
    const record = await this.loadRecord();
    if (!record) {
      return null;
    }
    if (!this.isPidSignallable(record.pid)) {
      await this.clearRecord();
      return null;
    }
    const verdict = await this.verifyRecordIdentity(record);
    if (verdict === 'mismatch') {
      // PID was recycled by another unrelated process — never touch it!
      await this.clearRecord();
      return null;
    }
    if (verdict !== 'match') {
      // Fail-closed: cannot verify PID command/start time — never treat as owned or signal it.
      return null;
    }
    return record;
  }

  async readAvailableLogs(
    resolvedProjectPath: string,
    maxLines: number,
  ): Promise<{ readonly logPath: string | null; readonly lines: string[] }> {
    const managedRecord = await this.loadRecord();
    const resolvedProject = resolvedProjectPath || managedRecord?.projectPath || '';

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
        const lines = await readRedactedTailLines(candidate, maxLines);
        return { logPath: candidate, lines };
      }
    }

    return {
      logPath: candidateLogs[0] ?? null,
      lines: [],
    };
  }
}
