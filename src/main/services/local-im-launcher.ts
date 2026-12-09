import { homedir as osHomedir } from 'node:os';
import type {
  LocalImServiceActionResult,
  LocalImServiceLogsResult,
  LocalImServiceState,
  LocalImServiceStatus,
  LocalImStatus,
} from '../../shared/local-im-types';
import {
  CachedNode22Resolver,
  buildEnrichedNodeEnv,
  resolveNode22Binary,
  type NodeResolutionFailure,
  type NodeResolutionResult,
} from './local-im/node-resolver';
import {
  ManagedProcessManager,
  extractCrashSummary,
  isCommandMatchingProject,
  readRedactedTailLines,
  redactLauncherSecrets,
  type LauncherChildLike,
} from './local-im/process-manager';
import {
  buildProjectLaunchArgs,
  validateLocalImProjectDir,
  type ProjectValidationResult,
} from './local-im/project-validator';

export {
  buildEnrichedNodeEnv,
  extractCrashSummary,
  isCommandMatchingProject,
  redactLauncherSecrets,
  resolveNode22Binary,
  validateLocalImProjectDir,
  type LauncherChildLike,
  type NodeResolutionFailure,
  type NodeResolutionResult,
  type ProjectValidationResult,
};

const DEFAULT_STARTUP_TIMEOUT_MS = 12_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_STOP_TIMEOUT_MS = 4_000;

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

const AUTH_ERROR_CODES = new Set(['AUTH_REQUIRED', 'INVALID_TOKEN', 'UNAUTHORIZED', 'FORBIDDEN']);

function isAuthErrorStatus(status: LocalImStatus): boolean {
  if (status.errorCode && AUTH_ERROR_CODES.has(status.errorCode.toUpperCase())) {
    return true;
  }
  return Boolean(status.error && /\b(401|403)\b|令牌|token|未授权/i.test(status.error));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((res) => {
    const t = setTimeout(res, Math.max(0, ms));
    t.unref();
  });
}

/**
 * Facade coordinating detached `local-im-agent` lifecycle operations (start, stop, restart,
 * status inspection, and redacted log retrieval) using focused helpers under `./local-im/`.
 */
export class LocalImLauncherService {
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly startupTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly stopTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly nodeResolver: CachedNode22Resolver;
  private readonly processManager: ManagedProcessManager;

  private projectPath: string;
  private state: LocalImServiceState = 'idle';
  private lastError: string | null = null;
  private opInFlight: Promise<unknown> | null = null;
  private disposed = false;

  constructor(private readonly options: LocalImLauncherOptions) {
    this.homeDir = options.homeDir ?? osHomedir();
    this.env = options.env ?? process.env;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.projectPath = (options.initialProjectPath ?? '').trim();

    this.nodeResolver = new CachedNode22Resolver(
      this.homeDir,
      this.env,
      options.probeNodeVersion,
    );
    this.processManager = new ManagedProcessManager({
      userDataPath: options.userDataPath,
      now: this.now,
      readProcessCommand: options.readProcessCommand,
      readProcessStartTime: options.readProcessStartTime,
      signalProcess: options.signalProcess,
      spawnDetached: options.spawnDetached,
    });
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

  async getStatus(): Promise<LocalImServiceStatus> {
    const validation = await validateLocalImProjectDir(this.projectPath, this.homeDir);
    const managedAlive = await this.processManager.verifyManagedAlive();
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
    const logPath =
      managedAlive?.logPath ?? this.processManager.resolveDefaultLogPath(resolvedProject);

    return {
      projectPath: resolvedProject,
      projectValid: validation.valid,
      projectError: validation.valid ? null : validation.error,
      state: effectiveState,
      managedByDesk: Boolean(managedAlive),
      externalRunning: !managedAlive && bridgeConnected,
      pid: managedAlive?.pid ?? null,
      startedAt: managedAlive?.startedAt ?? null,
      nodePath: this.nodeResolver.getCachedPath(),
      hasDistBuild: validation.hasDistBuild,
      logPath,
      lastError: this.lastError,
    };
  }

  async startService(): Promise<LocalImServiceActionResult> {
    return this.runExclusive('服务正在启动或停止中，请稍候', () => this.runStartService());
  }

  async stopService(): Promise<LocalImServiceActionResult> {
    return this.runExclusive('服务正在执行其他操作，请稍候', () => this.runStopService());
  }

  async restartService(): Promise<LocalImServiceActionResult> {
    return this.runExclusive('服务正在执行其他操作，请稍候', async () => {
      const managedAlive = await this.processManager.verifyManagedAlive();
      if (managedAlive) {
        const stopped = await this.runStopService();
        if (!stopped.ok) {
          return stopped;
        }
      }
      return this.runStartService();
    });
  }

  async getLogs(maxLines: number = 80): Promise<LocalImServiceLogsResult> {
    const validation = await validateLocalImProjectDir(this.projectPath, this.homeDir);
    const result = await this.processManager.readAvailableLogs(validation.resolvedPath, maxLines);
    return { ok: true, logPath: result.logPath, lines: result.lines };
  }

  dispose(): void {
    // Intentionally keep detached local-im-agent daemon alive across Desk restarts (Decision 2A).
    this.disposed = true;
  }

  private emitStatus(status: LocalImServiceStatus): void {
    if (this.disposed) return;
    this.options.onServiceStatusChanged?.(status);
  }

  private async runExclusive(
    busyMessage: string,
    fn: () => Promise<LocalImServiceActionResult>,
  ): Promise<LocalImServiceActionResult> {
    if (this.opInFlight) {
      const current = await this.getStatus();
      return { ok: false, message: busyMessage, service: current };
    }
    const op = fn();
    this.opInFlight = op;
    try {
      return await op;
    } finally {
      this.opInFlight = null;
    }
  }

  private async failOperation(message: string): Promise<LocalImServiceActionResult> {
    this.lastError = message;
    this.state = 'error';
    const service = await this.getStatus();
    this.emitStatus(service);
    return { ok: false, message, service };
  }

  private async runStartService(): Promise<LocalImServiceActionResult> {
    this.lastError = null;
    const validation = await validateLocalImProjectDir(this.projectPath, this.homeDir);
    if (!validation.valid) {
      return this.failOperation(validation.error ?? '请先选择有效的 local-im-agent 项目目录');
    }

    // Prevent double-spawn if already running (managed or external)
    const managedAlive = await this.processManager.verifyManagedAlive();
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
        message:
          reconnected.error ?? `进程 PID ${managedAlive.pid} 正在运行但端口暂不可达，请核对地址或 Token`,
        service,
      };
    }

    const nodeRes = await this.nodeResolver.resolve();
    if (!nodeRes.ok) {
      return this.failOperation(nodeRes.message);
    }

    const logPath = await this.processManager.prepareLaunchLog(
      validation.resolvedPath,
      nodeRes.version,
    );
    const args = buildProjectLaunchArgs(validation);
    const childEnv = buildEnrichedNodeEnv(this.homeDir, nodeRes.nodePath, this.env);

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
      child = this.processManager.spawnDetached(nodeRes.nodePath, args, {
        cwd: validation.resolvedPath,
        env: childEnv,
        logPath,
      });
    } catch (err: unknown) {
      this.nodeResolver.invalidate();
      const msg = err instanceof Error ? `拉起进程失败：${err.message}` : '拉起 local-im-agent 失败';
      return this.failOperation(redactLauncherSecrets(msg));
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
      return this.failOperation('子进程未返回有效 PID');
    }

    child.unref();
    const processStartTime = await this.processManager.readStartTime(pid);
    await this.processManager.saveRecord({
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
      await this.processManager.clearRecord();
      const tail = await readRedactedTailLines(logPath, 24);
      const exitDetail = launchState.spawnError
        ? launchState.spawnError.message
        : launchState.exitedEarly?.signal
          ? `被信号 ${launchState.exitedEarly.signal} 终止`
          : `退出码 ${launchState.exitedEarly?.code ?? 'unknown'}`;
      const summary = extractCrashSummary(tail);
      const tailSnippet = summary.length > 0 ? `：${summary}` : '';
      return this.failOperation(
        redactLauncherSecrets(`服务启动后异常退出（${exitDetail}）${tailSnippet}`),
      );
    }

    // Still alive after timeout, maybe slow boot or different port
    const stillAlive = await this.processManager.verifyManagedAlive();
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

  private async runStopService(): Promise<LocalImServiceActionResult> {
    const managedAlive = await this.processManager.verifyManagedAlive();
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
      this.processManager.signalManagedProcess(managedAlive.pid, 'SIGTERM');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ESRCH') {
        const msg = err instanceof Error ? `停止服务失败：${err.message}` : '停止服务失败';
        return this.failOperation(msg);
      }
    }

    const deadline = this.now() + this.stopTimeoutMs;
    while (!this.disposed && this.now() < deadline) {
      if (!this.processManager.isPidSignallable(managedAlive.pid)) {
        break;
      }
      await this.sleep(150);
    }

    let identityVerdict: 'match' | 'mismatch' | 'unverifiable' | null = null;
    if (this.processManager.isPidSignallable(managedAlive.pid)) {
      identityVerdict = await this.processManager.verifyRecordIdentity(managedAlive);
      if (identityVerdict === 'match') {
        try {
          this.processManager.signalManagedProcess(managedAlive.pid, 'SIGKILL');
        } catch {
          // Already exited
        }
        await this.sleep(200);
      }
    }

    if (
      identityVerdict !== 'mismatch' &&
      this.processManager.isPidSignallable(managedAlive.pid)
    ) {
      return this.failOperation(
        `停止 local-im-agent 失败：进程 PID ${managedAlive.pid} 仍在运行，已保留托管记录以便重试`,
      );
    }

    await this.processManager.clearRecord();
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
}
