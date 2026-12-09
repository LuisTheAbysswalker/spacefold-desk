import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
export const DEFAULT_FORCE_KILL_GRACE_MS = 500;

export class CliProcessError extends Error {
  readonly code?: string | number | null;
  readonly killed?: boolean;
  readonly timedOut?: boolean;
  readonly aborted?: boolean;
  readonly stdout: string;
  readonly stderr: string;

  constructor(
    message: string,
    options: {
      readonly name?: string;
      readonly code?: string | number | null;
      readonly killed?: boolean;
      readonly timedOut?: boolean;
      readonly aborted?: boolean;
      readonly stdout?: string;
      readonly stderr?: string;
    } = {},
  ) {
    super(message);
    this.name = options.name ?? 'CliProcessError';
    this.code = options.code;
    this.killed = options.killed;
    this.timedOut = options.timedOut;
    this.aborted = options.aborted;
    this.stdout = options.stdout ?? '';
    this.stderr = options.stderr ?? '';
  }
}

export interface SpawnCliWithStdinAndTimeoutOptions {
  readonly binPath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdinText?: string;
  readonly appendTrailingNewline?: boolean;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly maxBufferBytes?: number;
  readonly forceKillGraceMs?: number;
  readonly onStdoutLine?: (line: string) => void;
  readonly onSpawn?: (pid: number | undefined) => void;
  readonly formatMessages?: {
    readonly timeout?: (timeoutMs: number) => string;
    readonly stdoutLimit?: (maxBufferBytes: number) => string;
    readonly stderrLimit?: (maxBufferBytes: number) => string;
    readonly spawnError?: (err: NodeJS.ErrnoException, binPath: string) => string;
    readonly nonZeroExit?: (code: number | null) => string;
  };
}

export interface SpawnCliResult {
  readonly stdout: string;
  readonly stderr: string;
}

function readErrnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code: unknown = err.code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return undefined;
}

/**
 * Spawns a CLI subprocess with bounded stdout/stderr buffers, stdin delivery, abort & timeout handling,
 * POSIX process-group cleanup (`detached: true` + `process.kill(-pid, sig)`), and reliable `SIGKILL`
 * escalation whose timer is cleared ONLY on real child `'exit'` / `'close'` (never inside promise cleanup).
 */
export function spawnCliWithStdinAndTimeout(
  options: SpawnCliWithStdinAndTimeoutOptions,
): Promise<SpawnCliResult> {
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_CLI_MAX_BUFFER_BYTES;
  const forceKillGraceMs = options.forceKillGraceMs ?? DEFAULT_FORCE_KILL_GRACE_MS;
  const isPosix = process.platform !== 'win32';

  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(new CliProcessError('Aborted', { name: 'AbortError', aborted: true }));
      return;
    }

    const child = spawn(options.binPath, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: isPosix,
    });

    // Attach permanent stdin error listener immediately ([node/stream-error-listener])
    if (child.stdin) {
      child.stdin.on('error', () => undefined);
    }

    options.onSpawn?.(child.pid);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutDecoder = new StringDecoder('utf8');
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let pendingLine = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let exited = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

    const clearForceKillTimer = (): void => {
      if (forceKillTimer !== null) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    };

    const sendSignal = (sig: NodeJS.Signals): void => {
      if (isPosix && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch (err: unknown) {
          if (readErrnoCode(err) === 'ESRCH') {
            return;
          }
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Ignore if already exited
      }
    };

    const killChild = (): void => {
      if (exited) {
        return;
      }
      sendSignal('SIGTERM');
      if (forceKillTimer === null) {
        forceKillTimer = setTimeout(() => {
          forceKillTimer = null;
          if (!exited) {
            sendSignal('SIGKILL');
          }
        }, forceKillGraceMs);
        forceKillTimer.unref();
      }
    };

    // Clear forceKillTimer ONLY when the child actually exits or closes — NEVER inside cleanup()!
    child.once('exit', () => {
      exited = true;
      clearForceKillTimer();
    });
    child.once('close', () => {
      exited = true;
      clearForceKillTimer();
    });

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      options.signal.removeEventListener('abort', onAbort);
    };

    const finishReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const finishResolve = (stdout: string, stderr: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ stdout, stderr });
    };

    const onAbort = (): void => {
      aborted = true;
      killChild();
      finishReject(new CliProcessError('Aborted', { name: 'AbortError', aborted: true }));
    };
    options.signal.addEventListener('abort', onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killChild();
      const timeoutMsg =
        options.formatMessages?.timeout?.(options.timeoutMs) ??
        `Command timed out after ${options.timeoutMs}ms`;
      finishReject(
        new CliProcessError(timeoutMsg, {
          killed: true,
          timedOut: true,
          stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
          stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8'),
        }),
      );
    }, options.timeoutMs);
    timeoutTimer.unref();

    const emitLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) return;
      try {
        options.onStdoutLine?.(trimmed);
      } catch {
        // Never allow stream callback failure to break CLI execution
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxBufferBytes) {
        killChild();
        const limitMsg =
          options.formatMessages?.stdoutLimit?.(maxBufferBytes) ??
          `CLI stdout exceeded ${maxBufferBytes} byte limit`;
        finishReject(
          new CliProcessError(limitMsg, {
            stdout: Buffer.concat(stdoutChunks, stdoutBytes - chunk.byteLength).toString('utf8'),
            stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8'),
          }),
        );
        return;
      }
      stdoutChunks.push(chunk);

      if (options.onStdoutLine) {
        pendingLine += stdoutDecoder.write(chunk);
        const lines = pendingLine.split(/\r?\n/);
        pendingLine = lines.pop() ?? '';
        for (const line of lines) {
          emitLine(line);
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (settled) return;
      stderrBytes += chunk.byteLength;
      if (stderrBytes > maxBufferBytes) {
        killChild();
        const limitMsg =
          options.formatMessages?.stderrLimit?.(maxBufferBytes) ??
          `CLI stderr exceeded ${maxBufferBytes} byte limit`;
        finishReject(
          new CliProcessError(limitMsg, {
            stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
            stderr: Buffer.concat(stderrChunks, stderrBytes - chunk.byteLength).toString('utf8'),
          }),
        );
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      exited = true;
      clearForceKillTimer();
      const errMsg = options.formatMessages?.spawnError?.(err, options.binPath) ?? err.message;
      finishReject(
        new CliProcessError(errMsg, {
          name: err.name,
          code: err.code,
          stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
          stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8'),
        }),
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      if (options.onStdoutLine) {
        pendingLine += stdoutDecoder.end();
        for (const line of pendingLine.split(/\r?\n/)) {
          emitLine(line);
        }
        pendingLine = '';
      }
      const stdout = Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8');
      const stderr = Buffer.concat(stderrChunks, stderrBytes).toString('utf8');

      if (aborted) {
        finishReject(new CliProcessError('Aborted', { name: 'AbortError', aborted: true, stdout, stderr }));
        return;
      }
      if (timedOut) {
        const timeoutMsg =
          options.formatMessages?.timeout?.(options.timeoutMs) ??
          `Command timed out after ${options.timeoutMs}ms`;
        finishReject(
          new CliProcessError(timeoutMsg, {
            killed: true,
            timedOut: true,
            stdout,
            stderr,
          }),
        );
        return;
      }
      if (code !== 0) {
        const exitMsg =
          options.formatMessages?.nonZeroExit?.(code) ??
          `CLI exited with code ${code ?? 'unknown'}`;
        finishReject(
          new CliProcessError(exitMsg, {
            code,
            stdout,
            stderr,
          }),
        );
        return;
      }
      finishResolve(stdout, stderr);
    });

    if (child.stdin && child.stdin.writable && !child.stdin.destroyed && !child.stdin.writableEnded) {
      if (options.stdinText !== undefined && options.stdinText.length > 0) {
        const payload =
          options.appendTrailingNewline && !options.stdinText.endsWith('\n')
            ? `${options.stdinText}\n`
            : options.stdinText;
        child.stdin.end(payload, 'utf8');
      } else {
        child.stdin.end();
      }
    }
  });
}
