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
  hasLocalTailnetInterface,
  parseCodesignTeamIdentifier,
  resolvePackagedAppBundlePath,
  selectDesktopUpdateMode,
  validateArchiveEntryList,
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

  it('rejects HTTPS -> HTTP downgrade redirects and cancels 3xx response bodies', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-downgrade-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    let bodyCanceled = false;
    const fakeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('redirect body'));
      },
      cancel() {
        bodyCanceled = true;
      },
    });
    const fetchFn: typeof fetch = vi.fn(async () => {
      return new Response(fakeStream, {
        status: 302,
        headers: { location: 'http://127.0.0.1:19488/latest-mac.json' },
      });
    });

    const updater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(workDir, 'spacefold-desk'),
      userDataPath: join(workDir, 'user-data'),
      initialCustomFeedUrl: 'https://releases.example.com/latest-mac.json',
      fetchFn,
    });

    const status = await updater.checkForUpdates();
    expect(status.phase).toBe('error');
    expect(status.error).toContain('HTTPS');
    expect(bodyCanceled).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects public -> loopback and public -> Tailnet redirects even over HTTPS', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-ssrf-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    for (const target of [
      'https://127.0.0.1:8443/secret.json',
      'https://localhost:8443/secret.json',
      'https://[::1]:8443/secret.json',
      'https://[::ffff:127.0.0.1]:8443/secret.json',
      'https://100.64.0.10:8443/secret.json',
    ]) {
      const fetchFn: typeof fetch = vi.fn(async () => {
        return new Response(null, {
          status: 302,
          headers: { location: target },
        });
      });

      const updater = new DesktopUpdateService({
        currentVersion: '0.1.0',
        appRoot: join(workDir, 'spacefold-desk'),
        userDataPath: join(workDir, 'user-data'),
        initialCustomFeedUrl: 'https://releases.example.com/latest-mac.json',
        fetchFn,
      });

      const status = await updater.checkForUpdates();
      expect(status.phase).toBe('error');
      expect(status.error).toContain('禁止从公网主机跳转至本机回环或 Tailnet 地址');
      expect(fetchFn).toHaveBeenCalledTimes(1);
    }
  });

  it('requires an active local Tailnet 100.64.0.0/10 interface before allowing http://100.64.x.y feeds', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-tailnet-if-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    expect(hasLocalTailnetInterface(() => ({}))).toBe(false);
    expect(
      hasLocalTailnetInterface(() => ({
        utun4: [
          {
            address: '100.64.12.34',
            netmask: '255.192.0.0',
            family: 'IPv4',
            mac: '00:00:00:00:00:00',
            internal: false,
            cidr: '100.64.12.34/10',
          },
        ],
      })),
    ).toBe(true);

    const fetchFn: typeof fetch = vi.fn();
    const updaterWithoutTailnet = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(workDir, 'spacefold-desk'),
      userDataPath: join(workDir, 'user-data'),
      initialCustomFeedUrl: 'http://100.64.0.10:19488/latest-mac.json',
      networkInterfacesFn: () => ({}),
      fetchFn,
    });

    const blocked = await updaterWithoutTailnet.checkForUpdates();
    expect(blocked.phase).toBe('error');
    expect(blocked.error).toContain('Tailnet');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('aborts streaming manifest immediately when chunks exceed MAX_MANIFEST_BYTES without buffering unbounded', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-oversize-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    let emittedChunks = 0;
    let streamCanceled = false;
    const chunk = new Uint8Array(32 * 1024).fill(0x61); // 32 KiB per chunk
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        emittedChunks += 1;
        controller.enqueue(chunk);
        // Never closes naturally — must be canceled once > 128 KiB
      },
      cancel() {
        streamCanceled = true;
      },
    });

    const fetchFn: typeof fetch = vi.fn(async () => new Response(hugeStream, { status: 200 }));
    const updater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(workDir, 'spacefold-desk'),
      userDataPath: join(workDir, 'user-data'),
      initialCustomFeedUrl: 'https://releases.example.com/latest-mac.json',
      fetchFn,
    });

    const status = await updater.checkForUpdates();
    expect(status.phase).toBe('error');
    expect(status.error).toContain('更新清单体积超出安全上限');
    expect(streamCanceled).toBe(true);
    // 5 chunks = 160 KiB > 128 KiB limit, must abort promptly (well under 10 chunks)
    expect(emittedChunks).toBeLessThanOrEqual(7);
  });

  it('rejects malicious traversal/absolute/control-char entries BEFORE invoking archive extraction', async () => {
    expect(() => validateArchiveEntryList('app/package.json\n../escape.txt\n')).toThrow('路径穿越');
    expect(() => validateArchiveEntryList('/etc/passwd\n')).toThrow('绝对路径');
    expect(() => validateArchiveEntryList('app/ok.txt\napp/bad\x07file.txt\n')).toThrow('控制字符');
    expect(() => validateArchiveEntryList('')).toThrow('更新包为空');
    expect(() => validateArchiveEntryList('app/package.json\napp/dist-electron/main.cjs\n')).not.toThrow();

    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-precheck-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const installedApp = join(workDir, 'Spacefold Desk.app');
    await mkdir(join(installedApp, 'Contents', 'Resources', 'app'), { recursive: true });

    const payloadBytes = Buffer.from('fake-tar-gz-bytes');
    const payloadSha = createHash('sha256').update(payloadBytes).digest('hex');
    const fp = '2'.repeat(64);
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
          url: `${baseUrl}/evil-patch.tar.gz`,
          sha256: payloadSha,
          size: payloadBytes.length,
          fileName: 'spacefold-app-bundle.tar.gz',
        },
      }),
    };
    routes['/evil-patch.tar.gz'] = { body: payloadBytes };

    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const updater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(installedApp, 'Contents', 'Resources', 'app'),
      userDataPath: join(workDir, 'user-data'),
      initialCustomFeedUrl: `${baseUrl}/latest-mac.json`,
      runtimeFingerprintOverride: fp,
      execFileFn: async (file, args) => {
        execCalls.push({ file, args });
        if (file === '/usr/bin/tar' && args[0] === '-tzf') {
          return { stdout: 'app/package.json\napp/../../pwned.txt\n', stderr: '' };
        }
        throw new Error(`Unexpected extraction call: ${file} ${args.join(' ')}`);
      },
      spawnDetachedFn: vi.fn(),
      requestQuitFn: vi.fn(),
    });

    await updater.checkForUpdates();
    const res = await updater.installUpdate();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain('路径穿越');
    }
    // Only pre-extraction listing (`tar -tzf`) ran; `tar -xzf` was NEVER invoked!
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]?.args[0]).toBe('-tzf');
  });

  it('rejects non-HTTPS app_patch URLs when configured feed is HTTPS and enforces TeamIdentifier match for full_bundle', async () => {
    expect(parseCodesignTeamIdentifier('Signature=adhoc\nTeamIdentifier=not set\n')).toBeNull();
    expect(parseCodesignTeamIdentifier('Authority=Developer ID\nTeamIdentifier=ABCDE12345\n')).toBe(
      'ABCDE12345',
    );

    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-https-patch-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const fp = '3'.repeat(64);
    const manifestBody = JSON.stringify({
      version: '0.2.0',
      runtimeFingerprint: fp,
      fullPackage: {
        url: 'https://releases.example.com/Spacefold-Desk-arm64.zip',
        sha256: 'a'.repeat(64),
        size: 1000,
        fileName: 'Spacefold-Desk-arm64.zip',
      },
      appPatch: {
        url: 'http://127.0.0.1:9999/patch.tar.gz',
        sha256: 'b'.repeat(64),
        size: 100,
        fileName: 'spacefold-app-bundle.tar.gz',
      },
    });
    const updater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(workDir, 'spacefold-desk'),
      userDataPath: join(workDir, 'user-data'),
      initialCustomFeedUrl: 'https://releases.example.com/latest-mac.json',
      fetchFn: vi.fn(async () => new Response(manifestBody, { status: 200 })),
    });

    const status = await updater.checkForUpdates();
    expect(status.phase).toBe('error');
    expect(status.error).toContain('HTTPS');

    // Full bundle codesign TeamIdentifier mismatch rejection
    const installedApp = join(workDir, 'Spacefold Desk.app');
    await mkdir(join(installedApp, 'Contents', 'Resources', 'app'), { recursive: true });

    const zipBytes = Buffer.from('fake-zip-payload');
    const zipSha = createHash('sha256').update(zipBytes).digest('hex');
    const fullManifest = JSON.stringify({
      version: '0.3.0',
      runtimeFingerprint: '9'.repeat(64),
      fullPackage: {
        url: 'https://releases.example.com/Spacefold-Desk-arm64.zip',
        sha256: zipSha,
        size: zipBytes.length,
        fileName: 'Spacefold-Desk-arm64.zip',
      },
    });

    const fullUpdater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(installedApp, 'Contents', 'Resources', 'app'),
      userDataPath: join(workDir, 'user-data'),
      initialCustomFeedUrl: 'https://releases.example.com/latest-mac.json',
      runtimeFingerprintOverride: '0'.repeat(64),
      fetchFn: vi.fn(async (input) => {
        const url = String(input);
        if (url.endsWith('.json')) {
          return new Response(fullManifest, { status: 200 });
        }
        return new Response(zipBytes, { status: 200 });
      }),
      execFileFn: async (file, args) => {
        if (file === '/usr/bin/unzip' && args[0] === '-Z1') {
          return { stdout: 'Spacefold Desk.app/Contents/Info.plist\n', stderr: '' };
        }
        if (file === '/usr/bin/ditto' && args[0] === '-xk') {
          const extractTarget = args[2]!;
          const bundleDir = join(extractTarget, 'Spacefold Desk.app');
          await mkdir(join(bundleDir, 'Contents', 'Resources', 'app', 'dist-electron'), {
            recursive: true,
          });
          await writeFile(join(bundleDir, 'Contents', 'Info.plist'), '<plist/>', 'utf8');
          await writeFile(
            join(bundleDir, 'Contents', 'Resources', 'app', 'dist-electron', 'main.cjs'),
            '// main',
            'utf8',
          );
          return { stdout: '', stderr: '' };
        }
        if (file === '/usr/bin/codesign' && args[0] === '--verify') {
          expect(args).toContain('--deep');
          expect(args).toContain('--strict');
          return { stdout: '', stderr: '' };
        }
        if (file === '/usr/bin/codesign' && args[0] === '-dvv') {
          if (args[1] === installedApp) {
            return { stdout: '', stderr: 'Authority=Developer ID\nTeamIdentifier=TEAM111111\n' };
          }
          return { stdout: '', stderr: 'Authority=Developer ID\nTeamIdentifier=EVIL999999\n' };
        }
        throw new Error(`Unexpected exec: ${file} ${args.join(' ')}`);
      },
      spawnDetachedFn: vi.fn(),
      requestQuitFn: vi.fn(),
    });

    const fullChecked = await fullUpdater.checkForUpdates();
    expect(fullChecked.phase).toBe('available');
    expect(fullChecked.selectedMode).toBe('full_bundle');

    const fullRes = await fullUpdater.installUpdate();
    expect(fullRes.ok).toBe(false);
    if (!fullRes.ok) {
      expect(fullRes.message).toContain('团队标识不匹配');
    }

    // Ad-hoc signed local build succeeds when running app itself is ad-hoc signed
    const adhocSpawn = vi.fn();
    const adhocQuit = vi.fn();
    const adhocUpdater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(installedApp, 'Contents', 'Resources', 'app'),
      userDataPath: join(workDir, 'user-data-adhoc'),
      initialCustomFeedUrl: 'https://releases.example.com/latest-mac.json',
      runtimeFingerprintOverride: '0'.repeat(64),
      fetchFn: vi.fn(async (input) => {
        const url = String(input);
        if (url.endsWith('.json')) {
          return new Response(fullManifest, { status: 200 });
        }
        return new Response(zipBytes, { status: 200 });
      }),
      execFileFn: async (file, args) => {
        if (file === '/usr/bin/unzip' && args[0] === '-Z1') {
          return { stdout: 'Spacefold Desk.app/Contents/Info.plist\n', stderr: '' };
        }
        if (file === '/usr/bin/ditto' && args[0] === '-xk') {
          const extractTarget = args[2]!;
          const bundleDir = join(extractTarget, 'Spacefold Desk.app');
          await mkdir(join(bundleDir, 'Contents', 'Resources', 'app', 'dist-electron'), {
            recursive: true,
          });
          await writeFile(join(bundleDir, 'Contents', 'Info.plist'), '<plist/>', 'utf8');
          await writeFile(
            join(bundleDir, 'Contents', 'Resources', 'app', 'dist-electron', 'main.cjs'),
            '// main',
            'utf8',
          );
          return { stdout: '', stderr: '' };
        }
        if (file === '/usr/bin/codesign' && args[0] === '--verify') {
          return { stdout: '', stderr: '' };
        }
        if (file === '/usr/bin/codesign' && args[0] === '-dvv') {
          return { stdout: '', stderr: 'Signature=adhoc\nTeamIdentifier=not set\n' };
        }
        throw new Error(`Unexpected exec: ${file} ${args.join(' ')}`);
      },
      spawnDetachedFn: adhocSpawn,
      requestQuitFn: adhocQuit,
    });

    await adhocUpdater.checkForUpdates();
    const adhocRes = await adhocUpdater.installUpdate();
    expect(adhocRes.ok).toBe(true);
    expect(adhocSpawn).toHaveBeenCalledTimes(1);
    expect(adhocQuit).toHaveBeenCalledTimes(1);
  });

  it('guards concurrent installUpdate synchronously, embeds exit-3 parent check, passes execFile signal/timeout, cleans up helper on spawn failure, and prunes stale staging dirs', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'sf-updater-p1-'));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const installedApp = join(workDir, 'Applications', 'Spacefold Desk.app');
    await mkdir(join(installedApp, 'Contents', 'Resources', 'app'), { recursive: true });
    const userDataPath = join(workDir, 'user-data');
    const updaterRoot = join(userDataPath, 'desktop-updates');
    const staleStage = join(updaterRoot, 'stage-stale-old');
    const staleScript = join(updaterRoot, 'apply-update-stale.sh');
    await mkdir(staleStage, { recursive: true });
    await writeFile(staleScript, '#!/bin/sh\n', 'utf8');
    // Set mtime > 24h in the past
    const { utimes } = await import('node:fs/promises');
    const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
    await utimes(staleStage, oldDate, oldDate);
    await utimes(staleScript, oldDate, oldDate);

    // Build a real app_patch tar.gz
    const fakeAppSrc = join(workDir, 'src-bundle', 'app');
    await mkdir(join(fakeAppSrc, 'dist-electron'), { recursive: true });
    await mkdir(join(fakeAppSrc, 'dist-renderer'), { recursive: true });
    await writeFile(join(fakeAppSrc, 'package.json'), JSON.stringify({ version: '0.2.0' }));
    await writeFile(join(fakeAppSrc, 'dist-electron', 'main.cjs'), '// main');
    await writeFile(join(fakeAppSrc, 'dist-electron', 'preload.cjs'), '// preload');
    await writeFile(join(fakeAppSrc, 'dist-renderer', 'index.html'), '<html></html>');
    const patchArchive = join(workDir, 'patch.tar.gz');
    await execFileAsync('/usr/bin/tar', ['-czf', patchArchive, '-C', join(workDir, 'src-bundle'), 'app']);
    const patchBytes = await readFile(patchArchive);
    const patchSha = createHash('sha256').update(patchBytes).digest('hex');

    const fp = 'a'.repeat(64);
    const manifestJson = JSON.stringify({
      version: '0.2.0',
      runtimeFingerprint: fp,
      fullPackage: {
        url: 'https://releases.example.com/full.zip',
        sha256: '0'.repeat(64),
        size: 100,
        fileName: 'Spacefold-Desk-arm64.zip',
      },
      appPatch: {
        url: 'https://releases.example.com/patch.tar.gz',
        sha256: patchSha,
        size: patchBytes.length,
        fileName: 'spacefold-app-bundle.tar.gz',
      },
    });

    let releaseManifestFetch!: () => void;
    const manifestFetchBlocked = new Promise<void>((resolve) => {
      releaseManifestFetch = resolve;
    });
    const seenExecOpts: Array<{ signal?: AbortSignal; timeoutMs?: number }> = [];
    let capturedScriptPath = '';
    let capturedScriptContent = '';

    const updater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(installedApp, 'Contents', 'Resources', 'app'),
      userDataPath,
      initialCustomFeedUrl: 'https://releases.example.com/latest-mac.json',
      runtimeFingerprintOverride: fp,
      fetchFn: vi.fn(async (input) => {
        const url = String(input);
        if (url.endsWith('.json')) {
          await manifestFetchBlocked;
          return new Response(manifestJson, { status: 200 });
        }
        return new Response(patchBytes, { status: 200 });
      }),
      execFileFn: async (file, args, options) => {
        seenExecOpts.push({ signal: options?.signal, timeoutMs: options?.timeoutMs });
        const res = await execFileAsync(file, [...args], {
          encoding: 'utf8',
          signal: options?.signal,
          timeout: options?.timeoutMs,
        });
        return { stdout: res.stdout, stderr: res.stderr };
      },
      spawnDetachedFn: (scriptPath) => {
        capturedScriptPath = scriptPath;
        // Read script content synchronously before throwing simulated spawn failure
        throw new Error('EACCES spawn failed');
      },
      requestQuitFn: vi.fn(),
    });

    // Launch two concurrent installUpdate() calls BEFORE manifest fetch resolves
    const firstInstall = updater.installUpdate();
    const secondInstall = await updater.installUpdate();
    expect(secondInstall.ok).toBe(false);
    if (!secondInstall.ok) {
      expect(secondInstall.message).toContain('更新正在进行中');
    }

    releaseManifestFetch();
    const firstResult = await firstInstall;
    expect(firstResult.ok).toBe(false);
    // Stale >24h stage dir & script were pruned
    expect(existsSync(staleStage)).toBe(false);
    expect(existsSync(staleScript)).toBe(false);
    // Helper script created for the failed spawn was cleaned up on error
    expect(capturedScriptPath).not.toBe('');
    expect(existsSync(capturedScriptPath)).toBe(false);
    // execFileFn received bounded timeout + AbortSignal
    expect(seenExecOpts.length).toBeGreaterThanOrEqual(2);
    expect(seenExecOpts.every((o) => o.signal instanceof AbortSignal && o.timeoutMs === 120_000)).toBe(true);

    // Now verify generated helper script embeds `exit 3` guard if PARENT_PID is still alive
    const okUpdater = new DesktopUpdateService({
      currentVersion: '0.1.0',
      appRoot: join(installedApp, 'Contents', 'Resources', 'app'),
      userDataPath,
      initialCustomFeedUrl: 'https://releases.example.com/latest-mac.json',
      runtimeFingerprintOverride: fp,
      fetchFn: vi.fn(async (input) => {
        const url = String(input);
        return url.endsWith('.json')
          ? new Response(manifestJson, { status: 200 })
          : new Response(patchBytes, { status: 200 });
      }),
      spawnDetachedFn: (scriptPath) => {
        capturedScriptPath = scriptPath;
      },
      requestQuitFn: vi.fn(),
    });
    const okRes = await okUpdater.installUpdate();
    expect(okRes.ok).toBe(true);
    capturedScriptContent = await readFile(capturedScriptPath, 'utf8');
    expect(capturedScriptContent).toContain('if kill -0 "$PARENT_PID" 2>/dev/null; then');
    expect(capturedScriptContent).toContain('exit 3');
  });
});
