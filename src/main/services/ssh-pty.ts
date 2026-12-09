import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { createServer, connect as netConnect } from 'node:net';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import {
  OpenPortInputSchema,
  SshInputSchema,
  SshResizeInputSchema,
  SshStartInputSchema,
  type ActionResult,
  type ActiveTunnel,
  type OpenPortInput,
  type OpenPortResult,
  type SshInput,
  type SshResizeInput,
  type SshSessionEvent,
  type SshStartInput,
} from '../../shared/types';
import {
  formatIpForUrl,
  isValidIpAddress,
  isValidSshUsername,
  normalizeHttpPath,
} from './net-validation';

export const SSH_OUTPUT_FLUSH_INTERVAL_MS = 16;
export const SSH_OUTPUT_MAX_BUFFER_BYTES = 32 * 1024;
export const SSH_STDOUT_BUFFER_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_TUNNEL_STDERR_BYTES = 8 * 1024;
export const MAX_ERROR_TUNNEL_ENTRIES = 50;

export type ProcessSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;

export type TunnelSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

const PtyFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('data'),
    b64: z.string(),
  }),
  z.object({
    type: z.literal('exit'),
    code: z.number().nullable().optional(),
    reason: z.string().optional(),
  }),
]);

export interface SshPtyManagerOptions {
  ptyHelperPath: string;
  pythonBin?: string;
  sshBin?: string;
  onEvent: (event: SshSessionEvent) => void;
  outputFlushIntervalMs?: number;
  outputMaxBufferBytes?: number;
  spawnFn?: ProcessSpawnFn;
}

interface ManagedSshSession {
  readonly sessionId: string;
  readonly generation: number;
  readonly child: ChildProcessWithoutNullStreams;
  readonly decoder: StringDecoder;
  readonly stdoutDecoder: StringDecoder;
  stdoutBuffer: string;
  pendingOutputChunks: string[];
  pendingOutputBytes: number;
  flushTimer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
  exited: boolean;
}

/**
 * Manages multiple embedded macOS PTY SSH sessions via `scripts/pty_helper.py` + `/usr/bin/ssh -tt`.
 * Uses monotonic generation isolation per session and 16ms/32KB stdout coalescing.
 */
export class SshPtyManager {
  private readonly ptyHelperPath: string;
  private readonly pythonBin: string;
  private readonly sshBin: string;
  private readonly onEvent: (event: SshSessionEvent) => void;
  private readonly outputFlushIntervalMs: number;
  private readonly outputMaxBufferBytes: number;
  private readonly spawnFn: ProcessSpawnFn;
  private readonly sessions = new Map<string, ManagedSshSession>();
  private nextGeneration = 0;

  constructor(options: SshPtyManagerOptions) {
    this.ptyHelperPath = options.ptyHelperPath;
    this.pythonBin = options.pythonBin ?? '/usr/bin/python3';
    this.sshBin = options.sshBin ?? '/usr/bin/ssh';
    this.onEvent = options.onEvent;
    this.outputFlushIntervalMs = options.outputFlushIntervalMs ?? SSH_OUTPUT_FLUSH_INTERVAL_MS;
    this.outputMaxBufferBytes = options.outputMaxBufferBytes ?? SSH_OUTPUT_MAX_BUFFER_BYTES;
    this.spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
  }

  get activeCount(): number {
    return this.sessions.size;
  }

  private isCurrentSession(session: ManagedSshSession): boolean {
    if (session.exited) {
      return false;
    }
    const active = this.sessions.get(session.sessionId);
    return active === session && active.generation === session.generation;
  }

  startSession(rawInput: SshStartInput): ActionResult {
    const parsed = SshStartInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, message: `SSH 参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}` };
    }
    const input = parsed.data;

    if (!isValidIpAddress(input.peerIp)) {
      return { ok: false, message: '目标设备 IP 地址格式无效' };
    }

    const trimmedUser = input.username?.trim() ?? '';
    if (trimmedUser.length > 0 && !isValidSshUsername(trimmedUser)) {
      return { ok: false, message: 'SSH 用户名包含非法字符' };
    }

    if (!existsSync(this.ptyHelperPath)) {
      return { ok: false, message: `未找到 PTY 桥接脚本: ${this.ptyHelperPath}` };
    }

    // Close any pre-existing session under the same ID before reconnecting
    if (this.sessions.has(input.sessionId)) {
      this.closeSession(input.sessionId);
    }

    const target = trimmedUser.length > 0 ? `${trimmedUser}@${input.peerIp}` : input.peerIp;
    const args = [
      this.ptyHelperPath,
      String(input.cols),
      String(input.rows),
      this.sshBin,
      '-tt',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ConnectTimeout=10',
      '--',
      target,
    ];

    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnFn(this.pythonBin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          LANG: process.env.LANG ?? 'en_US.UTF-8',
        },
      });
    } catch (err: unknown) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : '启动 SSH PTY 进程失败',
      };
    }

    this.nextGeneration += 1;
    const session: ManagedSshSession = {
      sessionId: input.sessionId,
      generation: this.nextGeneration,
      child,
      decoder: new StringDecoder('utf8'),
      stdoutDecoder: new StringDecoder('utf8'),
      stdoutBuffer: '',
      pendingOutputChunks: [],
      pendingOutputBytes: 0,
      flushTimer: null,
      killTimer: null,
      exited: false,
    };
    this.sessions.set(input.sessionId, session);

    // Permanent stream error listeners so EPIPE/stream faults on a dying pty_helper never crash main process
    child.stdin.on('error', () => {
      // Handled via writable/destroyed checks and child 'close'/'error' lifecycle
    });
    child.stdout.on('error', () => {
      // Handled via child 'close'/'error' lifecycle
    });
    child.stderr.on('error', () => {
      // Handled via child 'close'/'error' lifecycle
    });

    child.stdout.on('data', (chunk: Buffer) => {
      if (!this.isCurrentSession(session)) {
        return;
      }
      this.handleStdoutChunk(session, chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (!this.isCurrentSession(session)) {
        return;
      }
      const text = chunk.toString('utf8').trim();
      if (text.length > 0) {
        this.flushPendingOutput(session);
        if (!this.isCurrentSession(session)) {
          return;
        }
        this.onEvent({
          type: 'error',
          sessionId: session.sessionId,
          message: text,
        });
      }
    });

    child.on('error', (err) => {
      this.clearSessionTimers(session);
      if (!this.isCurrentSession(session)) {
        session.exited = true;
        session.pendingOutputChunks = [];
        session.pendingOutputBytes = 0;
        return;
      }
      this.flushPendingOutput(session);
      if (this.isCurrentSession(session)) {
        this.onEvent({
          type: 'error',
          sessionId: session.sessionId,
          message: `PTY 进程异常: ${err.message}`,
        });
      }
      this.finalizeSession(session, null, err.message);
    });

    child.on('close', (code) => {
      this.clearSessionTimers(session);
      if (!this.isCurrentSession(session)) {
        session.exited = true;
        session.pendingOutputChunks = [];
        session.pendingOutputBytes = 0;
        return;
      }
      const trailingStdout = session.stdoutDecoder.end();
      if (trailingStdout.length > 0) {
        this.consumeStdoutText(session, trailingStdout);
        if (!this.isCurrentSession(session)) {
          return;
        }
      }
      const remaining = session.decoder.end();
      if (remaining.length > 0) {
        this.appendPendingOutput(session, remaining);
      }
      this.finalizeSession(session, code, undefined);
    });

    return { ok: true };
  }

  writeInput(rawInput: SshInput): ActionResult {
    const parsed = SshInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, message: 'SSH 输入参数无效' };
    }
    const session = this.sessions.get(parsed.data.sessionId);
    if (!session || session.exited) {
      return { ok: false, message: 'SSH 会话不存在或已关闭' };
    }
    if (
      !session.child.stdin.writable ||
      session.child.stdin.destroyed ||
      session.child.stdin.writableEnded
    ) {
      return { ok: false, message: 'SSH 会话输入流已关闭' };
    }
    try {
      const payload = `${JSON.stringify({
        type: 'data',
        b64: Buffer.from(parsed.data.data, 'utf8').toString('base64'),
      })}\n`;
      session.child.stdin.write(payload);
      return { ok: true };
    } catch (err: unknown) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : '写入 SSH 输入失败',
      };
    }
  }

  resizeSession(rawInput: SshResizeInput): ActionResult {
    const parsed = SshResizeInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, message: 'SSH 窗口尺寸参数无效' };
    }
    const session = this.sessions.get(parsed.data.sessionId);
    if (!session || session.exited) {
      return { ok: false, message: 'SSH 会话不存在或已关闭' };
    }
    if (
      !session.child.stdin.writable ||
      session.child.stdin.destroyed ||
      session.child.stdin.writableEnded
    ) {
      return { ok: false, message: 'SSH 会话输入流已关闭' };
    }
    try {
      const payload = `${JSON.stringify({
        type: 'resize',
        cols: parsed.data.cols,
        rows: parsed.data.rows,
      })}\n`;
      session.child.stdin.write(payload);
      return { ok: true };
    } catch (err: unknown) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : '调整 SSH 终端尺寸失败',
      };
    }
  }

  closeSession(sessionId: string): ActionResult {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: true };
    }
    // Flush any buffered output synchronously before tearing down the session so no tail is lost
    this.flushPendingOutput(session);
    session.exited = true;
    this.clearFlushTimer(session);
    session.pendingOutputChunks = [];
    session.pendingOutputBytes = 0;
    this.sessions.delete(sessionId);
    this.terminateChild(session);
    return { ok: true };
  }

  disposeAll(): void {
    const list = Array.from(this.sessions.values());
    this.sessions.clear();
    for (const session of list) {
      session.exited = true;
      this.clearFlushTimer(session);
      session.pendingOutputChunks = [];
      session.pendingOutputBytes = 0;
      this.terminateChild(session);
    }
  }

  private clearFlushTimer(session: ManagedSshSession): void {
    if (session.flushTimer !== null) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
  }

  private clearSessionTimers(session: ManagedSshSession): void {
    this.clearFlushTimer(session);
    if (session.killTimer !== null) {
      clearTimeout(session.killTimer);
      session.killTimer = null;
    }
  }

  private appendPendingOutput(session: ManagedSshSession, data: string): void {
    session.pendingOutputChunks.push(data);
    session.pendingOutputBytes += Buffer.byteLength(data, 'utf8');
  }

  private enqueueOutput(session: ManagedSshSession, data: string): void {
    if (!this.isCurrentSession(session) || data.length === 0) {
      return;
    }
    this.appendPendingOutput(session, data);

    if (session.pendingOutputBytes >= this.outputMaxBufferBytes || this.outputFlushIntervalMs <= 0) {
      this.flushPendingOutput(session);
      return;
    }

    if (session.flushTimer === null) {
      session.flushTimer = setTimeout(() => {
        session.flushTimer = null;
        this.flushPendingOutput(session);
      }, this.outputFlushIntervalMs);
      session.flushTimer.unref();
    }
  }

  private flushPendingOutput(session: ManagedSshSession): void {
    this.clearFlushTimer(session);
    if (session.pendingOutputChunks.length === 0) {
      return;
    }
    const combined = session.pendingOutputChunks.join('');
    session.pendingOutputChunks = [];
    session.pendingOutputBytes = 0;
    if (!this.isCurrentSession(session) || combined.length === 0) {
      return;
    }
    this.onEvent({
      type: 'data',
      sessionId: session.sessionId,
      data: combined,
    });
  }

  private handleStdoutChunk(session: ManagedSshSession, chunk: Buffer): void {
    const text = session.stdoutDecoder.write(chunk);
    if (text.length > 0) {
      this.consumeStdoutText(session, text);
    }
  }

  private consumeStdoutText(session: ManagedSshSession, text: string): void {
    if (session.stdoutBuffer.length + text.length > SSH_STDOUT_BUFFER_MAX_BYTES) {
      const lastNewline = text.lastIndexOf('\n');
      if (lastNewline === -1) {
        // Drop oversized unterminated frame to cap memory at 2 MB
        session.stdoutBuffer = '';
        return;
      }
      session.stdoutBuffer = text.slice(lastNewline + 1);
      if (session.stdoutBuffer.length > SSH_STDOUT_BUFFER_MAX_BYTES) {
        session.stdoutBuffer = '';
      }
      return;
    }
    session.stdoutBuffer += text;
    let newlineIdx = session.stdoutBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const rawLine = session.stdoutBuffer.slice(0, newlineIdx).trim();
      session.stdoutBuffer = session.stdoutBuffer.slice(newlineIdx + 1);
      if (rawLine.length > 0) {
        this.processFrameLine(session, rawLine);
        if (!this.isCurrentSession(session)) {
          return;
        }
      }
      newlineIdx = session.stdoutBuffer.indexOf('\n');
    }
  }

  private processFrameLine(session: ManagedSshSession, rawLine: string): void {
    if (!this.isCurrentSession(session)) {
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawLine);
    } catch {
      return;
    }
    const frame = PtyFrameSchema.safeParse(parsedJson);
    if (!frame.success) {
      return;
    }

    if (frame.data.type === 'data') {
      const decoded = session.decoder.write(Buffer.from(frame.data.b64, 'base64'));
      if (decoded.length > 0) {
        this.enqueueOutput(session, decoded);
      }
      return;
    }

    const remaining = session.decoder.end();
    if (remaining.length > 0) {
      this.appendPendingOutput(session, remaining);
    }
    this.finalizeSession(session, frame.data.code ?? null, frame.data.reason);
  }

  private finalizeSession(
    session: ManagedSshSession,
    code: number | null,
    reason: string | undefined,
  ): void {
    this.clearSessionTimers(session);
    if (!this.isCurrentSession(session)) {
      session.exited = true;
      session.pendingOutputChunks = [];
      session.pendingOutputBytes = 0;
      return;
    }

    // Flush any remaining coalesced stdout strictly before emitting the exit event
    this.flushPendingOutput(session);
    if (!this.isCurrentSession(session)) {
      return;
    }

    session.exited = true;
    this.sessions.delete(session.sessionId);
    this.onEvent({
      type: 'exit',
      sessionId: session.sessionId,
      code,
      reason,
    });
  }

  private terminateChild(session: ManagedSshSession): void {
    if (session.killTimer !== null) {
      clearTimeout(session.killTimer);
      session.killTimer = null;
    }
    try {
      session.child.stdin.end();
    } catch {
      // Ignore already-closed stdin
    }
    if (session.child.exitCode === null && !session.child.killed) {
      try {
        session.child.kill('SIGTERM');
      } catch {
        // Ignore ESRCH
      }
      session.killTimer = setTimeout(() => {
        if (session.child.exitCode === null) {
          try {
            session.child.kill('SIGKILL');
          } catch {
            // Ignore ESRCH
          }
        }
      }, 1500);
      session.killTimer.unref();
    }
  }
}

// ---------------------------------------------------------------------------
// Local SSH Port Forwarding Tunnel Manager
// ---------------------------------------------------------------------------

/**
 * Appends stderr output while bounding total retained UTF-8 byte length to `maxBytes`
 * (retaining the latest tail without splitting multi-byte UTF-8 characters).
 */
export function appendBoundedStderr(
  current: string,
  addition: string,
  maxBytes: number = MAX_TUNNEL_STDERR_BYTES,
): string {
  if (addition.length === 0 || maxBytes <= 0) {
    return maxBytes <= 0 ? '' : current;
  }
  const combined = current + addition;
  const buf = Buffer.from(combined, 'utf8');
  if (buf.length <= maxBytes) {
    return combined;
  }
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (0b10xxxxxx) so we never emit a broken leading rune
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

interface ManagedTunnel {
  readonly id: string;
  readonly targetKey: string;
  readonly tupleKey: string;
  info: ActiveTunnel;
  child: ChildProcess;
  killTimer: NodeJS.Timeout | null;
  starting: boolean;
  canceled: boolean;
  cancelWait: (() => void) | null;
}

export interface TunnelManagerOptions {
  sshBin?: string;
  openExternal?: (url: string) => Promise<void>;
  probePortTimeoutMs?: number;
  spawnFn?: TunnelSpawnFn;
  allocatePort?: () => Promise<number>;
  probePort?: (port: number, timeoutMs?: number) => Promise<boolean>;
  onTunnelsChanged?: () => void;
}

function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        server.close();
        reject(new Error('无法分配本地空闲端口'));
        return;
      }
      const port = addr.port;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

function isLocalPortOpen(port: number, timeoutMs: number = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export class TunnelManager {
  private readonly sshBin: string;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly probePortTimeoutMs: number;
  private readonly spawnFn: TunnelSpawnFn;
  private readonly allocatePort: () => Promise<number>;
  private readonly probePort: (port: number, timeoutMs?: number) => Promise<boolean>;
  private readonly onTunnelsChanged: () => void;
  private readonly tunnels = new Map<string, ManagedTunnel>();
  private readonly startingTargetKeys = new Set<string>();
  private readonly activeTupleKeys = new Set<string>();
  private disposeEpoch = 0;

  constructor(options: TunnelManagerOptions = {}) {
    this.sshBin = options.sshBin ?? '/usr/bin/ssh';
    this.openExternal = options.openExternal ?? (async () => undefined);
    this.probePortTimeoutMs = options.probePortTimeoutMs ?? 8000;
    this.spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
    this.allocatePort = options.allocatePort ?? allocateEphemeralPort;
    this.probePort = options.probePort ?? isLocalPortOpen;
    this.onTunnelsChanged = options.onTunnelsChanged ?? (() => undefined);
  }

  listActiveTunnels(): ActiveTunnel[] {
    return Array.from(this.tunnels.values()).map((entry) => entry.info);
  }

  async openPortOrTunnel(rawInput: OpenPortInput): Promise<OpenPortResult> {
    const parsed = OpenPortInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `端口参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const input = parsed.data;

    if (!isValidIpAddress(input.peerIp)) {
      return { ok: false, message: '目标设备 IP 地址格式无效' };
    }

    let safePath: string;
    try {
      safePath = normalizeHttpPath(input.path);
    } catch (err: unknown) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : '路径格式无效',
      };
    }

    const scheme = input.https ? 'https' : 'http';
    if (!input.viaSsh) {
      const url = `${scheme}://${formatIpForUrl(input.peerIp)}:${input.port}${safePath}`;
      try {
        await this.openExternal(url);
        return { ok: true, url };
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '打开端口地址失败',
        };
      }
    }

    const trimmedUser = input.sshUser?.trim() ?? '';
    if (trimmedUser.length > 0 && !isValidSshUsername(trimmedUser)) {
      return { ok: false, message: 'SSH 用户名包含非法字符' };
    }

    const targetKey = `${input.peerIp}:${input.port}`;

    // Reject concurrent duplicate tunnel creation to the same peer + remotePort
    if (this.startingTargetKeys.has(targetKey)) {
      return {
        ok: false,
        message: '该目标端口的 SSH 隧道正在建立中，请勿重复发起',
      };
    }

    // Reuse an already running (ready) tunnel to the exact same peer + remotePort
    for (const existing of this.tunnels.values()) {
      if (
        !existing.starting &&
        !existing.canceled &&
        existing.info.status === 'running' &&
        existing.info.peerIp === input.peerIp &&
        existing.info.remotePort === input.port
      ) {
        const url = `${scheme}://127.0.0.1:${existing.info.localPort}${safePath}`;
        await this.openExternal(url).catch(() => undefined);
        return { ok: true, url, tunnel: existing.info };
      }
    }

    const startEpoch = this.disposeEpoch;
    this.startingTargetKeys.add(targetKey);

    try {
      let localPort: number;
      try {
        localPort = await this.allocatePort();
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '本地端口分配失败',
        };
      }

      if (this.disposeEpoch !== startEpoch) {
        return { ok: false, message: 'SSH 隧道已取消' };
      }

      const tupleKey = `${input.peerIp}:${localPort}:${input.port}`;
      if (this.activeTupleKeys.has(tupleKey)) {
        return {
          ok: false,
          message: '相同 (host, localPort, remotePort) 的 SSH 隧道已存在或正在启动',
        };
      }

      const target = trimmedUser.length > 0 ? `${trimmedUser}@${input.peerIp}` : input.peerIp;
      const args = [
        '-N',
        '-o',
        'BatchMode=yes',
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'ServerAliveInterval=15',
        '-o',
        'ServerAliveCountMax=3',
        '-o',
        'ConnectTimeout=8',
        '-L',
        `127.0.0.1:${localPort}:127.0.0.1:${input.port}`,
        '--',
        target,
      ];

      let child: ChildProcess;
      try {
        child = this.spawnFn(this.sshBin, args, {
          stdio: ['pipe', 'ignore', 'pipe'],
        });
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '启动 SSH 隧道进程失败',
        };
      }

      child.stdin?.on('error', () => {
        // Ignore EPIPE on tunnel stdin
      });
      child.stderr?.on('error', () => {
        // Ignore stderr pipe errors on tunnel exit
      });

      let stderrText = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrText = appendBoundedStderr(stderrText, chunk.toString('utf8'));
      });

      const tunnelId = randomUUID();
      const info: ActiveTunnel = {
        id: tunnelId,
        peerIp: input.peerIp,
        remotePort: input.port,
        localPort,
        title: input.title?.trim() || `${input.peerIp}:${input.port}`,
        path: safePath,
        https: input.https,
        status: 'running',
      };

      const entry: ManagedTunnel = {
        id: tunnelId,
        targetKey,
        tupleKey,
        info,
        child,
        killTimer: null,
        starting: true,
        canceled: false,
        cancelWait: null,
      };

      // Persistent runtime error listener so post-startup child errors never throw uncaught exceptions
      child.on('error', (err: Error) => {
        if (entry.starting || entry.canceled) {
          return;
        }
        const tracked = this.tunnels.get(tunnelId);
        if (tracked !== entry) {
          return;
        }
        this.activeTupleKeys.delete(tupleKey);
        tracked.info = {
          ...tracked.info,
          status: 'error',
          error: stderrText.trim() || `SSH 隧道运行异常: ${err.message}`,
        };
        this.pruneStaleErrorTunnels();
        this.onTunnelsChanged();
      });

      // Track immediately before awaiting readiness so closeTunnel / disposeAll during the 8s window
      // always terminate the child and never leave orphan SSH processes.
      this.tunnels.set(tunnelId, entry);
      this.activeTupleKeys.add(tupleKey);

      child.once('spawn', () => {
        if (entry.canceled) {
          this.terminateTunnel(entry);
        }
      });

      if (this.disposeEpoch !== startEpoch) {
        entry.canceled = true;
        this.tunnels.delete(tunnelId);
        this.activeTupleKeys.delete(tupleKey);
        this.terminateTunnel(entry);
        return { ok: false, message: 'SSH 隧道已取消' };
      }

      const readyResult = await this.waitForTunnelReady(entry, localPort, () => stderrText);
      if (
        entry.canceled ||
        !readyResult.ok ||
        this.tunnels.get(tunnelId) !== entry ||
        child.exitCode !== null
      ) {
        if (this.tunnels.get(tunnelId) === entry) {
          this.tunnels.delete(tunnelId);
        }
        this.activeTupleKeys.delete(tupleKey);
        this.terminateTunnel(entry);
        const failMessage = entry.canceled
          ? 'SSH 隧道已取消'
          : !readyResult.ok
            ? readyResult.message
            : stderrText.trim() || `SSH 隧道异常退出 (code ${child.exitCode ?? 'unknown'})`;
        return {
          ok: false,
          message: failMessage,
        };
      }

      entry.starting = false;
      this.onTunnelsChanged();

      child.on('close', (code) => {
        if (entry.killTimer !== null) {
          clearTimeout(entry.killTimer);
          entry.killTimer = null;
        }
        const tracked = this.tunnels.get(tunnelId);
        if (tracked !== entry) {
          return;
        }
        this.activeTupleKeys.delete(tupleKey);
        if (entry.canceled || code === 0 || code === null) {
          this.tunnels.delete(tunnelId);
        } else {
          tracked.info = {
            ...tracked.info,
            status: 'error',
            error: stderrText.trim() || `SSH 隧道异常退出 (code ${code})`,
          };
          this.pruneStaleErrorTunnels();
        }
        this.onTunnelsChanged();
      });

      const url = `${scheme}://127.0.0.1:${localPort}${safePath}`;
      try {
        await this.openExternal(url);
      } catch {
        // Tunnel is still live even if browser open had an issue
      }
      return { ok: true, url, tunnel: entry.info };
    } finally {
      this.startingTargetKeys.delete(targetKey);
    }
  }

  closeTunnel(tunnelId: string): ActionResult {
    const entry = this.tunnels.get(tunnelId);
    if (!entry) {
      return { ok: true };
    }
    entry.canceled = true;
    this.tunnels.delete(tunnelId);
    this.activeTupleKeys.delete(entry.tupleKey);
    entry.cancelWait?.();
    this.terminateTunnel(entry);
    this.onTunnelsChanged();
    return { ok: true };
  }

  disposeAll(): void {
    this.disposeEpoch += 1;
    const entries = Array.from(this.tunnels.values());
    this.tunnels.clear();
    this.activeTupleKeys.clear();
    for (const entry of entries) {
      entry.canceled = true;
      entry.cancelWait?.();
      this.terminateTunnel(entry);
    }
  }

  private waitForTunnelReady(
    entry: ManagedTunnel,
    localPort: number,
    getStderr: () => string,
  ): Promise<ActionResult> {
    const { child } = entry;
    return new Promise((resolve) => {
      const deadline = Date.now() + this.probePortTimeoutMs;
      let finished = false;
      let pollSleepTimer: NodeJS.Timeout | null = null;

      const finish = (result: ActionResult) => {
        if (finished) return;
        finished = true;
        entry.cancelWait = null;
        if (pollSleepTimer !== null) {
          clearTimeout(pollSleepTimer);
          pollSleepTimer = null;
        }
        child.removeListener('exit', onExit);
        child.removeListener('error', onError);
        resolve(result);
      };

      entry.cancelWait = () => {
        finish({ ok: false, message: 'SSH 隧道已取消' });
      };

      const onExit = (code: number | null) => {
        const err = getStderr().trim();
        finish({
          ok: false,
          message: err || `SSH 隧道启动失败 (退出码 ${code ?? 'unknown'})`,
        });
      };

      const onError = (err: Error) => {
        finish({ ok: false, message: `SSH 隧道启动异常: ${err.message}` });
      };

      if (entry.canceled) {
        finish({ ok: false, message: 'SSH 隧道已取消' });
        return;
      }

      child.once('exit', onExit);
      child.once('error', onError);

      const poll = async () => {
        while (!finished) {
          if (entry.canceled) {
            finish({ ok: false, message: 'SSH 隧道已取消' });
            return;
          }
          if (await this.probePort(localPort, 250)) {
            if (entry.canceled) {
              finish({ ok: false, message: 'SSH 隧道已取消' });
              return;
            }
            finish({ ok: true });
            return;
          }
          if (Date.now() >= deadline) {
            finish({
              ok: false,
              message: getStderr().trim() || '等待 SSH 隧道端口就绪超时，请确认免密 SSH 连通性',
            });
            return;
          }
          await new Promise<void>((r) => {
            pollSleepTimer = setTimeout(() => {
              pollSleepTimer = null;
              r();
            }, 120);
            pollSleepTimer.unref();
          });
        }
      };

      void poll();
    });
  }

  private pruneStaleErrorTunnels(): void {
    const errorIds: string[] = [];
    for (const [id, tunnel] of this.tunnels.entries()) {
      if (tunnel.info.status === 'error') {
        errorIds.push(id);
      }
    }
    const overflow = errorIds.length - MAX_ERROR_TUNNEL_ENTRIES;
    for (let i = 0; i < overflow; i += 1) {
      const id = errorIds[i];
      if (id !== undefined) {
        this.tunnels.delete(id);
      }
    }
  }

  private terminateTunnel(entry: ManagedTunnel): void {
    if (entry.killTimer !== null) {
      clearTimeout(entry.killTimer);
      entry.killTimer = null;
    }
    if (entry.child.exitCode === null && !entry.child.killed) {
      try {
        entry.child.kill('SIGTERM');
      } catch {
        // Ignore ESRCH
      }
      entry.killTimer = setTimeout(() => {
        if (entry.child.exitCode === null) {
          try {
            entry.child.kill('SIGKILL');
          } catch {
            // Ignore ESRCH
          }
        }
      }, 1500);
      entry.killTimer.unref();
    }
  }
}

export function resolvePtyHelperPath(appRoot: string, resourcesPath?: string): string {
  const candidates = [
    join(appRoot, 'scripts', 'pty_helper.py'),
    ...(resourcesPath ? [join(resourcesPath, 'scripts', 'pty_helper.py')] : []),
    join(process.cwd(), 'scripts', 'pty_helper.py'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? join(process.cwd(), 'scripts', 'pty_helper.py');
}
