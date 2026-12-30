import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PreferencesStore, type SafeStorageLike } from './preferences';

describe('PreferencesStore', () => {
  const dirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'spacefold-prefs-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('returns validated defaults when file does not exist or is corrupted', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    const defaults = await store.load();
    expect(defaults).toEqual({
      theme: 'dark',
      darkPreset: 'catppuccin',
      darkBgColor: '#24273A',
      darkFgColor: '#F0F4FF',
      uiFontFamily: 'system',
      uiZoomFactor: 1.08,
      sshFontSize: 13,
      peerConfigs: {},
      portPresets: [],
      trayShortcut: 'CommandOrControl+Shift+S',
      sendClipboardShortcut: 'CommandOrControl+Shift+D',
      vaultQuickAccessShortcut: 'CommandOrControl+Shift+\\',
      desktopUpdateFeedUrl: '',
      slackSyncHours: 24,
      slackAgyModel: 'gemini-4-hydrogen',
      slackAgyEffort: 'low',
      slackAgyStylePrompt: '',
      slackMutedChannelIds: [],
      slackMutedChannelNames: {},
      slackMutedBotIds: [],
      slackAllowedBotIds: [],
      slackNotifyDmOnly: false,
      slackDndStart: '',
      slackDndEnd: '',
      mobileCompanionEnabled: false,
      mobileCompanionPort: 19488,
      localImEnabled: true,
      localImUrl: 'http://127.0.0.1:3890',
      localImProjectPath: '',
    });

    await writeFile(store.path, '{corrupted json', 'utf8');
    const recovered = await store.load();
    expect(recovered.theme).toBe('dark');
  });

  it('atomically persists theme, sshFontSize, peerConfigs, and portPresets without losing concurrent writes', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    await Promise.all([
      store.setTheme('light'),
      store.setSshFontSize(16),
      store.savePeerConfig({ peerIp: '100.64.0.10', alias: 'Studio Mac', sshUser: 'dev' }),
      store.upsertPortPreset({
        id: 'p1',
        peerIp: '100.64.0.10',
        title: 'Dev Server',
        port: 5173,
        path: '/',
        https: false,
        viaSsh: true,
      }),
    ]);

    const loaded = await store.load();
    expect(loaded.theme).toBe('light');
    expect(loaded.sshFontSize).toBe(16);
    expect(loaded.peerConfigs['100.64.0.10']).toEqual({
      alias: 'Studio Mac',
      sshUser: 'dev',
    });
    expect(loaded.portPresets).toHaveLength(1);
    expect(loaded.portPresets[0]?.title).toBe('Dev Server');

    const afterDelete = await store.deletePortPreset('p1');
    expect(afterDelete.portPresets).toHaveLength(0);

    // Clearing alias and sshUser removes the peer config entry
    const afterClear = await store.savePeerConfig({
      peerIp: '100.64.0.10',
      alias: '',
      sshUser: '',
    });
    expect(afterClear.peerConfigs['100.64.0.10']).toBeUndefined();
  });

  it('rejects invalid peer IPs and SSH usernames', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    await expect(
      store.savePeerConfig({ peerIp: 'bad-host', alias: 'X', sshUser: 'dev' }),
    ).rejects.toThrow();
    await expect(
      store.savePeerConfig({ peerIp: '100.64.0.1', alias: 'X', sshUser: '-bad' }),
    ).rejects.toThrow();
  });

  it('safely ignores legacy slackEnvPath keys in existing preferences JSON without corrupting load', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    await writeFile(
      store.path,
      JSON.stringify({
        theme: 'light',
        slackEnvPath: '~/work/legacy-slack.env',
        slackSyncHours: 72,
      }),
      'utf8',
    );

    const loaded = await store.load();
    expect(loaded.theme).toBe('light');
    expect(loaded.slackSyncHours).toBe(72);
    expect('slackEnvPath' in loaded).toBe(false);
    const files = await readdir(dir);
    expect(files.some((name) => name.includes('.corrupt.'))).toBe(false);
  });

  it('persists slackSyncHours presets (6 / 24 / 72 / 168) and rejects invalid values', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    expect((await store.setSlackSyncHours(72)).slackSyncHours).toBe(72);
    expect((await store.load()).slackSyncHours).toBe(72);
    expect((await store.setSlackSyncHours(168)).slackSyncHours).toBe(168);

    await expect(store.setSlackSyncHours(12 as unknown as 24)).rejects.toThrow();
  });

  it('persists slackAgyModel and slackAgyEffort, strips suffixes, clamps unsupported efforts, and rejects invalid input', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    const neon = await store.setSlackAgyConfig({ model: 'gemini-4-neon', effort: 'xhigh' });
    expect(neon.slackAgyModel).toBe('gemini-4-neon');
    expect(neon.slackAgyEffort).toBe('xhigh');

    const loaded = await store.load();
    expect(loaded.slackAgyModel).toBe('gemini-4-neon');
    expect(loaded.slackAgyEffort).toBe('xhigh');

    // Strips conflicting suffix and clamps unsupported xhigh -> high for Claude Sonnet 5.5
    const clamped = await store.setSlackAgyConfig({
      model: 'claude-sonnet-5-5-low',
      effort: 'xhigh',
    });
    expect(clamped.slackAgyModel).toBe('claude-sonnet-5-5');
    expect(clamped.slackAgyEffort).toBe('high');

    await expect(
      store.setSlackAgyConfig({ model: 'bad; rm -rf /', effort: 'low' }),
    ).rejects.toThrow();
    await expect(
      store.setSlackAgyConfig({
        model: 'gemini-4-hydrogen',
        effort: 'ultra' as unknown as 'low',
      }),
    ).rejects.toThrow();
  });

  it('atomically persists mobileCompanionEnabled toggle and rejects non-boolean input', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    expect((await store.load()).mobileCompanionEnabled).toBe(false);

    const enabledPrefs = await store.setMobileCompanionEnabled(true);
    expect(enabledPrefs.mobileCompanionEnabled).toBe(true);
    expect((await store.load()).mobileCompanionEnabled).toBe(true);

    const disabledPrefs = await store.setMobileCompanionEnabled(false);
    expect(disabledPrefs.mobileCompanionEnabled).toBe(false);
    expect((await store.load()).mobileCompanionEnabled).toBe(false);

    await expect(
      Reflect.apply(store.setMobileCompanionEnabled, store, ['yes']),
    ).rejects.toThrow();
  });

  it('merges and deduplicates updateSlackSettings patches and rejects invalid HH:MM or oversized prompts', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    const updated = await store.updateSlackSettings({
      slackAgyStylePrompt: '回复简洁直接，优先中文',
      slackMutedChannelIds: ['C001', ' C002 ', 'C001'],
      slackMutedChannelNames: { C001: '#noise', C002: '#alerts' },
      slackMutedBotIds: ['B100', 'B100', 'B200'],
      slackAllowedBotIds: ['B300', 'B300'],
      slackNotifyDmOnly: true,
      slackDndStart: '22:00',
      slackDndEnd: '08:30',
    });

    expect(updated.slackAgyStylePrompt).toBe('回复简洁直接，优先中文');
    expect(updated.slackMutedChannelIds).toEqual(['C001', 'C002']);
    expect(updated.slackMutedChannelNames).toEqual({ C001: '#noise', C002: '#alerts' });
    expect(updated.slackMutedBotIds).toEqual(['B100', 'B200']);
    expect(updated.slackAllowedBotIds).toEqual(['B300']);
    expect(updated.slackNotifyDmOnly).toBe(true);
    expect(updated.slackDndStart).toBe('22:00');
    expect(updated.slackDndEnd).toBe('08:30');

    // Partial update preserves untouched Slack settings and allows clearing DND times
    const partial = await store.updateSlackSettings({
      slackDndStart: '',
      slackDndEnd: '',
    });
    expect(partial.slackAgyStylePrompt).toBe('回复简洁直接，优先中文');
    expect(partial.slackMutedChannelIds).toEqual(['C001', 'C002']);
    expect(partial.slackNotifyDmOnly).toBe(true);
    expect(partial.slackDndStart).toBe('');
    expect(partial.slackDndEnd).toBe('');

    const reloaded = await store.load();
    expect(reloaded.slackMutedChannelIds).toEqual(['C001', 'C002']);
    expect(reloaded.slackDndStart).toBe('');

    // Rejects invalid HH:MM formats
    await expect(store.updateSlackSettings({ slackDndStart: '24:00' })).rejects.toThrow();
    await expect(store.updateSlackSettings({ slackDndStart: '22:60' })).rejects.toThrow();
    await expect(store.updateSlackSettings({ slackDndEnd: '8:30' })).rejects.toThrow();
    await expect(store.updateSlackSettings({ slackDndEnd: 'invalid' })).rejects.toThrow();

    // Rejects overly long style prompt (> 1000 chars)
    await expect(
      store.updateSlackSettings({ slackAgyStylePrompt: 'a'.repeat(1001) }),
    ).rejects.toThrow();
  });

  it('persists sendClipboardShortcut preference, allows clearing to disable, and rejects control characters', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    expect((await store.load()).sendClipboardShortcut).toBe('CommandOrControl+Shift+D');

    const updated = await store.setSendClipboardShortcut('  CommandOrControl+Alt+D  ');
    expect(updated.sendClipboardShortcut).toBe('CommandOrControl+Alt+D');
    expect((await store.load()).sendClipboardShortcut).toBe('CommandOrControl+Alt+D');

    const cleared = await store.setSendClipboardShortcut('   ');
    expect(cleared.sendClipboardShortcut).toBe('');

    await expect(store.setSendClipboardShortcut('CommandOrControl+\nD')).rejects.toThrow();
    await expect(store.setSendClipboardShortcut('A'.repeat(129))).rejects.toThrow();
  });

  it('recovers valid fields individually when one field is invalid and creates a .corrupt backup', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    await writeFile(
      store.path,
      JSON.stringify({
        theme: 'light',
        sshFontSize: 'not-a-number',
        slackSyncHours: 999,
        peerConfigs: { '100.64.0.9': { alias: 'Mini', sshUser: 'dev' } },
        slackMutedChannelIds: ['C123'],
        mobileCompanionEnabled: true,
      }),
      'utf8',
    );

    const recovered = await store.load();
    expect(recovered.theme).toBe('light');
    expect(recovered.sshFontSize).toBe(13); // fallback to default
    expect(recovered.slackSyncHours).toBe(24); // fallback to default
    expect(recovered.peerConfigs['100.64.0.9']).toEqual({ alias: 'Mini', sshUser: 'dev' });
    expect(recovered.slackMutedChannelIds).toEqual(['C123']);
    expect(recovered.mobileCompanionEnabled).toBe(true);

    const files = await readdir(dir);
    expect(files.some((name) => name.startsWith('spacefold-desk.json.corrupt.'))).toBe(true);
  });

  it('validates loopback-only localImUrl and stores localImToken encrypted outside DeskPreferences JSON', async () => {
    const dir = await makeTempDir();
    const fakeSafeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, ''),
    };
    const store = new PreferencesStore(dir, { safeStorage: fakeSafeStorage });

    const updated = await store.setLocalImSettings({
      enabled: false,
      url: 'http://[::1]:3999/',
    });
    expect(updated.localImEnabled).toBe(false);
    expect(updated.localImUrl).toBe('http://[::1]:3999');

    await expect(
      store.setLocalImSettings({ url: 'http://192.168.1.10:3890' }),
    ).rejects.toThrow();
    await expect(
      store.setLocalImSettings({ url: 'https://127.0.0.1:3890' }),
    ).rejects.toThrow();
    await expect(
      store.setLocalImSettings({ url: 'http://user:pass@127.0.0.1:3890' }),
    ).rejects.toThrow();
    await expect(
      store.setLocalImSettings({ url: 'http://127.0.0.1:3890/api' }),
    ).rejects.toThrow();
    await expect(
      store.setLocalImSettings({ url: 'http://127.1:3890' }),
    ).rejects.toThrow();

    expect(await store.hasLocalImToken()).toBe(false);
    expect(await store.setLocalImToken('secret-im-token-xyz')).toBe(true);
    expect(await store.hasLocalImToken()).toBe(true);
    expect(await store.getLocalImToken()).toBe('secret-im-token-xyz');

    const prefsRaw = await readFile(store.path, 'utf8');
    expect(prefsRaw).not.toContain('secret-im-token-xyz');
    expect(prefsRaw).not.toContain('localImToken');

    const tokenFileStat = await stat(store.tokenPath);
    expect(tokenFileStat.mode & 0o777).toBe(0o600);
    const tokenRaw = await readFile(store.tokenPath, 'utf8');
    expect(tokenRaw).not.toContain('secret-im-token-xyz');
    expect(tokenRaw).toContain('"safeStorage"');

    expect(await store.setLocalImToken(null)).toBe(false);
    expect(await store.hasLocalImToken()).toBe(false);
    expect(await store.getLocalImToken()).toBeNull();
  });

  it('fails closed when Electron safeStorage is injected but encryption is unavailable', async () => {
    const dir = await makeTempDir();
    const unavailableSafeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => false,
      encryptString: () => {
        throw new Error('should not be called');
      },
      decryptString: () => {
        throw new Error('should not be called');
      },
    };
    const store = new PreferencesStore(dir, { safeStorage: unavailableSafeStorage });

    await expect(store.setLocalImToken('must-not-write-plaintext')).rejects.toThrow(
      /safeStorage/,
    );
    expect(await store.hasLocalImToken()).toBe(false);
    const files = await readdir(dir);
    expect(files).not.toContain('local-im-token.enc');
  });

  it('fails closed in loadForWrite/update on corrupt JSON or non-ENOENT filesystem errors without wiping preferences', async () => {
    // 1. Corrupt JSON must reject update() and preserve file verbatim
    const dirCorrupt = await makeTempDir();
    const corruptStore = new PreferencesStore(dirCorrupt);
    const corruptRaw = '{ "theme": "light", "broken": ';
    await writeFile(corruptStore.path, corruptRaw, 'utf8');

    await expect(corruptStore.loadForWrite()).rejects.toThrow(/JSON 损坏/);
    await expect(corruptStore.setTheme('dark')).rejects.toThrow(/JSON 损坏/);
    expect(await readFile(corruptStore.path, 'utf8')).toBe(corruptRaw);

    // 2. Non-ENOENT filesystem error (e.g. EISDIR at preferences path) must throw instead of resetting to defaults
    const dirIo = await makeTempDir();
    const ioStore = new PreferencesStore(dirIo);
    await mkdir(ioStore.path, { recursive: true });

    await expect(ioStore.loadForWrite()).rejects.toThrow();
    await expect(ioStore.setSshFontSize(18)).rejects.toThrow();
    expect((await stat(ioStore.path)).isDirectory()).toBe(true);

    // 3. ENOENT still falls back cleanly to defaults so first-run writes succeed
    const dirFresh = await makeTempDir();
    const freshStore = new PreferencesStore(dirFresh);
    const initial = await freshStore.loadForWrite();
    expect(initial.theme).toBe('dark');
    const saved = await freshStore.setTheme('light');
    expect(saved.theme).toBe('light');
  });

  it('persists custom dark presets, hex colors, UI font family, and UI zoom factor cleanly', async () => {
    const dir = await makeTempDir();
    const store = new PreferencesStore(dir);

    const defaults = await store.load();
    expect(defaults.darkPreset).toBe('catppuccin');
    expect(defaults.darkBgColor).toBe('#24273A');
    expect(defaults.darkFgColor).toBe('#F0F4FF');
    expect(defaults.uiFontFamily).toBe('system');
    expect(defaults.uiZoomFactor).toBe(1.08);

    const nord = await store.updateAppearance({
      darkPreset: 'nord',
      uiFontFamily: 'rounded',
      uiZoomFactor: 1.15,
    });
    expect(nord.darkPreset).toBe('nord');
    expect(nord.darkBgColor).toBe('#2E3440');
    expect(nord.darkFgColor).toBe('#ECEFF4');
    expect(nord.uiFontFamily).toBe('rounded');
    expect(nord.uiZoomFactor).toBe(1.15);

    const custom = await store.updateAppearance({ darkBgColor: '#1f2335' });
    expect(custom.darkPreset).toBe('custom');
    expect(custom.darkBgColor).toBe('#1F2335');
    expect(custom.darkFgColor).toBe('#ECEFF4');

    // Reload from disk to verify persistence round-trip
    const reloaded = await new PreferencesStore(dir).load();
    expect(reloaded.darkPreset).toBe('custom');
    expect(reloaded.darkBgColor).toBe('#1F2335');
    expect(reloaded.uiFontFamily).toBe('rounded');
    expect(reloaded.uiZoomFactor).toBe(1.15);
  });
});
