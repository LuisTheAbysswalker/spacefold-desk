import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { CliProcessError, spawnCliWithStdinAndTimeout } from './cli-process';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

async function waitForPidDead(pid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
  return !isPidAlive(pid);
}

describe('spawnCliWithStdinAndTimeout', () => {
  it('escalates to SIGKILL and actually kills a child that ignores SIGTERM on abort', async () => {
    const controller = new AbortController();
    let childPid: number | undefined;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const script =
      "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);";

    const runPromise = spawnCliWithStdinAndTimeout({
      binPath: process.execPath,
      args: ['-e', script],
      cwd: tmpdir(),
      env: process.env,
      timeoutMs: 10_000,
      forceKillGraceMs: 150,
      signal: controller.signal,
      onSpawn: (pid) => {
        childPid = pid;
      },
      onStdoutLine: (line) => {
        if (line === 'READY') {
          resolveReady();
        }
      },
    });

    await readyPromise;
    expect(typeof childPid).toBe('number');
    expect(isPidAlive(childPid!)).toBe(true);

    // Abort triggers SIGTERM, promise rejects immediately, and SIGKILL timer MUST survive cleanup()
    controller.abort();
    await expect(runPromise).rejects.toThrow(CliProcessError);

    const reaped = await waitForPidDead(childPid!, 3_000);
    expect(reaped).toBe(true);
  });

  it('reaps both child and spawned grandchild via POSIX process group on abort', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const controller = new AbortController();
    let childPid: number | undefined;
    let grandchildPid: number | undefined;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const script = [
      "const { spawn } = require('node:child_process');",
      "process.on('SIGTERM', () => {});",
      "const gc = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { stdio: 'ignore' });",
      "console.log('GC:' + gc.pid);",
      'setInterval(() => {}, 1000);',
    ].join(' ');

    const runPromise = spawnCliWithStdinAndTimeout({
      binPath: process.execPath,
      args: ['-e', script],
      cwd: tmpdir(),
      env: process.env,
      timeoutMs: 10_000,
      forceKillGraceMs: 150,
      signal: controller.signal,
      onSpawn: (pid) => {
        childPid = pid;
      },
      onStdoutLine: (line) => {
        if (line.startsWith('GC:')) {
          grandchildPid = Number(line.slice(3));
          resolveReady();
        }
      },
    });

    await readyPromise;
    expect(typeof childPid).toBe('number');
    expect(typeof grandchildPid).toBe('number');
    expect(isPidAlive(childPid!)).toBe(true);
    expect(isPidAlive(grandchildPid!)).toBe(true);

    controller.abort();
    await expect(runPromise).rejects.toThrow('Aborted');

    const [childDead, grandchildDead] = await Promise.all([
      waitForPidDead(childPid!, 3_000),
      waitForPidDead(grandchildPid!, 3_000),
    ]);
    expect(childDead).toBe(true);
    expect(grandchildDead).toBe(true);
  });

  it('delivers stdin cleanly and streams stdout lines on normal exit', async () => {
    const controller = new AbortController();
    const lines: string[] = [];
    const res = await spawnCliWithStdinAndTimeout({
      binPath: process.execPath,
      args: [
        '-e',
        "let d=''; process.stdin.on('data', c => d += c); process.stdin.on('end', () => process.stdout.write('ECHO:' + d.trim() + '\\n'));",
      ],
      cwd: tmpdir(),
      env: process.env,
      stdinText: 'hello-spacefold',
      timeoutMs: 5_000,
      signal: controller.signal,
      onStdoutLine: (line) => lines.push(line),
    });

    expect(res.stdout.trim()).toBe('ECHO:hello-spacefold');
    expect(lines).toEqual(['ECHO:hello-spacefold']);
  });
});
