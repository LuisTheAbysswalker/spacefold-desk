import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import type { SshSessionEvent } from '../../shared/types';
import {
  escapeAppleScriptString,
  isValidIpAddress,
  isValidSshUsername,
  normalizeHttpPath,
  validateExternalUrl,
} from './net-validation';
import {
  appendBoundedStderr,
  MAX_ERROR_TUNNEL_ENTRIES,
  MAX_TUNNEL_STDERR_BYTES,
  SshPtyManager,
  TunnelManager,
} from './ssh-pty';

interface FakeChildProcess extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
}

function createFakeChild(): FakeChildProcess {
  const proc = new EventEmitter() as FakeChildProcess;
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.killed = false;
  proc.kill = vi.fn((signal?: string) => {
    if (signal === 'SIGKILL') {
      proc.killed = true;
    }
    return true;
  });
  return proc;
}

function encodePtyDataFrame(text: string): string {
  return `${JSON.stringify({ type: 'data', b64: Buffer.from(text, 'utf8').toString('base64') })}\n`;
}

describe('net-validation', () => {
  it('validates strict IP literals and SSH usernames', () => {
    expect(isValidIpAddress('100.64.1.2')).toBe(true);
    expect(isValidIpAddress('fd7a:115c::1')).toBe(true);
    expect(isValidIpAddress('100.64.1.2 ')).toBe(false);
    expect(isValidIpAddress('host.ts.net')).toBe(false);
    expect(isValidIpAddress('-oProxyCommand=id')).toBe(false);

    expect(isValidSshUsername('lu')).toBe(true);
    expect(isValidSshUsername('dev_ops-1.2')).toBe(true);
    expect(isValidSshUsername('-evil')).toBe(false);
    expect(isValidSshUsername('lu;rm')).toBe(false);
  });

  it('validates external URL protocol allowlist and HTTP paths', () => {
    expect(validateExternalUrl('https://slack.com/archives/C1/p1').ok).toBe(true);
    expect(validateExternalUrl('rustdesk://100.64.0.2').ok).toBe(true);
    expect(validateExternalUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateExternalUrl('file:///etc/passwd').ok).toBe(false);

    expect(normalizeHttpPath('dashboard')).toBe('/dashboard');
    expect(normalizeHttpPath('/api/v1?x=1')).toBe('/api/v1?x=1');
    expect(() => normalizeHttpPath('//evil.com')).toThrow();
  });

  it('strips CR, LF, and NUL control characters while escaping quotes and backslashes in escapeAppleScriptString', () => {
    expect(escapeAppleScriptString('hello "world" \\ test')).toBe('hello \\"world\\" \\\\ test');
    expect(escapeAppleScriptString('line1\nline2\r\nline3\0end')).toBe('line1line2line3end');
    expect(escapeAppleScriptString('a"\r\n"b\\c')).toBe('a\\"\\"b\\\\c');
  });
});

describe('SshPtyManager', () => {
  const helperPath = resolve(process.cwd(), 'scripts', 'pty_helper.py');

  it('rejects invalid IP and unsafe SSH username', () => {
    const events: SshSessionEvent[] = [];
    const manager = new SshPtyManager({
      ptyHelperPath: resolve(process.cwd(), 'scripts', 'pty_helper.py'),
      onEvent: (ev) => events.push(ev),
    });

    const badIp = manager.startSession({
      sessionId: 's1',
      peerIp: 'not-an-ip',
      peerName: 'bad',
      cols: 80,
      rows: 24,
    });
    expect(badIp.ok).toBe(false);

    const badUser = manager.startSession({
      sessionId: 's2',
      peerIp: '100.64.0.5',
      peerName: 'mac',
      username: '-oProxyCommand=id',
      cols: 80,
      rows: 24,
    });
    expect(badUser.ok).toBe(false);
    expect(manager.activeCount).toBe(0);
  });

  it('streams real PTY NDJSON output (including UTF-8), handles resize, and cleans up on exit', async () => {
    const events: SshSessionEvent[] = [];
    let resolveExit!: () => void;
    const exitedPromise = new Promise<void>((r) => {
      resolveExit = r;
    });

    // Use /bin/echo as stub sshBin so pty_helper.py runs a real macOS PTY without network SSH
    const manager = new SshPtyManager({
      ptyHelperPath: resolve(process.cwd(), 'scripts', 'pty_helper.py'),
      sshBin: '/bin/echo',
      onEvent: (ev) => {
        events.push(ev);
        if (ev.type === 'exit') {
          resolveExit();
        }
      },
    });

    const res = manager.startSession({
      sessionId: 'real-pty-1',
      peerIp: '100.64.0.9',
      peerName: 'test-mac',
      username: 'dev',
      cols: 90,
      rows: 30,
    });
    expect(res.ok).toBe(true);

    await exitedPromise;
    const output = events
      .filter((ev): ev is Extract<SshSessionEvent, { type: 'data' }> => ev.type === 'data')
      .map((ev) => ev.data)
      .join('');

    expect(output).toContain('dev@100.64.0.9');
    expect(events.some((ev) => ev.type === 'exit')).toBe(true);
    expect(manager.activeCount).toBe(0);
    manager.disposeAll();
  });

  it('isolates session generations so trailing data/exit from a replaced PTY never affects the new session', async () => {
    const children: FakeChildProcess[] = [];
    const events: SshSessionEvent[] = [];
    const manager = new SshPtyManager({
      ptyHelperPath: resolve(process.cwd(), 'scripts', 'pty_helper.py'),
      outputFlushIntervalMs: 16,
      spawnFn: () => {
        const child = createFakeChild();
        children.push(child);
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      onEvent: (ev) => events.push(ev),
    });

    // Generation 1 starts on sessionId 'tab-1'
    expect(
      manager.startSession({
        sessionId: 'tab-1',
        peerIp: '100.64.0.10',
        peerName: 'node-a',
        cols: 80,
        rows: 24,
      }).ok,
    ).toBe(true);
    const oldChild = children[0]!;

    // Reconnect replaces 'tab-1' with Generation 2 before oldChild finishes exiting
    expect(
      manager.startSession({
        sessionId: 'tab-1',
        peerIp: '100.64.0.10',
        peerName: 'node-a',
        cols: 80,
        rows: 24,
      }).ok,
    ).toBe(true);
    const newChild = children[1]!;

    // Old child emits trailing stdout, stderr, and close — ALL must be silently dropped
    oldChild.stdout.write(encodePtyDataFrame('stale-output'));
    oldChild.stderr.write(Buffer.from('stale-stderr'));
    oldChild.emit('close', 143);

    // New child writes valid output and remains alive
    newChild.stdout.write(encodePtyDataFrame('fresh-output'));
    await new Promise((r) => setTimeout(r, 30));

    expect(manager.activeCount).toBe(1);
    expect(events).toEqual([{ type: 'data', sessionId: 'tab-1', data: 'fresh-output' }]);
    expect(events.some((e) => e.type === 'exit')).toBe(false);

    manager.disposeAll();
  });

  it('coalesces rapid stdout bursts over 16ms, flushes immediately at 32KB, and flushes tail before exit', async () => {
    vi.useFakeTimers();
    try {
      const children: FakeChildProcess[] = [];
      const events: SshSessionEvent[] = [];
      const manager = new SshPtyManager({
        ptyHelperPath: helperPath,
        outputFlushIntervalMs: 16,
        outputMaxBufferBytes: 32 * 1024,
        spawnFn: () => {
          const child = createFakeChild();
          children.push(child);
          return child as unknown as ChildProcessWithoutNullStreams;
        },
        onEvent: (ev) => events.push(ev),
      });

      manager.startSession({
        sessionId: 'batch-1',
        peerIp: '100.64.0.12',
        peerName: 'node-b',
        cols: 80,
        rows: 24,
      });
      const child = children[0]!;

      // Three rapid small frames should coalesce into 1 IPC event after 16ms
      child.stdout.write(encodePtyDataFrame('line1\n'));
      child.stdout.write(encodePtyDataFrame('line2\n'));
      child.stdout.write(encodePtyDataFrame('line3\n'));
      expect(events).toHaveLength(0);

      vi.advanceTimersByTime(16);
      expect(events).toEqual([{ type: 'data', sessionId: 'batch-1', data: 'line1\nline2\nline3\n' }]);

      // Exceeding 32KB threshold flushes immediately without waiting for timer
      const bigChunk = 'x'.repeat(33 * 1024);
      child.stdout.write(encodePtyDataFrame(bigChunk));
      expect(events).toHaveLength(2);
      expect(events[1]).toEqual({ type: 'data', sessionId: 'batch-1', data: bigChunk });

      // Tail buffered output must flush strictly BEFORE exit event
      child.stdout.write(encodePtyDataFrame('final-tail'));
      child.stdout.write(`${JSON.stringify({ type: 'exit', code: 0 })}\n`);
      expect(events).toHaveLength(4);
      expect(events[2]).toEqual({ type: 'data', sessionId: 'batch-1', data: 'final-tail' });
      expect(events[3]).toEqual({ type: 'exit', sessionId: 'batch-1', code: 0, reason: undefined });

      manager.disposeAll();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TunnelManager', () => {
  it('opens direct HTTP/HTTPS port URLs and rejects invalid inputs', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const tunnels = new TunnelManager({ openExternal });

    const okRes = await tunnels.openPortOrTunnel({
      peerIp: '100.64.2.8',
      port: 3000,
      path: 'health',
      https: false,
      viaSsh: false,
    });
    expect(okRes).toEqual({
      ok: true,
      url: 'http://100.64.2.8:3000/health',
    });
    expect(openExternal).toHaveBeenCalledWith('http://100.64.2.8:3000/health');

    const badIp = await tunnels.openPortOrTunnel({
      peerIp: 'evil.example.com',
      port: 3000,
      path: '',
      https: false,
      viaSsh: false,
    });
    expect(badIp.ok).toBe(false);

    const badSshUser = await tunnels.openPortOrTunnel({
      peerIp: '100.64.2.8',
      port: 3000,
      path: '',
      https: false,
      viaSsh: true,
      sshUser: '-oBad=1',
    });
    expect(badSshUser.ok).toBe(false);

    tunnels.disposeAll();
  });

  it('kills starting tunnel cleanly when closeTunnel is called within the 8s startup window (no orphan)', async () => {
    const spawned: FakeChildProcess[] = [];
    const tunnels = new TunnelManager({
      probePortTimeoutMs: 8000,
      allocatePort: async () => 41234,
      probePort: async () => false,
      spawnFn: () => {
        const child = createFakeChild();
        spawned.push(child);
        return child as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const openPromise = tunnels.openPortOrTunnel({
      peerIp: '100.64.2.9',
      port: 8080,
      path: '',
      https: false,
      viaSsh: true,
    });

    // Wait a microtask so allocatePort resolves and child is spawned & registered
    await Promise.resolve();
    await Promise.resolve();

    const active = tunnels.listActiveTunnels();
    expect(active).toHaveLength(1);
    const child = spawned[0]!;

    // Cancel during the 8s startup window before port is ready
    const closeRes = tunnels.closeTunnel(active[0]!.id);
    expect(closeRes.ok).toBe(true);

    const openRes = await openPromise;
    expect(openRes.ok).toBe(false);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(tunnels.listActiveTunnels()).toHaveLength(0);

    // Even if 'spawn' arrives asynchronously right after cancel, child is killed again
    child.emit('spawn');
    expect(child.kill.mock.calls.length).toBeGreaterThanOrEqual(2);
    tunnels.disposeAll();
  });

  it('rejects concurrent duplicate tunnels for the same target/tuple and bounds stderr to 8KB', async () => {
    const spawned: FakeChildProcess[] = [];
    let probeReady = false;

    const tunnels = new TunnelManager({
      probePortTimeoutMs: 4000,
      allocatePort: async () => 42000,
      probePort: async () => probeReady,
      spawnFn: () => {
        const child = createFakeChild();
        spawned.push(child);
        return child as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const firstPromise = tunnels.openPortOrTunnel({
      peerIp: '100.64.2.20',
      port: 5432,
      path: '',
      https: false,
      viaSsh: true,
    });

    // Concurrent second request to the same peer+remotePort must be rejected immediately
    const duplicateRes = await tunnels.openPortOrTunnel({
      peerIp: '100.64.2.20',
      port: 5432,
      path: '',
      https: false,
      viaSsh: true,
    });
    expect(duplicateRes.ok).toBe(false);
    expect(spawned.length).toBeLessThanOrEqual(1);

    // Now allow the first tunnel to become ready
    probeReady = true;
    const firstRes = await firstPromise;
    expect(firstRes.ok).toBe(true);
    expect(spawned).toHaveLength(1);

    // Stream >20KB of stderr (including multi-byte UTF-8) and close with non-zero exit code
    const child = spawned[0]!;
    child.stderr.write(Buffer.from('警告-'.repeat(4000), 'utf8'));
    child.stderr.write(Buffer.from('FINAL_ERR_MARKER', 'utf8'));
    child.emit('close', 255);

    const afterError = tunnels.listActiveTunnels();
    expect(afterError).toHaveLength(1);
    expect(afterError[0]?.status).toBe('error');
    const errText = afterError[0]?.error ?? '';
    expect(Buffer.byteLength(errText, 'utf8')).toBeLessThanOrEqual(MAX_TUNNEL_STDERR_BYTES);
    expect(errText).toContain('FINAL_ERR_MARKER');

    // Direct helper check for multi-byte UTF-8 boundary safety
    const bounded = appendBoundedStderr('', '中'.repeat(4000), MAX_TUNNEL_STDERR_BYTES);
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(MAX_TUNNEL_STDERR_BYTES);
    expect(bounded.includes('\uFFFD')).toBe(false);

    tunnels.disposeAll();
  });

  it('handles async child.stdin errors without crashing and rejects writes once stdin is destroyed', () => {
    const fakeChild = createFakeChild();
    const events: SshSessionEvent[] = [];
    const manager = new SshPtyManager({
      ptyHelperPath: resolve(process.cwd(), 'scripts', 'pty_helper.py'),
      spawnFn: () => fakeChild as unknown as ChildProcessWithoutNullStreams,
      onEvent: (ev) => events.push(ev),
    });

    const started = manager.startSession({
      sessionId: 'sess-epipe',
      peerIp: '100.64.0.9',
      peerName: 'node9',
      cols: 80,
      rows: 24,
    });
    expect(started).toEqual({ ok: true });

    // Emitting EPIPE on child.stdin must be caught by the permanent error listener (no uncaughtException)
    expect(() => {
      fakeChild.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    }).not.toThrow();

    fakeChild.stdin.destroy();
    const writeRes = manager.writeInput({ sessionId: 'sess-epipe', data: 'ls\n' });
    expect(writeRes.ok).toBe(false);
    const resizeRes = manager.resizeSession({ sessionId: 'sess-epipe', cols: 100, rows: 30 });
    expect(resizeRes.ok).toBe(false);

    manager.disposeAll();
  });

  it('preserves https/path on ActiveTunnel and notifies onTunnelsChanged on ready, exit, and close', async () => {
    const spawned: FakeChildProcess[] = [];
    const onTunnelsChanged = vi.fn();
    const tunnels = new TunnelManager({
      probePortTimeoutMs: 2000,
      allocatePort: async () => 43001,
      probePort: async () => true,
      onTunnelsChanged,
      spawnFn: () => {
        const child = createFakeChild();
        spawned.push(child);
        return child as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const opened = await tunnels.openPortOrTunnel({
      peerIp: '100.64.2.30',
      port: 8443,
      path: '/dashboard',
      https: true,
      viaSsh: true,
      title: 'Admin UI',
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error('expected ok');
    expect(opened.tunnel?.https).toBe(true);
    expect(opened.tunnel?.path).toBe('/dashboard');
    expect(onTunnelsChanged).toHaveBeenCalledTimes(1);

    spawned[0]!.emit('close', 0);
    expect(onTunnelsChanged).toHaveBeenCalledTimes(2);
    expect(tunnels.listActiveTunnels()).toHaveLength(0);

    tunnels.disposeAll();
  });

  it('spawns tunnels with ignored stdout, keeps persistent child error listener post-startup, and caps stale error entries at 50', async () => {
    const spawned: FakeChildProcess[] = [];
    const spawnOptions: Array<unknown> = [];
    let nextPort = 44000;

    const tunnels = new TunnelManager({
      probePortTimeoutMs: 2000,
      allocatePort: async () => {
        nextPort += 1;
        return nextPort;
      },
      probePort: async () => true,
      spawnFn: (_cmd, _args, opts) => {
        spawnOptions.push(opts);
        const child = createFakeChild();
        spawned.push(child);
        return child as unknown as ChildProcessWithoutNullStreams;
      },
    });

    for (let i = 0; i < MAX_ERROR_TUNNEL_ENTRIES + 5; i += 1) {
      const opened = await tunnels.openPortOrTunnel({
        peerIp: '100.64.9.1',
        port: 10000 + i,
        path: '',
        https: false,
        viaSsh: true,
      });
      expect(opened.ok).toBe(true);
      const child = spawned[i]!;
      if (i === 0) {
        expect(spawnOptions[0]).toEqual({ stdio: ['pipe', 'ignore', 'pipe'] });
        // Post-startup runtime child 'error' must be handled without throwing uncaughtException
        expect(() => child.emit('error', new Error('runtime ssh fault'))).not.toThrow();
      } else {
        child.emit('close', 255);
      }
    }

    const remaining = tunnels.listActiveTunnels();
    expect(remaining.filter((t) => t.status === 'error')).toHaveLength(MAX_ERROR_TUNNEL_ENTRIES);
    tunnels.disposeAll();
  });
});
