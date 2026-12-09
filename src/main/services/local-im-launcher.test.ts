import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalImStatus } from '../../shared/local-im-types';
import {
  LocalImLauncherService,
  extractCrashSummary,
  isCommandMatchingProject,
  redactLauncherSecrets,
  resolveNode22Binary,
  validateLocalImProjectDir,
  type LauncherChildLike,
} from './local-im-launcher';

class FakeChild extends EventEmitter implements LauncherChildLike {
  readonly pid: number;
  unreffed = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  unref(): void {
    this.unreffed = true;
  }
}

function makeStatus(
  connected: boolean,
  error?: string | null,
  errorCode?: string | null,
): LocalImStatus {
  return {
    connected,
    enabled: true,
    url: 'http://127.0.0.1:3890',
    hasToken: false,
    latestPts: 0,
    unreadTotal: 0,
    activeRunsCount: 0,
    error: error ?? null,
    errorCode: errorCode ?? null,
  };
}

async function createFakeProject(
  rootDir: string,
  options?: { readonly dist?: boolean; readonly nodeModules?: boolean; readonly pkgName?: string },
): Promise<string> {
  const projDir = join(rootDir, 'local-im-agent');
  await mkdir(projDir, { recursive: true });
  await writeFile(
    join(projDir, 'package.json'),
    JSON.stringify({
      name: options?.pkgName ?? 'local-im-agent',
      scripts: { start: 'node dist/index.js', dev: 'tsx src/index.ts' },
    }),
    'utf8',
  );
  if (options?.nodeModules !== false) {
    await mkdir(join(projDir, 'node_modules', 'tsx', 'dist'), { recursive: true });
    await writeFile(join(projDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '// tsx', 'utf8');
  }
  if (options?.dist !== false) {
    await mkdir(join(projDir, 'dist'), { recursive: true });
    await writeFile(join(projDir, 'dist', 'index.js'), '// entry', 'utf8');
  } else {
    await mkdir(join(projDir, 'src'), { recursive: true });
    await writeFile(join(projDir, 'src', 'index.ts'), '// src entry', 'utf8');
  }
  return realpath(projDir);
}

describe('LocalImLauncherService', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'sf-im-launcher-'));
    tempDirs.push(dir);
    return dir;
  }

  it('validates project directories fail-closed (missing dir, wrong package, missing node_modules, dist vs tsx)', async () => {
    const tmp = await makeTempDir();

    const empty = await validateLocalImProjectDir('', tmp);
    expect(empty.valid).toBe(false);

    const missing = await validateLocalImProjectDir(join(tmp, 'nope'), tmp);
    expect(missing.valid).toBe(false);

    const noMods = await createFakeProject(join(tmp, 'case-nomods'), { nodeModules: false });
    const noModsRes = await validateLocalImProjectDir(noMods, tmp);
    expect(noModsRes.valid).toBe(false);
    expect(noModsRes.error).toContain('node_modules');

    const tsxOnly = await createFakeProject(join(tmp, 'case-tsx'), { dist: false });
    const tsxRes = await validateLocalImProjectDir(tsxOnly, tmp);
    expect(tsxRes.valid).toBe(true);
    expect(tsxRes.hasDistBuild).toBe(false);
    expect(tsxRes.hasTsxFallback).toBe(true);

    const fullProj = await createFakeProject(join(tmp, 'case-dist'), { dist: true });
    const distRes = await validateLocalImProjectDir(fullProj, tmp);
    expect(distRes.valid).toBe(true);
    expect(distRes.hasDistBuild).toBe(true);
  });

  it('resolves Node 22+ from PATH/nvm and fails closed when only older Node exists', async () => {
    const tmp = await makeTempDir();
    const binOld = join(tmp, 'bin-old');
    const binNew = join(tmp, 'bin-new');
    await mkdir(binOld, { recursive: true });
    await mkdir(binNew, { recursive: true });
    await writeFile(join(binOld, 'node'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(join(binNew, 'node'), '#!/bin/sh\n', { mode: 0o755 });

    const onlyOld = await resolveNode22Binary({
      homeDir: tmp,
      env: { PATH: binOld },
      probeNodeVersion: async (p) => (p === join(binOld, 'node') ? 'v20.11.0' : null),
    });
    expect(onlyOld.ok).toBe(false);
    if (!onlyOld.ok) {
      expect(onlyOld.message).toContain('Node 22+');
    }

    const found22 = await resolveNode22Binary({
      homeDir: tmp,
      env: { PATH: `${binOld}:${binNew}` },
      probeNodeVersion: async (p) => {
        if (p === join(binOld, 'node')) return 'v20.11.0';
        if (p === join(binNew, 'node')) return 'v22.14.0';
        return null;
      },
    });
    expect(found22.ok).toBe(true);
    if (found22.ok) {
      expect(found22.nodePath).toBe(join(binNew, 'node'));
      expect(found22.major).toBe(22);
    }
  });

  it('starts detached, persists verified PID, reconnects bridge, reads redacted logs, and stops safely', async () => {
    const tmp = await makeTempDir();
    const userData = join(tmp, 'userData');
    const binDir = join(tmp, 'bin');
    await mkdir(binDir, { recursive: true });
    const fakeNode = join(binDir, 'node');
    await writeFile(fakeNode, '#!/bin/sh\n', { mode: 0o755 });

    const projectDir = await createFakeProject(tmp);
    let bridgeConnected = false;
    let alivePid: number | null = null;
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    const reconnectBridge = vi.fn(async () => makeStatus(true));

    const launcher = new LocalImLauncherService({
      userDataPath: userData,
      initialProjectPath: projectDir,
      homeDir: tmp,
      env: { PATH: binDir },
      startupTimeoutMs: 2_000,
      pollIntervalMs: 10,
      stopTimeoutMs: 500,
      sleep: async () => undefined,
      probeNodeVersion: async (p) => (p === fakeNode ? 'v22.15.0' : null),
      readProcessCommand: async (pid) =>
        pid === alivePid ? `${fakeNode} ${join(projectDir, 'dist', 'index.js')}` : null,
      readProcessStartTime: async (pid) =>
        pid === alivePid ? 'Tue Dec  8 10:00:00 2026' : null,
      signalProcess: (pid, sig) => {
        signals.push({ pid, signal: sig });
        if (sig === 0) {
          if (pid !== alivePid) {
            const err = new Error('ESRCH') as NodeJS.ErrnoException;
            err.code = 'ESRCH';
            throw err;
          }
          return;
        }
        if (sig === 'SIGTERM' || sig === 'SIGKILL') {
          alivePid = null;
          bridgeConnected = false;
        }
      },
      spawnDetached: (_cmd, _args, opts) => {
        alivePid = 9001;
        bridgeConnected = true;
        void writeFile(
          opts.logPath,
          'started ok\nAuthorization: Bearer super_secret_token_12345\nADMIN_TOKEN=topsecret99\n',
          { flag: 'a' },
        );
        return new FakeChild(9001);
      },
      getBridgeStatus: () => makeStatus(bridgeConnected),
      refreshBridgeStatus: async () => makeStatus(bridgeConnected),
      reconnectBridge,
    });

    const startRes = await launcher.startService();
    expect(startRes.ok).toBe(true);
    if (startRes.ok) {
      expect(startRes.service.managedByDesk).toBe(true);
      expect(startRes.service.pid).toBe(9001);
      expect(startRes.service.state).toBe('running');
    }
    expect(reconnectBridge).toHaveBeenCalledTimes(1);

    // Persisted PID file exists with recorded processStartTime
    const persistedRaw = await readFile(join(userData, 'local-im-managed.json'), 'utf8');
    expect(persistedRaw).toContain('9001');
    expect(persistedRaw).toContain('Tue Dec  8 10:00:00 2026');

    // Redacted logs mask secrets
    const logs = await launcher.getLogs(50);
    expect(logs.ok).toBe(true);
    if (logs.ok) {
      const joined = logs.lines.join('\n');
      expect(joined).toContain('Bearer [REDACTED]');
      expect(joined).toContain('ADMIN_TOKEN=[REDACTED]');
      expect(joined).not.toContain('super_secret_token_12345');
      expect(joined).not.toContain('topsecret99');
    }

    // Stop sends SIGTERM to process group on POSIX (-pid) or direct PID on Windows
    const stopRes = await launcher.stopService();
    expect(stopRes.ok).toBe(true);
    const expectedStopTarget = process.platform === 'win32' ? 9001 : -9001;
    expect(signals.some((s) => s.pid === expectedStopTarget && s.signal === 'SIGTERM')).toBe(true);
  });

  it('refuses to kill unrelated recycled PID and surfaces redacted crash logs on premature exit', async () => {
    const tmp = await makeTempDir();
    const userData = join(tmp, 'userData');
    const binDir = join(tmp, 'bin');
    await mkdir(userData, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const fakeNode = join(binDir, 'node');
    await writeFile(fakeNode, '#!/bin/sh\n', { mode: 0o755 });
    const projectDir = await createFakeProject(tmp);

    // Seed stale PID file pointing to an unrelated process command
    await writeFile(
      join(userData, 'local-im-managed.json'),
      JSON.stringify({
        pid: 7777,
        projectPath: projectDir,
        startedAt: Date.now() - 60_000,
        logPath: join(projectDir, '.agent-runs', 'desk-launched.log'),
      }),
      'utf8',
    );

    const killedPids: number[] = [];
    const launcher = new LocalImLauncherService({
      userDataPath: userData,
      initialProjectPath: projectDir,
      homeDir: tmp,
      env: { PATH: binDir },
      startupTimeoutMs: 1_000,
      pollIntervalMs: 10,
      sleep: async () => undefined,
      probeNodeVersion: async (p) => (p === fakeNode ? 'v22.15.0' : null),
      readProcessCommand: async () => '/Applications/SomeOtherApp',
      readProcessStartTime: async () => null,
      signalProcess: (pid, sig) => {
        if (sig !== 0) killedPids.push(pid);
      },
      spawnDetached: (_cmd, _args, opts) => {
        const child = new FakeChild(9002);
        void writeFile(opts.logPath, 'Fatal: EADDRINUSE Bearer secret_leak_999\n', { flag: 'a' }).then(
          () => {
            child.emit('exit', 1, null);
          },
        );
        return child;
      },
      getBridgeStatus: () => makeStatus(false),
      refreshBridgeStatus: async () => makeStatus(false),
      reconnectBridge: async () => makeStatus(false),
    });

    const status = await launcher.getStatus();
    expect(status.managedByDesk).toBe(false);
    expect(status.pid).toBeNull();
    expect(killedPids).toHaveLength(0);

    const startRes = await launcher.startService();
    expect(startRes.ok).toBe(false);
    if (!startRes.ok) {
      expect(startRes.message).toContain('退出码 1');
      expect(startRes.message).not.toContain('secret_leak_999');
    }
    expect(redactLauncherSecrets('bot123456:AAH_very_secret_token_value')).toBe('[REDACTED]');
    expect(
      extractCrashSummary([
        '=== Spacefold Desk launch @ 2026-12-08T09:00:56.572Z (v26.13.1) ===',
        'Error: Missing required environment variable: TELEGRAM_BOT_TOKEN',
        '    at requiredEnv (file:///app/dist/config.js:109:15)',
        '    at ModuleJob.run (node:internal/modules/esm/module_job:569:25)',
      ]),
    ).toBe('Error: Missing required environment variable: TELEGRAM_BOT_TOKEN');
  });

  it('tightens command matching, fails closed when ps returns null, and re-verifies lstart before SIGKILL', async () => {
    const projectDir = '/opt/workspace/local-im-agent';
    expect(
      isCommandMatchingProject('/opt/homebrew/bin/node /opt/workspace/local-im-agent/dist/index.js', projectDir),
    ).toBe(true);
    expect(
      isCommandMatchingProject(
        '/opt/homebrew/bin/node /opt/workspace/local-im-agent/node_modules/tsx/dist/cli.mjs /opt/workspace/local-im-agent/src/index.ts',
        projectDir,
      ),
    ).toBe(true);
    // Reject editors/tools viewing project files or unrelated scripts
    expect(isCommandMatchingProject('vim /opt/workspace/local-im-agent/src/index.ts', projectDir)).toBe(false);
    expect(isCommandMatchingProject('tail -f /opt/workspace/local-im-agent/.agent-runs/desk-launched.log', projectDir)).toBe(false);
    expect(isCommandMatchingProject('node /opt/workspace/local-im-agent/dist/index.js.bak', projectDir)).toBe(false);
    expect(isCommandMatchingProject('node /opt/workspace/other-agent/dist/index.js', projectDir)).toBe(false);

    // 1. Fail-closed when readProcessCommand returns null (never treat PID as owned or signal it)
    const tmp = await makeTempDir();
    const userData = join(tmp, 'userData');
    await mkdir(userData, { recursive: true });
    const fakeProj = await createFakeProject(tmp);
    await writeFile(
      join(userData, 'local-im-managed.json'),
      JSON.stringify({
        pid: 8888,
        projectPath: fakeProj,
        startedAt: Date.now() - 10_000,
        logPath: join(fakeProj, '.agent-runs', 'desk-launched.log'),
        processStartTime: 'Tue Dec  8 10:00:00 2026',
      }),
      'utf8',
    );

    const killedNullCase: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    const nullCmdLauncher = new LocalImLauncherService({
      userDataPath: userData,
      initialProjectPath: fakeProj,
      homeDir: tmp,
      readProcessCommand: async () => null,
      readProcessStartTime: async () => 'Tue Dec  8 10:00:00 2026',
      signalProcess: (pid, sig) => {
        if (sig !== 0) killedNullCase.push({ pid, signal: sig });
      },
      getBridgeStatus: () => makeStatus(false),
      refreshBridgeStatus: async () => makeStatus(false),
      reconnectBridge: async () => makeStatus(false),
    });

    const nullStatus = await nullCmdLauncher.getStatus();
    expect(nullStatus.managedByDesk).toBe(false);
    const nullStop = await nullCmdLauncher.stopService();
    expect(nullStop.ok).toBe(true);
    expect(killedNullCase).toHaveLength(0);

    // 2. Re-verify lstart right before SIGKILL: if PID is recycled during stop wait, refuse SIGKILL!
    const userData2 = join(tmp, 'userData2');
    await mkdir(userData2, { recursive: true });
    await writeFile(
      join(userData2, 'local-im-managed.json'),
      JSON.stringify({
        pid: 8899,
        projectPath: fakeProj,
        startedAt: Date.now() - 10_000,
        logPath: join(fakeProj, '.agent-runs', 'desk-launched.log'),
        processStartTime: 'Tue Dec  8 10:00:00 2026',
      }),
      'utf8',
    );

    let nowTick = 1000;
    let currentLstart = 'Tue Dec  8 10:00:00 2026';
    const stopSignals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    const recycledBeforeKillLauncher = new LocalImLauncherService({
      userDataPath: userData2,
      initialProjectPath: fakeProj,
      homeDir: tmp,
      stopTimeoutMs: 200,
      now: () => nowTick,
      sleep: async (ms) => {
        nowTick += ms;
      },
      readProcessCommand: async () => `/opt/homebrew/bin/node ${join(fakeProj, 'dist', 'index.js')}`,
      readProcessStartTime: async () => currentLstart,
      signalProcess: (pid, sig) => {
        stopSignals.push({ pid, signal: sig });
        if (sig === 'SIGTERM') {
          // Simulate PID exited and immediately got recycled with a new start timestamp!
          currentLstart = 'Tue Dec  8 10:05:00 2026';
        }
      },
      getBridgeStatus: () => makeStatus(false),
      refreshBridgeStatus: async () => makeStatus(false),
      reconnectBridge: async () => makeStatus(false),
    });

    const stopRes = await recycledBeforeKillLauncher.stopService();
    expect(stopRes.ok).toBe(true);
    expect(stopSignals.some((s) => s.signal === 'SIGTERM')).toBe(true);
    expect(stopSignals.some((s) => s.signal === 'SIGKILL')).toBe(false);
  });

  it('reuses cachedNodePath across restarts, falls back to direct PID on group ESRCH, and honors structured auth errorCode', async () => {
    const tmp = await makeTempDir();
    const userData = join(tmp, 'userData');
    const binDir = join(tmp, 'bin');
    await mkdir(binDir, { recursive: true });
    const fakeNode = join(binDir, 'node');
    await writeFile(fakeNode, '#!/bin/sh\n', { mode: 0o755 });
    const projectDir = await createFakeProject(tmp);

    let alivePid: number | null = null;
    let authOnlyMode = true;
    const probeNodeVersion = vi.fn(async (p: string) => (p === fakeNode ? 'v22.15.0' : null));
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];

    const launcher = new LocalImLauncherService({
      userDataPath: userData,
      initialProjectPath: projectDir,
      homeDir: tmp,
      env: { PATH: binDir },
      startupTimeoutMs: 1_000,
      pollIntervalMs: 10,
      stopTimeoutMs: 200,
      sleep: async () => undefined,
      probeNodeVersion,
      readProcessCommand: async (pid) =>
        pid === alivePid ? `${fakeNode} ${join(projectDir, 'dist', 'index.js')}` : null,
      readProcessStartTime: async (pid) =>
        pid === alivePid ? 'Tue Dec  8 11:00:00 2026' : null,
      signalProcess: (pid, sig) => {
        signals.push({ pid, signal: sig });
        if (sig === 0) {
          if (pid !== alivePid) {
            const err = new Error('ESRCH') as NodeJS.ErrnoException;
            err.code = 'ESRCH';
            throw err;
          }
          return;
        }
        if (pid < 0) {
          // Simulate process group ESRCH -> must fall back safely to direct positive PID
          const err = new Error('ESRCH') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
        if (sig === 'SIGTERM' || sig === 'SIGKILL') {
          alivePid = null;
        }
      },
      spawnDetached: () => {
        alivePid = 9123;
        return new FakeChild(9123);
      },
      getBridgeStatus: () => makeStatus(false),
      refreshBridgeStatus: async () =>
        authOnlyMode
          ? makeStatus(false, 'Unauthorized', 'INVALID_TOKEN')
          : makeStatus(true),
      reconnectBridge: async () => makeStatus(true),
    });

    // 1. Structured errorCode INVALID_TOKEN (even with plain "Unauthorized" message) succeeds as auth-needed running daemon
    const firstStart = await launcher.startService();
    expect(firstStart.ok).toBe(true);
    const probesAfterFirstStart = probeNodeVersion.mock.calls.length;
    expect(probesAfterFirstStart).toBeGreaterThanOrEqual(1);

    // 2. Stop falls back from -9123 (ESRCH) to +9123
    const stopRes = await launcher.stopService();
    expect(stopRes.ok).toBe(true);
    if (process.platform !== 'win32') {
      expect(signals.some((s) => s.pid === -9123 && s.signal === 'SIGTERM')).toBe(true);
    }
    expect(signals.some((s) => s.pid === 9123 && s.signal === 'SIGTERM')).toBe(true);

    // 3. Second start reuses cachedNodePath without calling probeNodeVersion again
    authOnlyMode = false;
    const secondStart = await launcher.startService();
    expect(secondStart.ok).toBe(true);
    expect(probeNodeVersion).toHaveBeenCalledTimes(probesAfterFirstStart);
  });

  it('fails closed and retains managed PID record when process remains alive after SIGKILL', async () => {
    const tmp = await makeTempDir();
    const userData = join(tmp, 'userData');
    await mkdir(userData, { recursive: true });
    const fakeProj = await createFakeProject(tmp);
    const pidFile = join(userData, 'local-im-managed.json');
    await writeFile(
      pidFile,
      JSON.stringify({
        pid: 9444,
        projectPath: fakeProj,
        startedAt: Date.now() - 10_000,
        logPath: join(fakeProj, '.agent-runs', 'desk-launched.log'),
        processStartTime: 'Tue Dec  8 12:00:00 2026',
      }),
      'utf8',
    );

    let nowTick = 1_000;
    const launcher = new LocalImLauncherService({
      userDataPath: userData,
      initialProjectPath: fakeProj,
      homeDir: tmp,
      stopTimeoutMs: 200,
      now: () => nowTick,
      sleep: async (ms) => {
        nowTick += ms;
      },
      readProcessCommand: async () => `/opt/homebrew/bin/node ${join(fakeProj, 'dist', 'index.js')}`,
      readProcessStartTime: async () => 'Tue Dec  8 12:00:00 2026',
      // Process refuses to die even after SIGTERM and SIGKILL
      signalProcess: () => undefined,
      getBridgeStatus: () => makeStatus(false),
      refreshBridgeStatus: async () => makeStatus(false),
      reconnectBridge: async () => makeStatus(false),
    });

    const stopRes = await launcher.stopService();
    expect(stopRes.ok).toBe(false);
    // PID record MUST still exist on disk so future retries can target the still-running process
    const persisted = await readFile(pidFile, 'utf8');
    expect(persisted).toContain('9444');
  });
});
