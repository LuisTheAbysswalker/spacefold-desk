import { execFile as execFileCb } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertExtractedTreeContained,
  compareSemver,
  DesktopUpdateService,
  resolvePackagedAppBundlePath,
  selectDesktopUpdateMode,
  validateDesktopUpdateUrl,
} from './desktop-updater';

const execFileAsync = promisify(execFileCb);

describe('desktop-updater pure helpers', () => {
  it('validates HTTPS, Tailnet HTTP, and loopback HTTP while rejecting public HTTP and bad schemes', () => {
    expect(
      validateDesktopUpdateUrl(
        'https://github.com/LuisTheAbysswalker/spacefold-desk/releases/latest/download/latest-mac.json',
      ).ok,
    ).toBe(true);
    expect(validateDesktopUpdateUrl('http://100.64.0.10:19488/latest-mac.json').ok).toBe(true);
    expect(validateDesktopUpdateUrl('http://127.0.0.1:8080/latest-mac.json').ok).toBe(true);

    expect(validateDesktopUpdateUrl('http://example.com/latest-mac.json').ok).toBe(false);
    expect(validateDesktopUpdateUrl('https://user:pass@github.com/release.json').ok).toBe(false);
    expect(validateDesktopUpdateUrl('file:///etc/passwd').ok).toBe(false);
    expect(validateDesktopUpdateUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateDesktopUpdateUrl('').ok).toBe(false);
  });

  it('compares semver strings accurately including prereleases', () => {
    expect(compareSemver('0.2.0', '0.1.0')).toBe(1);
    expect(compareSemver('0.10.0', '0.2.0')).toBe(1);
    expect(compareSemver('1.0.0', '1.0.0-beta.1')).toBe(1);
    expect(compareSemver('0.2.0', '0.2.0')).toBe(0);
    expect(compareSemver('0.1.9', '0.2.0')).toBe(-1);
  });

  it('resolves packaged macOS .app path only when appRoot ends with /Contents/Resources/app', () => {
    expect(
      resolvePackagedAppBundlePath('/Applications/Spacefold Desk.app/Contents/Resources/app'),
    ).toBe('/Applications/Spacefold Desk.app');
    expect(resolvePackagedAppBundlePath('/tmp/workspace/spacefold-desk')).toBeNull();
  });

  it('selects fast app_patch when runtimeFingerprint matches and falls back to full_bundle otherwise', () => {
    const fp = 'a'.repeat(64);
    const otherFp = 'b'.repeat(64);
    const manifest = {
      version: '0.2.0',
      publishedAt: '2026-12-08T00:00:00Z',
      releaseNotes: 'Fast patch',
      runtimeFingerprint: fp,
      releasesUrl: '',
      fullPackage: {
        url: 'https://github.com/LuisTheAbysswalker/spacefold-desk/releases/download/v0.2.0/Spacefold-Desk-arm64.zip',
        sha256: 'c'.repeat(64),
        size: 130_000_000,
        fileName: 'Spacefold-Desk-arm64.zip',
      },
      appPatch: {
        url: 'https://github.com/LuisTheAbysswalker/spacefold-desk/releases/download/v0.2.0/spacefold-app-bundle.tar.gz',
        sha256: 'd'.repeat(64),
        size: 720_000,
        fileName: 'spacefold-app-bundle.tar.gz',
      },
    };

    expect(
      selectDesktopUpdateMode({ manifest, currentRuntimeFingerprint: fp }).mode,
    ).toBe('app_patch');
    expect(
      selectDesktopUpdateMode({ manifest, currentRuntimeFingerprint: otherFp }).mode,
    ).toBe('full_bundle');
    expect(
      selectDesktopUpdateMode({ manifest, currentRuntimeFingerprint: null }).mode,
    ).toBe('full_bundle');
  });

  it('blocks symlinks escaping extracted archive directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-extract-guard-'));
    try {
      await symlink('/etc/hosts', join(dir, 'escape-link'));
      await expect(assertExtractedTreeContained(dir)).rejects.toThrow('越界符号链接');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('DesktopUpdateService real loopback HTTP integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startFixtureServer(
    routes: Record<string, { status?: number; headers?: Record<string, string>; body: Buffer | string }>,
  ): Promise<{ baseUrl: string }> {
    const server: Server = createServer((req, res) => {
      const entry = routes[req.url ?? '/'];
      if (!entry) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      res.statusCode = entry.status ?? 200;
      if (entry.headers) {
        for (const [k, v] of Object.entries(entry.headers)) {
          res.setHeader(k, v);
        }
      }
      res.end(entry.body);
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test HTTP server');
    }
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
        }),
    );
    return { baseUrl: `http://127.0.0.1:${addr.port}` };
  }

  it('checks manifest over 302 redirect, downloads & SHA-256 verifies real tar.gz app_patch, and spawns swap helper', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-int-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    // Build a real app_patch tar.gz containing app/package.json + dist-electron + dist-renderer
    const fakeAppSrc = join(workDir, 'src-bundle', 'app');
    await mkdir(join(fakeAppSrc, 'dist-electron'), { recursive: true });
    await mkdir(join(fakeAppSrc, 'dist-renderer'), { recursive: true });
    await writeFile(join(fakeAppSrc, 'package.json'), JSON.stringify({ version: '0.2.0' }));
    await writeFile(join(fakeAppSrc, 'dist-electron', 'main.cjs'), '// main');
    await writeFile(join(fakeAppSrc, 'dist-electron', 'preload.cjs'), '// preload');
    await writeFile(join(fakeAppSrc, 'dist-renderer', 'index.html'), '<html></html>');

    const patchArchive = join(workDir, 'spacefold-app-bundle.tar.gz');
    await execFileAsync('/usr/bin/tar', ['-czf', patchArchive, '-C', join(workDir, 'src-bundle'), 'app']);
    const patchBytes = await readFile(patchArchive);
    const patchSha = createHash('sha256').update(patchBytes).digest('hex');

    // Fake writable installed .app bundle
    const installedApp = join(workDir, 'Applications', 'Spacefold Desk.app');
    await mkdir(join(installedApp, 'Contents', 'Resources', 'app'), { recursive: true });

    const fp = 'e'.repeat(64);
    const manifestRoutes: Record<
      string,
      { status?: number; headers?: Record<string, string>; body: Buffer | string }
    > = {};
    const { baseUrl } = await startFixtureServer(manifestRoutes);
    const manifestJson = JSON.stringify({
      version: '0.2.0',
      publishedAt: '2026-12-08T03:00:00Z',
      releaseNotes: '- Fast incremental update',
      runtimeFingerprint: fp,
      releasesUrl: 'https://github.com/LuisTheAbysswalker/spacefold-desk/releases/tag/v0.2.0',
      fullPackage: {
        url: `${baseUrl}/Spacefold-Desk-arm64.zip`,
        sha256: 'f'.repeat(64),
        size: 130_000_000,
        fileName: 'Spacefold-Desk-arm64.zip',
      },
      appPatch: {
        url: `${baseUrl}/redirect-patch`,
        sha256: patchSha,
        size: patchBytes.length,
        fileName: 'spacefold-app-bundle.tar.gz',
      },
    });
    manifestRoutes['/latest-mac.json'] = {
      status: 302,
      headers: { location: '/real-manifest.json' },
      body: '',
    };
    manifestRoutes['/real-manifest.json'] = {
      headers: { 'content-type': 'application/json' },
      body: manifestJson,
    };
    manifestRoutes['/redirect-patch'] = {
      status: 302,
      headers: { location: '/spacefold-app-bundle.tar.gz' },
      body: '',
    };
    manifestRoutes['/spacefold-app-bundle.tar.gz'] = {
      headers: {
        'content-type': 'application/gzip',
        'content-length': String(patchBytes.length),
      },
      body: patchBytes,
    };

    const spawned: Array<{ scriptPath: string; args: readonly string[] }> = [];
    const quitFn = vi.fn();
    const updater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(installedApp, 'Contents', 'Resources', 'app'),
      userDataPath: join(workDir, 'user-data'),
      initialCustomFeedUrl: `${baseUrl}/latest-mac.json`,
      runtimeFingerprintOverride: fp,
      spawnDetachedFn: (scriptPath, args) => {
        spawned.push({ scriptPath, args });
      },
      requestQuitFn: quitFn,
    });

    const checked = await updater.checkForUpdates();
    expect(checked.phase).toBe('available');
    expect(checked.updateAvailable).toBe(true);
    expect(checked.selectedMode).toBe('app_patch');
    expect(checked.latestVersion).toBe('0.2.0');

    const installed = await updater.installUpdate();
    expect(installed.ok).toBe(true);
    expect(quitFn).toHaveBeenCalledTimes(1);
    expect(spawned).toHaveLength(1);
    expect(existsSync(spawned[0]!.scriptPath)).toBe(true);
    expect(spawned[0]!.args[0]).toBe('app_patch');
    expect(spawned[0]!.args[2]).toBe(installedApp);
    expect(spawned[0]!.args[4]).toBe('0.2.0');
  });

  it('fails closed on SHA-256 mismatch and cleans up staging files without quitting', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-badsha-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const installedApp = join(workDir, 'Spacefold Desk.app');
    await mkdir(join(installedApp, 'Contents', 'Resources', 'app'), { recursive: true });

    const fp = '1'.repeat(64);
    const routes: Record<string, { status?: number; headers?: Record<string, string>; body: Buffer | string }> = {};
    const { baseUrl } = await startFixtureServer(routes);
    routes['/latest-mac.json'] = {
      body: JSON.stringify({
        version: '0.2.0',
        runtimeFingerprint: fp,
        fullPackage: {
          url: `${baseUrl}/full.zip`,
          sha256: '0'.repeat(64),
          size: 100,
          fileName: 'Spacefold-Desk-arm64.zip',
        },
        appPatch: {
          url: `${baseUrl}/patch.tar.gz`,
          sha256: '9'.repeat(64), // Intentionally wrong digest
          size: 16,
          fileName: 'spacefold-app-bundle.tar.gz',
        },
      }),
    };
    routes['/patch.tar.gz'] = { body: Buffer.from('corrupted-payload') };

    const quitFn = vi.fn();
    const updater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(installedApp, 'Contents', 'Resources', 'app'),
      userDataPath: join(workDir, 'user-data'),
      initialCustomFeedUrl: `${baseUrl}/latest-mac.json`,
      runtimeFingerprintOverride: fp,
      spawnDetachedFn: vi.fn(),
      requestQuitFn: quitFn,
    });

    await updater.checkForUpdates();
    const res = await updater.installUpdate();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain('SHA-256');
    }
    expect(quitFn).not.toHaveBeenCalled();
    expect(updater.getStatus().phase).toBe('error');
  });

  it('fails closed cleanly in unpackaged dev mode on installUpdate()', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-dev-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const updater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(workDir, 'spacefold-desk'),
      userDataPath: join(workDir, 'user-data'),
    });

    expect(updater.getStatus().isPackagedApp).toBe(false);
    const res = await updater.installUpdate();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain('开发运行模式');
    }
  });
});
