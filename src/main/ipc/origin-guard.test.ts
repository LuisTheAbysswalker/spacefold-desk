import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type RegisteredHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const { registeredHandlers, handleMock } = vi.hoisted(() => {
  const map = new Map<string, RegisteredHandler>();
  const mock = vi.fn((channel: string, handler: RegisteredHandler) => {
    map.set(channel, handler);
  });
  return { registeredHandlers: map, handleMock: mock };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: handleMock,
  },
  app: {
    getPath: vi.fn(() => '/tmp'),
  },
  clipboard: {
    writeText: vi.fn(),
  },
  dialog: {
    showOpenDialog: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(),
    showItemInFolder: vi.fn(),
  },
}));

import {
  assertTrustedIpcEvent,
  configureTrustedIpcOrigin,
  handleTrustedIpc,
  isTrustedIpcUrl,
  parseTrustedDevServerOrigin,
} from './origin-guard';

describe('IPC origin guard (isTrustedIpcUrl & handleTrustedIpc)', () => {
  const virtualAppRoot = '/Applications/Spacefold Desk.app/Contents/Resources/app';
  const expectedFileUrl = pathToFileURL(join(virtualAppRoot, 'dist-renderer', 'index.html')).href;
  let savedViteDevUrl: string | undefined;
  let savedSpacefoldDevUrl: string | undefined;

  beforeEach(() => {
    registeredHandlers.clear();
    handleMock.mockClear();
    savedViteDevUrl = process.env.VITE_DEV_SERVER_URL;
    savedSpacefoldDevUrl = process.env.SPACEFOLD_DEV_URL;
    delete process.env.VITE_DEV_SERVER_URL;
    delete process.env.SPACEFOLD_DEV_URL;
    configureTrustedIpcOrigin({ appRoot: virtualAppRoot, devServerUrl: undefined });
  });

  afterEach(() => {
    if (savedViteDevUrl === undefined) {
      delete process.env.VITE_DEV_SERVER_URL;
    } else {
      process.env.VITE_DEV_SERVER_URL = savedViteDevUrl;
    }
    if (savedSpacefoldDevUrl === undefined) {
      delete process.env.SPACEFOLD_DEV_URL;
    } else {
      process.env.SPACEFOLD_DEV_URL = savedSpacefoldDevUrl;
    }
  });

  it('accepts bundled dist-renderer/index.html file URLs including spaces, query params, and hashes', () => {
    expect(isTrustedIpcUrl(expectedFileUrl, { appRoot: virtualAppRoot })).toBe(true);
    expect(isTrustedIpcUrl(`${expectedFileUrl}?sfTheme=light`, { appRoot: virtualAppRoot })).toBe(
      true,
    );
    expect(isTrustedIpcUrl(`${expectedFileUrl}#settings`, { appRoot: virtualAppRoot })).toBe(true);
  });

  it('accepts explicitly configured localhost / 127.0.0.1 dev server origin only', () => {
    expect(parseTrustedDevServerOrigin('http://127.0.0.1:5179')).toBe('http://127.0.0.1:5179');
    expect(parseTrustedDevServerOrigin('http://localhost:5179/app')).toBe('http://localhost:5179');
    expect(parseTrustedDevServerOrigin('https://evil.example.com')).toBeNull();
    expect(parseTrustedDevServerOrigin('http://192.168.1.5:5179')).toBeNull();
    expect(parseTrustedDevServerOrigin('http://localhost.evil.com:5179')).toBeNull();
    expect(parseTrustedDevServerOrigin('http://user:pass@localhost:5179')).toBeNull();

    // Without devServerUrl configured, localhost is rejected (fail-closed)
    expect(isTrustedIpcUrl('http://127.0.0.1:5179/', { appRoot: virtualAppRoot })).toBe(false);

    // With explicit VITE_DEV_SERVER_URL configured, exact origin matches
    process.env.VITE_DEV_SERVER_URL = 'http://localhost:5179';
    expect(
      isTrustedIpcUrl('http://localhost:5179/?sfTheme=dark', { appRoot: virtualAppRoot }),
    ).toBe(true);
    expect(isTrustedIpcUrl('http://localhost:5180/', { appRoot: virtualAppRoot })).toBe(false);
    expect(isTrustedIpcUrl('http://127.0.0.1:5179/', { appRoot: virtualAppRoot })).toBe(false);

    // Malicious VITE_DEV_SERVER_URL pointing off-localhost is ignored (fail-closed)
    process.env.VITE_DEV_SERVER_URL = 'https://attacker.test';
    expect(isTrustedIpcUrl('https://attacker.test/', { appRoot: virtualAppRoot })).toBe(false);

    // Packaged builds MUST completely ignore VITE_DEV_SERVER_URL & SPACEFOLD_DEV_URL (fail-closed)
    process.env.VITE_DEV_SERVER_URL = 'http://127.0.0.1:5179';
    process.env.SPACEFOLD_DEV_URL = 'http://localhost:5179';
    expect(
      isTrustedIpcUrl('http://127.0.0.1:5179/', { appRoot: virtualAppRoot, isPackaged: true }),
    ).toBe(false);
    expect(
      isTrustedIpcUrl('http://localhost:5179/', { appRoot: virtualAppRoot, isPackaged: true }),
    ).toBe(false);
    expect(isTrustedIpcUrl(expectedFileUrl, { appRoot: virtualAppRoot, isPackaged: true })).toBe(
      true,
    );
  });

  it('fails closed on missing, malformed, traversal, cross-origin, and non-app file URLs', () => {
    const untrustedSamples = [
      undefined,
      null,
      '',
      '   ',
      'not-a-url',
      'about:blank',
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'https://slack.com/app',
      'file:///etc/passwd',
      'file://evil.com/Applications/Spacefold%20Desk.app/Contents/Resources/app/dist-renderer/index.html',
      `file://${encodeURI(virtualAppRoot)}/dist-renderer/../package.json`,
      `file://${encodeURI(virtualAppRoot)}/dist-renderer/%2e%2e/index.html`,
      `file://${encodeURI(virtualAppRoot)}/dist-renderer/other.html`,
      `file://${encodeURI(virtualAppRoot)}/dist-renderer-evil/index.html`,
    ];

    for (const candidate of untrustedSamples) {
      expect(isTrustedIpcUrl(candidate, { appRoot: virtualAppRoot })).toBe(false);
    }
  });

  it('rejects symlink escape inside dist-renderer pointing outside the app bundle', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'spacefold-origin-test-'));
    try {
      const distDir = join(tempRoot, 'app', 'dist-renderer');
      mkdirSync(distDir, { recursive: true });
      const outsideFile = join(tempRoot, 'outside.html');
      writeFileSync(outsideFile, '<h1>outside</h1>', 'utf8');
      const symlinkIndex = join(distDir, 'index.html');
      symlinkSync(outsideFile, symlinkIndex);

      const url = pathToFileURL(symlinkIndex).href;
      expect(isTrustedIpcUrl(url, { appRoot: join(tempRoot, 'app') })).toBe(false);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('guards handleTrustedIpc handlers and fails closed when senderFrame is missing or untrusted', async () => {
    const spy = vi.fn(async (_ev: unknown, arg: string) => `ok:${arg}`);
    handleTrustedIpc('test:secure-channel', spy, { appRoot: virtualAppRoot });

    const registered = registeredHandlers.get('test:secure-channel');
    expect(registered).toBeDefined();
    if (!registered) throw new Error('expected registered handler');

    // Trusted file frame succeeds
    const result = await registered({ senderFrame: { url: expectedFileUrl } }, 'hello');
    expect(result).toBe('ok:hello');
    expect(spy).toHaveBeenCalledTimes(1);

    // Missing senderFrame rejects before reaching handler
    await expect(registered({ senderFrame: null }, 'x')).rejects.toThrow(/Rejected untrusted IPC/);
    await expect(registered({}, 'x')).rejects.toThrow(/Rejected untrusted IPC/);

    // Untrusted external origin rejects before reaching handler
    await expect(
      registered({ senderFrame: { url: 'https://evil.example.com' } }, 'x'),
    ).rejects.toThrow(/Rejected untrusted IPC/);
    expect(spy).toHaveBeenCalledTimes(1);

    // Direct assertion helper throws synchronously
    expect(() =>
      assertTrustedIpcEvent({ senderFrame: { url: 'file:///etc/passwd' } }, 'test:channel', {
        appRoot: virtualAppRoot,
      }),
    ).toThrow(/Rejected untrusted IPC/);
  });

  it('guards every channel registered by all 6 IPC modules against untrusted origins', async () => {
    const [
      { registerTailscaleIpc },
      { registerRustDeskIpc },
      { registerSshAndTunnelIpc },
      { registerSlackIpc },
      { registerPreferencesIpc },
      { registerLocalImIpc },
    ] = await Promise.all([
      import('./tailscale'),
      import('./rustdesk'),
      import('./ssh'),
      import('./slack'),
      import('./preferences'),
      import('./local-im'),
    ]);

    const fakeContainer = {
      preferencesStore: { load: vi.fn() },
      windowTray: { setTheme: vi.fn(), getMainWindow: vi.fn(() => null) },
      slackInboxService: { getListenerState: vi.fn() },
      tailscaleService: null,
      rustDeskService: null,
      sshPtyManager: null,
      tunnelManager: null,
      slackStore: null,
      slackListener: null,
      localImBridge: null,
      localImLauncher: null,
      waitForSlackReady: vi.fn(async () => undefined),
      runTrackedSlackOp: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
      loadActiveSlackEnv: vi.fn(),
      configuredSlackEnvPath: '',
    };

    registerTailscaleIpc(fakeContainer as never);
    registerRustDeskIpc(fakeContainer as never);
    registerSshAndTunnelIpc(fakeContainer as never);
    registerSlackIpc(fakeContainer as never);
    registerPreferencesIpc(fakeContainer as never);
    registerLocalImIpc(fakeContainer as never);

    expect(registeredHandlers.size).toBeGreaterThanOrEqual(70);
    for (const [channel, handler] of registeredHandlers.entries()) {
      await expect(
        handler({ senderFrame: { url: 'https://evil.example.com/phish' } }),
      ).rejects.toThrow(`Rejected untrusted IPC invocation on channel "${channel}"`);
    }
  });
});
