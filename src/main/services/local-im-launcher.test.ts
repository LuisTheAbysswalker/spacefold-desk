import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalImStatus } from '../../shared/local-im-types';
import {
  LocalImLauncherService,
  extractCrashSummary,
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

function makeStatus(connected: boolean, error?: string | null): LocalImStatus {
  return {
    connected,
    enabled: true,
    url: 'http://127.0.0.1:3890',
    hasToken: false,
    latestPts: 0,
    unreadTotal: 0,
    activeRunsCount: 0,
    error: error ?? null,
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
  return projDir;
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

    // Persisted PID file exists
    const persistedRaw = await readFile(join(userData, 'local-im-managed.json'), 'utf8');
    expect(persistedRaw).toContain('9001');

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

    // Stop sends SIGTERM to verified managed PID
    const stopRes = await launcher.stopService();
    expect(stopRes.ok).toBe(true);
    expect(signals.some((s) => s.pid === 9001 && s.signal === 'SIGTERM')).toBe(true);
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
});
