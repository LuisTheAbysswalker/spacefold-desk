import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildInstallHostShellScript,
  buildRustDeskServerPlist,
  buildRustDeskServicePlist,
  buildUninstallHostShellScript,
  EMBEDDED_HOST_APP,
  EMBEDDED_SERVER_LABEL,
  EMBEDDED_SERVER_PLIST_PATH,
  EMBEDDED_SERVICE_LABEL,
  EMBEDDED_SERVICE_PLIST_PATH,
  LEGACY_SERVER_LABEL,
  LEGACY_SERVICE_LABEL,
  MAC_PRIVACY_PANE_URLS,
  normalizeRustDeskWhitelistEntry,
  parsePlistShortVersion,
  parseRustDesk2TomlAccessConfig,
  probeTcpPort,
  RustDeskService,
  TAILNET_IPV4_CIDR,
  updateRustDesk2TomlOptions,
} from './rustdesk';
import {
  encodeRustDeskIpcFrame,
  tryDecodeRustDeskIpcFrame,
  type RustDeskIpcOptionsAdapter,
} from './rustdesk-ipc';

const EMBEDDED_EXE = `${EMBEDDED_HOST_APP}/Contents/MacOS/RustDesk`;
const SYSTEM_EXE = '/Applications/RustDesk.app/Contents/MacOS/RustDesk';
const BUNDLED_RUNTIME_DIR = '/opt/spacefold/resources/runtime';
const BUNDLED_APP = `${BUNDLED_RUNTIME_DIR}/SpacefoldHost.app`;
const BUNDLED_EXE = `${BUNDLED_APP}/Contents/MacOS/RustDesk`;
const BUNDLED_SERVICE = `${BUNDLED_APP}/Contents/MacOS/service`;

describe('rustdesk plist & script builders', () => {
  it('builds valid LaunchDaemon and LaunchAgent plists with XML escaping', () => {
    const customApp = `/Library/Application Support/Spacefold & "Test" <1>/SpacefoldHost.app`;
    const servicePlist = buildRustDeskServicePlist(customApp);
    expect(servicePlist).toContain(`<string>${EMBEDDED_SERVICE_LABEL}</string>`);
    expect(servicePlist).toContain(
      `<string>/Library/Application Support/Spacefold &amp; &quot;Test&quot; &lt;1&gt;/SpacefoldHost.app/Contents/MacOS/service</string>`,
    );
    expect(servicePlist).toContain('<key>RunAtLoad</key>');
    expect(servicePlist).toContain('<key>KeepAlive</key>');

    const serverPlist = buildRustDeskServerPlist(EMBEDDED_HOST_APP);
    expect(serverPlist).toContain(`<string>${EMBEDDED_SERVER_LABEL}</string>`);
    expect(serverPlist).toContain(`<string>${EMBEDDED_EXE}</string>`);
    expect(serverPlist).toContain('<string>--server</string>');
    expect(serverPlist).toContain('<key>LimitLoadToSessionType</key>');
    expect(serverPlist).toContain('<string>Aqua</string>');
    expect(serverPlist).toContain('<string>LoginWindow</string>');
    expect(serverPlist).toContain('<key>RunAtLoad</key>');
    expect(serverPlist).toContain('<key>KeepAlive</key>');
  });

  it('builds safely shell-quoted install script with ditto, legacy cleanup, and launchctl bootstrap', () => {
    const script = buildInstallHostShellScript({
      bundledHostAppPath: `/Users/o'reilly/Spacefold Desk/SpacefoldHost.app`,
      embeddedHostAppPath: EMBEDDED_HOST_APP,
      stagedServicePlistPath: '/tmp/stage-service.plist',
      stagedServerPlistPath: '/tmp/stage-server.plist',
      servicePlistPath: EMBEDDED_SERVICE_PLIST_PATH,
      serverPlistPath: EMBEDDED_SERVER_PLIST_PATH,
      uid: 501,
    });

    expect(script).toContain(`ditto '/Users/o'\\''reilly/Spacefold Desk/SpacefoldHost.app' '${EMBEDDED_HOST_APP}'`);
    expect(script).toContain(`launchctl bootout system/${LEGACY_SERVICE_LABEL}`);
    expect(script).toContain(`launchctl bootout gui/501/${LEGACY_SERVER_LABEL}`);
    expect(script).toContain(`launchctl bootstrap system '${EMBEDDED_SERVICE_PLIST_PATH}'`);
    expect(script).toContain(`launchctl bootstrap gui/501 '${EMBEDDED_SERVER_PLIST_PATH}'`);
    expect(script).toContain(`chown root:wheel '${EMBEDDED_SERVICE_PLIST_PATH}'`);
    expect(script).toContain(`chown root:wheel '${EMBEDDED_SERVER_PLIST_PATH}'`);
  });

  it('rejects invalid UIDs when building install script', () => {
    expect(() =>
      buildInstallHostShellScript({
        bundledHostAppPath: BUNDLED_APP,
        embeddedHostAppPath: EMBEDDED_HOST_APP,
        stagedServicePlistPath: '/tmp/a.plist',
        stagedServerPlistPath: '/tmp/b.plist',
        servicePlistPath: EMBEDDED_SERVICE_PLIST_PATH,
        serverPlistPath: EMBEDDED_SERVER_PLIST_PATH,
        uid: -1,
      }),
    ).toThrow(/Invalid macOS UID/);
  });

  it('builds uninstall script that boots out Spacefold services and removes only Spacefold artifacts', () => {
    const script = buildUninstallHostShellScript({
      embeddedHostAppPath: EMBEDDED_HOST_APP,
      servicePlistPath: EMBEDDED_SERVICE_PLIST_PATH,
      serverPlistPath: EMBEDDED_SERVER_PLIST_PATH,
      uid: 501,
    });

    expect(script).toContain(`launchctl bootout system/${EMBEDDED_SERVICE_LABEL}`);
    expect(script).toContain(`launchctl bootout gui/501/${EMBEDDED_SERVER_LABEL}`);
    expect(script).toContain(`rm -f '${EMBEDDED_SERVICE_PLIST_PATH}' '${EMBEDDED_SERVER_PLIST_PATH}'`);
    expect(script).toContain(`rm -rf '${EMBEDDED_HOST_APP}'`);
    expect(script).not.toContain('/Applications/RustDesk.app');
  });
});

describe('probeTcpPort (real loopback TCP boundary)', () => {
  it('returns true while a loopback TCP port is listening and false once closed', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Expected TCP AddressInfo');
    }
    const { port }: AddressInfo = addr;

    const listening = await probeTcpPort('127.0.0.1', port, 500);
    expect(listening).toBe(true);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    const closed = await probeTcpPort('127.0.0.1', port, 500);
    expect(closed).toBe(false);
  });
});

describe('RustDeskService dual-engine status & permissions', () => {
  it('prefers embedded-host engine when SpacefoldHost.app and both plists are installed', async () => {
    const existing = new Set([
      BUNDLED_EXE,
      EMBEDDED_EXE,
      EMBEDDED_SERVICE_PLIST_PATH,
      EMBEDDED_SERVER_PLIST_PATH,
      SYSTEM_EXE,
    ]);
    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      platform: 'darwin',
      fileExists: async (p) => existing.has(p),
      readBundleVersion: async (p) => (p === BUNDLED_APP ? '1.5.5' : '1.5.3'),
      checkServiceRunning: async () => true,
      probePort21118: async () => true,
      checkMacPermissions: async () => ({
        screenRecordingGranted: true,
        accessibilityGranted: false,
      }),
      getLocalTailscaleIp: async () => '100.64.0.10',
    });

    const status = await service.getStatus();
    expect(status).toEqual({
      engine: 'embedded-host',
      installed: true,
      embeddedBundled: true,
      embeddedDaemonInstalled: true,
      systemAppDetected: true,
      appPath: EMBEDDED_HOST_APP,
      serviceRunning: true,
      port21118Listening: true,
      screenRecordingGranted: true,
      accessibilityGranted: false,
      directIpHint: '100.64.0.10',
      installedHostVersion: '1.5.3',
      bundledHostVersion: '1.5.5',
    });
  });

  it('flags bundledHostBuildMismatch when bundled and installed share a version string but differ in binary digest', async () => {
    const existing = new Set([
      BUNDLED_EXE,
      EMBEDDED_EXE,
      EMBEDDED_SERVICE_PLIST_PATH,
      EMBEDDED_SERVER_PLIST_PATH,
    ]);
    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      platform: 'darwin',
      fileExists: async (p) => existing.has(p),
      readBundleVersion: async () => '1.5.5',
      readBundleDigest: async (p) => (p === BUNDLED_APP ? 'sha-nightly' : 'sha-stable'),
      checkServiceRunning: async () => true,
      probePort21118: async () => true,
      checkMacPermissions: async () => ({
        screenRecordingGranted: true,
        accessibilityGranted: true,
      }),
      getLocalTailscaleIp: async () => '100.64.0.10',
    });

    const status = await service.getStatus();
    expect(status.installedHostVersion).toBe('1.5.5');
    expect(status.bundledHostVersion).toBe('1.5.5');
    expect(status.bundledHostBuildMismatch).toBe(true);
  });

  it('falls back to system engine when embedded daemon is not installed', async () => {
    const existing = new Set([BUNDLED_EXE, SYSTEM_EXE]);
    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      platform: 'darwin',
      fileExists: async (p) => existing.has(p),
      readBundleVersion: async () => null,
      checkServiceRunning: async () => true,
      probePort21118: async () => false,
      checkMacPermissions: async () => ({
        screenRecordingGranted: false,
        accessibilityGranted: true,
      }),
      getLocalTailscaleIp: async () => '100.64.0.11',
    });

    const status = await service.getStatus();
    expect(status).toEqual({
      engine: 'system',
      installed: true,
      embeddedBundled: true,
      embeddedDaemonInstalled: false,
      systemAppDetected: true,
      appPath: '/Applications/RustDesk.app',
      serviceRunning: true,
      port21118Listening: false,
      screenRecordingGranted: false,
      accessibilityGranted: true,
      directIpHint: '100.64.0.11',
      installedHostVersion: null,
      bundledHostVersion: null,
    });
  });

  it('reports none engine and null permissions on non-macOS platforms', async () => {
    const checkMacPermissions = vi.fn().mockResolvedValue({
      screenRecordingGranted: true,
      accessibilityGranted: true,
    });
    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      platform: 'linux',
      fileExists: async () => false,
      readBundleVersion: async () => null,
      checkServiceRunning: async () => false,
      probePort21118: async () => false,
      checkMacPermissions,
      getLocalTailscaleIp: async () => null,
    });

    const status = await service.getStatus();
    expect(status).toEqual({
      engine: 'none',
      installed: false,
      embeddedBundled: false,
      embeddedDaemonInstalled: false,
      systemAppDetected: false,
      appPath: null,
      serviceRunning: false,
      port21118Listening: false,
      screenRecordingGranted: null,
      accessibilityGranted: null,
      directIpHint: '',
      installedHostVersion: null,
      bundledHostVersion: null,
    });
    expect(checkMacPermissions).not.toHaveBeenCalled();
  });
});

describe('RustDeskService install / uninstall / restart lifecycle', () => {
  it('fails closed on install if bundled SpacefoldHost.app is missing', async () => {
    const runCommand = vi.fn();
    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      platform: 'darwin',
      fileExists: async () => false,
      runCommand,
    });

    const res = await service.installEmbeddedHost();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain('prepare-rustdesk-runtime.sh');
    }
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('installs embedded host via osascript and polls port 21118 until ready', async () => {
    const existing = new Set([BUNDLED_EXE, BUNDLED_SERVICE]);
    const runCommand = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    const probePort21118 = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      platform: 'darwin',
      getUid: () => 501,
      fileExists: async (p) => existing.has(p),
      runCommand,
      probePort21118,
      sleep: async () => undefined,
    });

    const res = await service.installEmbeddedHost();
    expect(res).toEqual({ ok: true });
    expect(runCommand).toHaveBeenCalledTimes(1);
    const [cmd, args] = runCommand.mock.calls[0] ?? [];
    expect(cmd).toBe('/usr/bin/osascript');
    expect(args?.[0]).toBe('-e');
    expect(args?.[1]).toContain('with administrator privileges');
    expect(args?.[1]).toContain('ditto');
    expect(args?.[1]).toContain(EMBEDDED_SERVICE_LABEL);
    expect(args?.[1]).toContain(EMBEDDED_SERVER_LABEL);
    expect(probePort21118).toHaveBeenCalledTimes(2);
  });

  it('returns clear cancellation message when admin prompt is dismissed and cleans up private plist staging dir', async () => {
    const existing = new Set([BUNDLED_EXE, BUNDLED_SERVICE]);
    let observedStagingDir: string | null = null;
    let observedDirMode: number | null = null;
    const runCommand = vi.fn(async (_cmd: string, args: string[]) => {
      const script = args[1] ?? '';
      const match = /cp '([^']+spacefold-plist-[^']+\.plist)'/.exec(script);
      expect(match).not.toBeNull();
      const plistPath = match![1]!;
      observedStagingDir = dirname(plistPath);
      observedDirMode = statSync(observedStagingDir).mode & 0o777;
      expect(existsSync(plistPath)).toBe(true);
      throw { stderr: 'User canceled. (-128)' };
    });

    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      platform: 'darwin',
      getUid: () => 501,
      fileExists: async (p) => existing.has(p),
      runCommand,
    });

    const res = await service.installEmbeddedHost();
    expect(res).toEqual({ ok: false, message: '已取消管理员授权安装' });
    expect(observedStagingDir).not.toBeNull();
    expect(observedDirMode).toBe(0o700);
    expect(existsSync(observedStagingDir!)).toBe(false);
  });

  it('uninstalls embedded host via osascript', async () => {
    const runCommand = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    const service = new RustDeskService({
      platform: 'darwin',
      getUid: () => 501,
      runCommand,
    });

    const res = await service.uninstallEmbeddedHost();
    expect(res).toEqual({ ok: true });
    expect(runCommand).toHaveBeenCalledWith(
      '/usr/bin/osascript',
      ['-e', expect.stringContaining(`launchctl bootout system/${EMBEDDED_SERVICE_LABEL}`)],
      60_000,
    );
  });

  it('restarts embedded host via launchctl kickstart without elevation when port recovers', async () => {
    const existing = new Set([
      EMBEDDED_EXE,
      EMBEDDED_SERVICE_PLIST_PATH,
      EMBEDDED_SERVER_PLIST_PATH,
    ]);
    const runCommand = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    const probePort21118 = vi.fn().mockResolvedValue(true);

    const service = new RustDeskService({
      platform: 'darwin',
      getUid: () => 501,
      fileExists: async (p) => existing.has(p),
      runCommand,
      probePort21118,
      sleep: async () => undefined,
    });

    const res = await service.restartHost();
    expect(res).toEqual({ ok: true });
    expect(runCommand).toHaveBeenCalledWith(
      '/bin/launchctl',
      ['kickstart', '-k', `gui/501/${EMBEDDED_SERVER_LABEL}`],
      10_000,
    );
  });
});

describe('RustDeskService outbound launch & macOS privacy settings', () => {
  it('prefers embedded SpacefoldHost.app --connect even after official RustDesk.app is uninstalled', async () => {
    const spawnDetached = vi.fn().mockResolvedValue(undefined);
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      fileExists: async (p) => p === EMBEDDED_EXE,
      spawnDetached,
      openExternal,
    });

    const res = await service.launchRemoteDesktop('100.64.0.25');
    expect(res).toEqual({ ok: true, target: 'spacefold-host://100.64.0.25' });
    expect(spawnDetached).toHaveBeenCalledWith(EMBEDDED_EXE, ['--connect', '100.64.0.25']);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('falls back to bundled SpacefoldHost.app --connect before system URL scheme', async () => {
    const spawnDetached = vi.fn().mockResolvedValue(undefined);
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      fileExists: async (p) => p === BUNDLED_EXE || p === SYSTEM_EXE,
      spawnDetached,
      openExternal,
    });

    const res = await service.launchRemoteDesktop('fd7a:115c:a1e0::1');
    expect(res).toEqual({ ok: true, target: 'spacefold-host://[fd7a:115c:a1e0::1]' });
    expect(spawnDetached).toHaveBeenCalledWith(BUNDLED_EXE, ['--connect', 'fd7a:115c:a1e0::1']);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('falls back to rustdesk://<ip> URL scheme when only system RustDesk.app exists', async () => {
    const spawnDetached = vi.fn();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const service = new RustDeskService({
      resourcesRuntimeDir: BUNDLED_RUNTIME_DIR,
      fileExists: async (p) => p === SYSTEM_EXE,
      spawnDetached,
      openExternal,
    });

    const v4 = await service.launchRemoteDesktop('100.64.0.42');
    expect(v4).toEqual({ ok: true, target: 'rustdesk://100.64.0.42' });
    expect(openExternal).toHaveBeenCalledWith('rustdesk://100.64.0.42');

    const v6 = await service.launchRemoteDesktop('fd7a:115c:a1e0::2');
    expect(v6).toEqual({ ok: true, target: 'rustdesk://[fd7a:115c:a1e0::2]' });
    expect(openExternal).toHaveBeenCalledWith('rustdesk://[fd7a:115c:a1e0::2]');
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('rejects malformed IPs and command injection attempts before touching any binary', async () => {
    const spawnDetached = vi.fn();
    const openExternal = vi.fn();
    const service = new RustDeskService({
      fileExists: async () => true,
      spawnDetached,
      openExternal,
    });

    for (const badIp of ['', 'example.com', '100.64.0.1/evil', '--help', '100.64.0.1;open']) {
      const res = await service.launchRemoteDesktop(badIp);
      expect(res.ok).toBe(false);
    }
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('fails closed when neither embedded core nor system RustDesk.app exists', async () => {
    const spawnDetached = vi.fn();
    const openExternal = vi.fn();
    const service = new RustDeskService({
      fileExists: async () => false,
      spawnDetached,
      openExternal,
    });

    const res = await service.launchRemoteDesktop('100.64.0.1');
    expect(res.ok).toBe(false);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('opens exact macOS Privacy Settings URLs and fails closed on non-macOS', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const macService = new RustDeskService({
      platform: 'darwin',
      openExternal,
    });

    expect(await macService.openMacPrivacySettings('screen-recording')).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledWith(MAC_PRIVACY_PANE_URLS['screen-recording']);

    expect(await macService.openMacPrivacySettings('accessibility')).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledWith(MAC_PRIVACY_PANE_URLS.accessibility);

    const linuxService = new RustDeskService({
      platform: 'linux',
      openExternal,
    });
    const linuxRes = await linuxService.openMacPrivacySettings('screen-recording');
    expect(linuxRes.ok).toBe(false);
  });

  it('reveals embedded SpacefoldHost.app in Finder and fails closed when not installed or non-macOS', async () => {
    const showItemInFolder = vi.fn();
    const installedService = new RustDeskService({
      platform: 'darwin',
      embeddedHostAppPath: '/Library/Application Support/Spacefold/SpacefoldHost.app',
      fileExists: async (p) =>
        p === '/Library/Application Support/Spacefold/SpacefoldHost.app/Contents/MacOS/RustDesk',
      showItemInFolder,
    });

    expect(await installedService.revealHostAppInFinder()).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith(
      '/Library/Application Support/Spacefold/SpacefoldHost.app',
    );

    const missingService = new RustDeskService({
      platform: 'darwin',
      fileExists: async () => false,
      showItemInFolder,
    });
    expect((await missingService.revealHostAppInFinder()).ok).toBe(false);

    const linuxService = new RustDeskService({
      platform: 'linux',
      fileExists: async () => true,
      showItemInFolder,
    });
    expect((await linuxService.revealHostAppInFinder()).ok).toBe(false);
  });

  it('locks SpacefoldHost.app and parent directory ownership/permissions after ditto in install script', () => {
    const script = buildInstallHostShellScript({
      bundledHostAppPath: '/tmp/bundled/SpacefoldHost.app',
      embeddedHostAppPath: '/Library/Application Support/Spacefold/SpacefoldHost.app',
      stagedServicePlistPath: '/tmp/service.plist',
      stagedServerPlistPath: '/tmp/server.plist',
      servicePlistPath: '/Library/LaunchDaemons/com.spacefold.rustdesk_service.plist',
      serverPlistPath: '/Library/LaunchAgents/com.spacefold.rustdesk_server.plist',
      uid: 501,
    });

    const dittoIdx = script.indexOf("ditto '/tmp/bundled/SpacefoldHost.app' '/Library/Application Support/Spacefold/SpacefoldHost.app'");
    const chownParentIdx = script.indexOf("chown root:wheel '/Library/Application Support/Spacefold'");
    const chmodParentIdx = script.indexOf("chmod 755 '/Library/Application Support/Spacefold'");
    const chownAppIdx = script.indexOf("chown -R root:wheel '/Library/Application Support/Spacefold/SpacefoldHost.app'");
    const chmodAppIdx = script.indexOf("chmod -R go-w '/Library/Application Support/Spacefold/SpacefoldHost.app'");

    expect(dittoIdx).toBeGreaterThan(-1);
    expect(chownParentIdx).toBeGreaterThan(dittoIdx);
    expect(chmodParentIdx).toBeGreaterThan(chownParentIdx);
    expect(chownAppIdx).toBeGreaterThan(dittoIdx);
    expect(chmodAppIdx).toBeGreaterThan(chownAppIdx);
  });
});

describe('rustdesk access config (RustDesk2.toml IP whitelist & direct-server)', () => {
  it('strictly validates IPv4, IPv6, and CIDR whitelist entries while rejecting invalid syntax', () => {
    expect(normalizeRustDeskWhitelistEntry(' 100.64.0.10 ')).toBe('100.64.0.10');
    expect(normalizeRustDeskWhitelistEntry('100.64.0.0/10')).toBe('100.64.0.0/10');
    expect(normalizeRustDeskWhitelistEntry('fd7a:115c:a1e0::1')).toBe('fd7a:115c:a1e0::1');
    expect(normalizeRustDeskWhitelistEntry('fd7a:115c:a1e0::/48')).toBe('fd7a:115c:a1e0::/48');

    expect(normalizeRustDeskWhitelistEntry('')).toBeNull();
    expect(normalizeRustDeskWhitelistEntry('100.64.0.0/33')).toBeNull();
    expect(normalizeRustDeskWhitelistEntry('fd7a::/129')).toBeNull();
    expect(normalizeRustDeskWhitelistEntry("100.64.0.1'")).toBeNull();
    expect(normalizeRustDeskWhitelistEntry('example.com')).toBeNull();
    expect(normalizeRustDeskWhitelistEntry('100.64.0.1\n100.64.0.2')).toBeNull();
  });

  it('parses and losslessly updates RustDesk2.toml [options] without touching other sections or keys', () => {
    const initial = [
      "rendezvous_server = 'rs.example.com:21116'",
      'nat_type = 2',
      "unlock_pin = ''",
      '',
      '[options]',
      "av1-test = 'Y'",
      "local-ip-addr = '192.168.1.50'",
      "whitelist = '100.64.0.10, 100.64.0.11'",
      "direct-server = 'Y'",
      '',
      '[other]',
      "keep = 'untouched'",
      '',
    ].join('\n');

    expect(parseRustDesk2TomlAccessConfig(initial)).toEqual({
      directServerEnabled: true,
      ipWhitelist: ['100.64.0.10', '100.64.0.11'],
    });

    const updated = updateRustDesk2TomlOptions(initial, {
      directServerEnabled: true,
      ipWhitelist: ['100.64.0.10', TAILNET_IPV4_CIDR],
    });
    expect(updated).toContain("rendezvous_server = 'rs.example.com:21116'");
    expect(updated).toContain("av1-test = 'Y'");
    expect(updated).toContain("local-ip-addr = '192.168.1.50'");
    expect(updated).toContain("whitelist = '100.64.0.10,100.64.0.0/10'");
    expect(updated).toContain("direct-server = 'Y'");
    expect(updated).toContain("[other]\nkeep = 'untouched'");

    // Clearing whitelist & disabling direct-server removes those two keys cleanly
    const cleared = updateRustDesk2TomlOptions(updated, {
      directServerEnabled: false,
      ipWhitelist: [],
    });
    expect(cleared).not.toContain('whitelist =');
    expect(cleared).not.toContain('direct-server =');
    expect(cleared).toContain("av1-test = 'Y'");
    expect(parseRustDesk2TomlAccessConfig(cleared)).toEqual({
      directServerEnabled: false,
      ipWhitelist: [],
    });

    // Appends [options] section when missing
    const created = updateRustDesk2TomlOptions("nat_type = 2\n", {
      directServerEnabled: true,
      ipWhitelist: [TAILNET_IPV4_CIDR],
    });
    expect(created).toContain('[options]');
    expect(parseRustDesk2TomlAccessConfig(created)).toEqual({
      directServerEnabled: true,
      ipWhitelist: [TAILNET_IPV4_CIDR],
    });
  });

  it('updates live RustDesk --server via real Unix IPC without restarting launchd (preventing root SyncConfig rollback)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-rd-ipc-svc-'));
    let ipcServer: ReturnType<typeof createServer> | null = null;
    try {
      const cfgPath = join(dir, 'RustDesk2.toml');
      const sockPath = join(dir, 'ipc');
      let daemonOptions: Record<string, string> = {
        'av1-test': 'Y',
        whitelist: '100.64.0.2',
        'direct-server': 'Y',
      };
      await writeFile(
        cfgPath,
        "nat_type = 2\n\n[options]\nav1-test = 'Y'\nwhitelist = '100.64.0.2'\ndirect-server = 'Y'\n",
        { encoding: 'utf8', mode: 0o600 },
      );

      ipcServer = createServer((socket) => {
        let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        socket.on('data', (chunk: Buffer) => {
          buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
          while (buf.length > 0) {
            const decoded = tryDecodeRustDeskIpcFrame(buf);
            if (!decoded) break;
            buf = buf.subarray(decoded.bytesConsumed);
            const msg = JSON.parse(decoded.frame.toString('utf8')) as {
              t?: string;
              c?: Record<string, string> | null;
            };
            if (msg.t === 'Options' && msg.c === null) {
              socket.write(encodeRustDeskIpcFrame(JSON.stringify({ t: 'Options', c: daemonOptions })));
            } else if (msg.t === 'Options' && msg.c && typeof msg.c === 'object') {
              daemonOptions = { ...msg.c };
              socket.write(encodeRustDeskIpcFrame(JSON.stringify({ t: 'Options', c: null })));
            }
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        ipcServer!.once('error', reject);
        ipcServer!.listen(sockPath, () => {
          ipcServer!.off('error', reject);
          resolve();
        });
      });

      const runCommand = vi.fn(async () => ({ stdout: '', stderr: '' }));
      const service = new RustDeskService({
        platform: 'darwin',
        configPath: cfgPath,
        ipcSocketPaths: [sockPath],
        getUid: () => 501,
        fileExists: async (p) =>
          p === EMBEDDED_EXE ||
          p === EMBEDDED_SERVICE_PLIST_PATH ||
          p === EMBEDDED_SERVER_PLIST_PATH,
        checkServiceRunning: async () => true,
        probePort21118: async () => true,
        runCommand,
        sleep: async () => undefined,
      });

      const initial = await service.getAccessConfig();
      expect(initial).toEqual({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.2'],
        configPath: cfgPath,
        fileExists: true,
      });

      // Fail closed on invalid IP/CIDR — never touches IPC or launchctl
      const bad = await service.updateAccessConfig({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.2', 'not-an-ip'],
      });
      expect(bad.ok).toBe(false);
      expect(runCommand).not.toHaveBeenCalled();

      // Valid save hot-applies through main IPC without calling launchctl kickstart
      const saved = await service.updateAccessConfig({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.2', '100.64.0.99', '100.64.0.2'],
      });
      expect(saved.ok).toBe(true);
      if (saved.ok) {
        expect(saved.reloaded).toBe(true);
        expect(saved.config.ipWhitelist).toEqual(['100.64.0.2', '100.64.0.99']);
      }
      expect(runCommand).not.toHaveBeenCalled();
      expect(daemonOptions).toEqual({
        'av1-test': 'Y',
        'direct-server': 'Y',
        whitelist: '100.64.0.2,100.64.0.99',
      });
    } finally {
      if (ipcServer) {
        await new Promise<void>((resolve) => ipcServer!.close(() => resolve()));
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retries once on initial-sync race, fails closed if daemon reverts persistently, and kickstarts stopped --server before IPC update', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-rd-ipc-race-'));
    try {
      const cfgPath = join(dir, 'RustDesk2.toml');

      // Case 1: One-time initial-sync rollback -> second attempt sticks
      let raceOpts: Record<string, string> = { 'direct-server': 'Y', whitelist: '100.64.0.1' };
      let setCalls = 0;
      const raceIpc: RustDeskIpcOptionsAdapter = {
        getOptions: vi.fn(async () => ({ ...raceOpts })),
        setOptions: vi.fn(async (next) => {
          setCalls += 1;
          if (setCalls >= 2) {
            raceOpts = { ...next };
          }
          return { ok: true as const };
        }),
      };

      const raceService = new RustDeskService({
        platform: 'darwin',
        configPath: cfgPath,
        ipcClient: raceIpc,
        getUid: () => 501,
        fileExists: async (p) =>
          p === EMBEDDED_EXE ||
          p === EMBEDDED_SERVICE_PLIST_PATH ||
          p === EMBEDDED_SERVER_PLIST_PATH,
        probePort21118: async () => true,
        sleep: async () => undefined,
      });

      const recovered = await raceService.updateAccessConfig({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.1', '100.64.0.77'],
      });
      expect(recovered.ok).toBe(true);
      expect(setCalls).toBe(2);

      // Case 2: Persistent overwrite/lock -> fails closed instead of silently claiming success
      const stuckIpc: RustDeskIpcOptionsAdapter = {
        getOptions: vi.fn(async () => ({ 'direct-server': 'Y', whitelist: '100.64.0.1' })),
        setOptions: vi.fn(async () => ({ ok: true as const })),
      };
      const stuckService = new RustDeskService({
        platform: 'darwin',
        configPath: cfgPath,
        ipcClient: stuckIpc,
        getUid: () => 501,
        fileExists: async (p) =>
          p === EMBEDDED_EXE ||
          p === EMBEDDED_SERVICE_PLIST_PATH ||
          p === EMBEDDED_SERVER_PLIST_PATH,
        probePort21118: async () => true,
        sleep: async () => undefined,
      });
      const failedPersist = await stuckService.updateAccessConfig({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.1', '100.64.0.88'],
      });
      expect(failedPersist.ok).toBe(false);
      if (!failedPersist.ok) {
        expect(failedPersist.message).toMatch(/未能持久保留/);
      }

      // Case 3: Stopped --server -> kickstarts LaunchAgent first, waits for initial sync, then updates via IPC
      let booted = false;
      let bootOpts: Record<string, string> = { 'direct-server': 'Y', whitelist: '100.64.0.1' };
      const runCommand = vi.fn(async () => {
        booted = true;
        return { stdout: '', stderr: '' };
      });
      const bootIpc: RustDeskIpcOptionsAdapter = {
        getOptions: vi.fn(async () => (booted ? { ...bootOpts } : null)),
        setOptions: vi.fn(async (next) => {
          bootOpts = { ...next };
          return { ok: true as const };
        }),
      };
      const bootService = new RustDeskService({
        platform: 'darwin',
        configPath: cfgPath,
        ipcClient: bootIpc,
        getUid: () => 501,
        fileExists: async (p) =>
          p === EMBEDDED_EXE ||
          p === EMBEDDED_SERVICE_PLIST_PATH ||
          p === EMBEDDED_SERVER_PLIST_PATH,
        probePort21118: async () => true,
        runCommand,
        sleep: async () => undefined,
      });
      const bootSaved = await bootService.updateAccessConfig({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.1', '100.64.0.55'],
      });
      expect(bootSaved.ok).toBe(true);
      expect(runCommand).toHaveBeenCalledWith(
        '/bin/launchctl',
        ['kickstart', '-k', `gui/501/${EMBEDDED_SERVER_LABEL}`],
        10_000,
      );
      expect(bootOpts.whitelist).toBe('100.64.0.1,100.64.0.55');

      // Case 4: Installed macOS daemon with unreachable IPC -> fails closed (never silently writes stale user file)
      const deadIpc: RustDeskIpcOptionsAdapter = {
        getOptions: vi.fn(async () => null),
        setOptions: vi.fn(async () => ({ ok: false as const, unavailable: true, message: 'down' })),
      };
      const deadService = new RustDeskService({
        platform: 'darwin',
        configPath: cfgPath,
        ipcClient: deadIpc,
        getUid: () => 501,
        fileExists: async (p) =>
          p === EMBEDDED_EXE ||
          p === EMBEDDED_SERVICE_PLIST_PATH ||
          p === EMBEDDED_SERVER_PLIST_PATH,
        runCommand: vi.fn(async () => ({ stdout: '', stderr: '' })),
        sleep: async () => undefined,
      });
      const deadResult = await deadService.updateAccessConfig({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.9'],
      });
      expect(deadResult.ok).toBe(false);
      if (!deadResult.ok) {
        expect(deadResult.message).toMatch(/无法连接远控核心 IPC/);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('parses CFBundleShortVersionString from macOS XML Info.plist cleanly', () => {
    const samplePlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.carriez.rustdesk</string>
  <key>CFBundleShortVersionString</key>
  <string>1.5.5</string>
</dict>
</plist>`;
    expect(parsePlistShortVersion(samplePlist)).toBe('1.5.5');
    expect(parsePlistShortVersion('<plist><dict></dict></plist>')).toBeNull();
  });

  it('writes RustDesk2.toml atomically with preserved permissions when no host daemon is installed yet', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-rd-offline-'));
    try {
      const cfgPath = join(dir, 'RustDesk2.toml');
      await writeFile(
        cfgPath,
        "nat_type = 2\n\n[options]\nav1-test = 'Y'\nwhitelist = '100.64.0.2'\ndirect-server = 'Y'\n",
        { encoding: 'utf8', mode: 0o600 },
      );

      const service = new RustDeskService({
        platform: 'darwin',
        configPath: cfgPath,
        getUid: () => 501,
        fileExists: async () => false,
        checkServiceRunning: async () => false,
        probePort21118: async () => false,
        sleep: async () => undefined,
      });

      const saved = await service.updateAccessConfig({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.2', '100.64.0.99', '100.64.0.2'],
      });
      expect(saved.ok).toBe(true);
      if (saved.ok) {
        expect(saved.reloaded).toBe(false);
        expect(saved.warning).toMatch(/安装并启动远控核心/);
        expect(saved.config.ipWhitelist).toEqual(['100.64.0.2', '100.64.0.99']);
      }

      const onDisk = await readFile(cfgPath, 'utf8');
      expect(onDisk).toContain("av1-test = 'Y'");
      expect(onDisk).toContain("whitelist = '100.64.0.2,100.64.0.99'");
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
