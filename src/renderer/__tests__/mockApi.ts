import { vi } from 'vitest';
import { CURATED_SLACK_REACTIONS } from '../../shared/slack-emoji';
import {
  DEFAULT_DESKTOP_RELEASES_PAGE_URL,
  DEFAULT_DESKTOP_UPDATE_FEED_URL,
  DEFAULT_KEEP_AWAKE_MINUTES,
  DEFAULT_LOCAL_IM_URL,
  DEFAULT_SEND_CLIPBOARD_SHORTCUT,
  DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT,
  createDefaultVaultAutoBackupConfig,
  createDefaultVaultGitSyncConfig,
  type AgyPushEvent,
  type AgyRespondPermissionIpcInput,
  type AgySessionSummary,
  type AgyStatus,
  type DeskPreferences,
  type DesktopUpdatePushEvent,
  type DesktopUpdateStatus,
  type LocalImPushEvent,
  type LocalImStatus,
  type MacKeepAwakeInput,
  type MacSystemStatus,
  type MaintenancePushEvent,
  type MobileBridgePushEvent,
  type MobileDropItem,
  type MobileDropSendFilesInput,
  type MobileDropSendTextInput,
  type RustDeskAccessConfig,
  type RustDeskStatus,
  type UpdateRustDeskAccessConfigInput,
  type SlackDoctorResult,
  type SlackListenerState,
  type SlackMentionCandidate,
  type SlackPushEvent,
  type SlackTodoCounts,
  type SlackTodoItem,
  type SpacefoldDeskApi,
  type SshSessionEvent,
  type TailscaleDaemonInfo,
  type TailscalePeer,
  type TailscaleState,
  type VaultCustomFieldInput,
  type VaultEntryPayload,
  type VaultGitSyncConfig,
  type VaultPushEvent,
  type VaultStatusSnapshot,
} from '../../shared/types';

export const SAMPLE_SELF_PEER: TailscalePeer = {
  id: 'self-mac',
  hostName: 'studio-mbp',
  dnsName: 'studio-mbp.tailnet.ts.net.',
  os: 'macOS',
  ip: '100.64.0.1',
  allIps: ['100.64.0.1'],
  online: true,
  active: true,
  curAddr: '',
  relay: 'hkg',
  isSelf: true,
};

export const SAMPLE_PEERS: readonly TailscalePeer[] = [
  {
    id: 'peer-linux',
    hostName: 'dev-box',
    dnsName: 'dev-box.tailnet.ts.net.',
    os: 'linux',
    ip: '100.64.0.20',
    allIps: ['100.64.0.20'],
    online: true,
    active: true,
    curAddr: '192.168.1.20:41641',
    relay: 'hkg',
    isSelf: false,
  },
  {
    id: 'peer-win',
    hostName: 'gpu-rig',
    dnsName: 'gpu-rig.tailnet.ts.net.',
    os: 'windows',
    ip: '100.64.0.35',
    allIps: ['100.64.0.35'],
    online: false,
    active: false,
    curAddr: '',
    relay: 'sin',
    isSelf: false,
  },
];

export const SAMPLE_PREFERENCES: DeskPreferences = {
  theme: 'dark',
  sshFontSize: 13,
  peerConfigs: {},
  portPresets: [],
  trayShortcut: 'CommandOrControl+Shift+S',
  sendClipboardShortcut: DEFAULT_SEND_CLIPBOARD_SHORTCUT,
  vaultQuickAccessShortcut: DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT,
  desktopUpdateFeedUrl: '',
  slackEnvPath: '',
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
  localImUrl: DEFAULT_LOCAL_IM_URL,
  localImProjectPath: '',
};

export const SAMPLE_DAEMON_INFO: TailscaleDaemonInfo = {
  activeEngine: 'embedded-daemon',
  binaryBuilt: true,
  launchDaemonInstalled: true,
  launchDaemonRunning: true,
  systemTailscaleDetected: false,
  socketPath: '/var/run/spacefold-tailscaled.sock',
};

export const SAMPLE_RUSTDESK_EMBEDDED: RustDeskStatus = {
  engine: 'embedded-host',
  installed: true,
  embeddedBundled: true,
  embeddedDaemonInstalled: true,
  systemAppDetected: false,
  appPath: '/Library/Application Support/Spacefold/SpacefoldHost.app',
  serviceRunning: true,
  port21118Listening: true,
  screenRecordingGranted: null,
  accessibilityGranted: null,
  directIpHint: '已就绪 · 支持 Tailnet 100.x IP 双向直连 (:21118)',
};

export const SAMPLE_TAILSCALE_READY: TailscaleState = {
  status: 'ready',
  engine: 'embedded-daemon',
  backendState: 'Running',
  tailnetName: 'spacefold.ts.net',
  magicDnsSuffix: 'tailnet.ts.net',
  self: SAMPLE_SELF_PEER,
  peers: [...SAMPLE_PEERS],
  updatedAt: Date.now(),
};

export const SAMPLE_SLACK_COUNTS: SlackTodoCounts = {
  pending: 2,
  snoozed: 1,
  replied: 0,
  done: 3,
  ignored: 0,
  total: 6,
};

export const SAMPLE_SLACK_TODOS: readonly SlackTodoItem[] = [
  {
    id: 101,
    source: 'mention',
    channelId: 'C12345',
    channelName: 'infra-alerts',
    channelType: 'channel',
    messageTs: '1733300000.000100',
    threadTs: '1733300000.000100',
    senderId: 'U_ALICE',
    senderName: 'Alice',
    displayText: '@dev 请确认一下今晚发布的数据库迁移窗口',
    permalink: 'https://slack.com/archives/C12345/p1733300000000100',
    hasFiles: false,
    status: 'pending',
    snoozedUntil: null,
    replyTs: null,
    replyText: null,
    note: null,
    messageCreatedAt: Date.now() - 120_000,
    updatedAt: Date.now() - 120_000,
  },
  {
    id: 102,
    source: 'dm',
    channelId: 'D99999',
    channelName: 'Bob',
    channelType: 'im',
    messageTs: '1733300500.000200',
    threadTs: null,
    senderId: 'U_BOB',
    senderName: 'Bob',
    displayText: '方便看下 PR #42 吗？',
    permalink: 'https://slack.com/archives/D99999/p1733300500000200',
    hasFiles: true,
    status: 'pending',
    snoozedUntil: null,
    replyTs: null,
    replyText: null,
    note: null,
    messageCreatedAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
  },
];

export const SAMPLE_SLACK_MENTION_TARGETS: readonly SlackMentionCandidate[] = [
  {
    id: 'S_QA_GROUP',
    kind: 'usergroup',
    displayName: 'qa',
    handle: 'qa',
    subtitle: 'QA Verification Team',
    isBot: false,
  },
  {
    id: 'S_BACKEND_GROUP',
    kind: 'usergroup',
    displayName: 'backend-eng',
    handle: 'backend-eng',
    subtitle: 'Backend Engineering',
    isBot: false,
  },
  {
    id: 'U_ALICE',
    kind: 'user',
    displayName: 'Alice',
    handle: 'alice',
    subtitle: 'Alice Chen',
    isBot: false,
  },
  {
    id: 'U_BOB',
    kind: 'user',
    displayName: 'Bob',
    handle: 'bob',
    subtitle: 'Bob Lin',
    isBot: false,
  },
  {
    id: 'U_NOAH',
    kind: 'user',
    displayName: 'Noah(devon) Wu',
    handle: 'noah.wu',
    subtitle: 'Devon Wu',
    isBot: false,
  },
  {
    id: 'U_BOT_CI',
    kind: 'user',
    displayName: 'deploy-bot',
    handle: 'deploy-bot',
    subtitle: null,
    isBot: true,
  },
];

export const SAMPLE_DOCTOR_OK: SlackDoctorResult = {
  ok: true,
  envFilePath: '~/.config/slack-mcp/.env',
  envFileExists: true,
  dbOk: true,
  userAuthOk: true,
  socketModeOk: true,
  externalListenerRunning: false,
  userLabel: 'lu',
  team: 'Spacefold HQ',
  missingRequiredScopes: [],
  missingRecommendedScopes: [],
};

export interface MockDeskHarness {
  readonly api: SpacefoldDeskApi;
  readonly emitSshEvent: (event: SshSessionEvent) => void;
  readonly emitSlackEvent: (event: SlackPushEvent) => void;
  readonly emitMobileBridgeEvent: (event: MobileBridgePushEvent) => void;
  readonly emitAgyEvent: (event: AgyPushEvent) => void;
  readonly emitLocalImEvent: (event: LocalImPushEvent) => void;
  readonly emitMaintenanceEvent: (event: MaintenancePushEvent) => void;
  readonly emitVaultEvent: (event: VaultPushEvent) => void;
  readonly getLastSshSessionId: () => string | null;
}

export const SAMPLE_AGY_STATUS: AgyStatus = {
  available: true,
  version: '1.0.0',
  activeCount: 0,
  waitingPermissionCount: 0,
  workspaces: [],
  availableModels: [],
  availableModes: [],
};

export function createMockDeskApi(
  overrides: Partial<SpacefoldDeskApi> = {},
): MockDeskHarness {
  const sshListeners = new Set<(event: SshSessionEvent) => void>();
  const slackListeners = new Set<(event: SlackPushEvent) => void>();
  const mobileBridgeListeners = new Set<(event: MobileBridgePushEvent) => void>();
  const agyListeners = new Set<(event: AgyPushEvent) => void>();
  const localImListeners = new Set<(event: LocalImPushEvent) => void>();
  const maintenanceListeners = new Set<(event: MaintenancePushEvent) => void>();
  const vaultListeners = new Set<(event: VaultPushEvent) => void>();
  const desktopUpdateListeners = new Set<(event: DesktopUpdatePushEvent) => void>();
  const defaultVaultStatus: VaultStatusSnapshot = {
    initialized: false,
    unlocked: false,
    vaultId: null,
    keyEpoch: 0,
    revision: 0,
    entryCount: 0,
    updatedAt: null,
    autoLockSeconds: 300,
    lockAt: null,
    touchIdAvailable: true,
    touchIdEnabled: false,
    biometricSealed: false,
    autoBackup: createDefaultVaultAutoBackupConfig(),
  };
  let mockVaultStatus: VaultStatusSnapshot = { ...defaultVaultStatus };
  let mockVaultGitSync: VaultGitSyncConfig = createDefaultVaultGitSyncConfig();
  const mockVaultEntries: VaultEntryPayload[] = [];
  let localImStatus: LocalImStatus = {
    connected: true,
    enabled: true,
    url: DEFAULT_LOCAL_IM_URL,
    hasToken: false,
    version: '1.0.0',
    latestPts: 0,
    unreadTotal: 0,
    activeRunsCount: 0,
    error: null,
    defaultBackend: 'antigravity',
    defaultModel: 'gemini-4-hydrogen',
    defaultEffort: 'medium',
  };
  let desktopUpdateStatus: DesktopUpdateStatus = {
    currentVersion: '0.1.0',
    currentRuntimeFingerprint: 'a'.repeat(64),
    isPackagedApp: true,
    appBundlePath: '/Applications/Spacefold Desk.app',
    feedUrl: DEFAULT_DESKTOP_UPDATE_FEED_URL,
    customFeedUrl: '',
    phase: 'idle',
    updateAvailable: false,
    selectedMode: null,
    latestVersion: null,
    publishedAt: null,
    releaseNotes: '',
    downloadSizeBytes: null,
    downloadedBytes: 0,
    totalBytes: null,
    percent: null,
    checkedAt: null,
    message: null,
    error: null,
    releasesPageUrl: DEFAULT_DESKTOP_RELEASES_PAGE_URL,
  };
  let lastSshSessionId: string | null = null;
  let mobileDropSeq = 0;

  let currentPrefs: DeskPreferences = { ...SAMPLE_PREFERENCES };
  let currentMacSystem: MacSystemStatus = {
    macName: 'macbook-pro',
    battery: {
      hasBattery: true,
      percent: 82,
      charging: false,
      pluggedIn: true,
      powerSource: 'ac',
      remainingMinutes: null,
    },
    keepAwake: {
      active: false,
      expiresAt: null,
      remainingSec: 0,
      durationMinutes: null,
    },
    updatedAt: Date.now(),
  };

  const defaultListenerState: SlackListenerState = {
    status: 'connected',
    connectedSince: Date.now() - 10_000,
    userLabel: 'lu',
    team: 'Spacefold HQ',
    lastEventAt: Date.now(),
  };

  const api: SpacefoldDeskApi = {
    platform: 'darwin',
    getTailscaleStatus: vi.fn(async () => SAMPLE_TAILSCALE_READY),
    getTailscaleDaemonInfo: vi.fn(async () => SAMPLE_DAEMON_INFO),
    pingTailscalePeer: vi.fn(async (ip: string) => ({
      status: 'ok' as const,
      ip,
      latencyMs: 12,
      direct: true,
      endpoint: '192.168.1.20:41641',
      derpRegion: '',
    })),
    installEmbeddedTailscaleDaemon: vi.fn(async () => ({ ok: true as const })),
    uninstallEmbeddedTailscaleDaemon: vi.fn(async () => ({ ok: true as const })),
    startTailscaleLogin: vi.fn(async () => ({
      ok: true as const,
      authUrl: 'https://login.tailscale.com/a/example',
    })),
    setTailscaleConnected: vi.fn(async () => ({ ok: true as const })),

    getRustDeskStatus: vi.fn(async () => SAMPLE_RUSTDESK_EMBEDDED),
    getRustDeskAccessConfig: vi.fn(
      async (): Promise<RustDeskAccessConfig> => ({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.0/10'],
        configPath: '/Users/demo/Library/Preferences/com.carriez.RustDesk/RustDesk2.toml',
        fileExists: true,
      }),
    ),
    updateRustDeskAccessConfig: vi.fn(async (input: UpdateRustDeskAccessConfigInput) => ({
      ok: true as const,
      config: {
        directServerEnabled: input.directServerEnabled ?? true,
        ipWhitelist: input.ipWhitelist ?? [],
        configPath: '/Users/demo/Library/Preferences/com.carriez.RustDesk/RustDesk2.toml',
        fileExists: true,
      },
      reloaded: true,
    })),
    launchRustDesk: vi.fn(async (ip: string) => ({ ok: true as const, target: ip })),
    installEmbeddedRustDeskHost: vi.fn(async () => ({ ok: true as const })),
    uninstallEmbeddedRustDeskHost: vi.fn(async () => ({ ok: true as const })),
    restartRustDeskHost: vi.fn(async () => ({ ok: true as const })),
    openMacPrivacySettings: vi.fn(async () => ({ ok: true as const })),
    revealRustDeskHostInFinder: vi.fn(async () => ({ ok: true as const })),
    openExternalUrl: vi.fn(async () => ({ ok: true as const })),
    copyToClipboard: vi.fn(async () => ({ ok: true as const })),

    listActiveTunnels: vi.fn(async () => []),
    openPortOrTunnel: vi.fn(async (input) => ({
      ok: true as const,
      url: `http://${input.peerIp}:${input.port}${input.path ?? ''}`,
    })),
    closeTunnel: vi.fn(async () => ({ ok: true as const })),

    startSshSession: vi.fn(async (input) => {
      lastSshSessionId = input.sessionId;
      return { ok: true as const };
    }),
    writeSshInput: vi.fn(async () => ({ ok: true as const })),
    resizeSshSession: vi.fn(async () => ({ ok: true as const })),
    closeSshSession: vi.fn(async () => ({ ok: true as const })),
    onSshEvent: vi.fn((listener: (event: SshSessionEvent) => void) => {
      sshListeners.add(listener);
      return () => {
        sshListeners.delete(listener);
      };
    }),

    getSlackListenerState: vi.fn(async () => defaultListenerState),
    restartSlackListener: vi.fn(async () => ({ ok: true as const })),
    listSlackTodos: vi.fn(async (filter) => ({
      ok: true as const,
      counts: SAMPLE_SLACK_COUNTS,
      status: filter,
      items: [...SAMPLE_SLACK_TODOS],
    })),
    getSlackTodoContext: vi.fn(async () => ({
      ok: true as const,
      mode: 'thread' as const,
      messages: [
        {
          ts: '1733300000.000100',
          time: '16:00',
          senderName: 'Alice',
          text: '@dev 请确认一下今晚发布的数据库迁移窗口',
          isTarget: true,
        },
      ],
    })),
    updateSlackTodoStatus: vi.fn(async () => ({
      ok: true as const,
      counts: SAMPLE_SLACK_COUNTS,
    })),
    fetchSlackFilePreview: vi.fn(async (input) => ({
      ok: true as const,
      dataUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      mimetype: 'image/png',
      name: `preview-${input.fileId}.png`,
      size: 68,
    })),
    batchUpdateSlackTodoStatus: vi.fn(async (input) => ({
      ok: true as const,
      counts: SAMPLE_SLACK_COUNTS,
      updatedCount: input.todoIds.length,
    })),
    listSlackDrafts: vi.fn(async () => ({
      ok: true as const,
      drafts: [],
    })),
    saveSlackDraft: vi.fn(async () => ({ ok: true as const })),
    syncSlackTodos: vi.fn(async () => ({
      ok: true as const,
      counts: SAMPLE_SLACK_COUNTS,
      insertedCount: 1,
    })),
    replySlackTodo: vi.fn(async () => ({
      ok: true as const,
      counts: { ...SAMPLE_SLACK_COUNTS, pending: 1, replied: 1 },
    })),
    reactSlackTodo: vi.fn(async () => ({
      ok: true as const,
      counts: { ...SAMPLE_SLACK_COUNTS, pending: 1, done: 4 },
      message: '已添加表情并标完成',
    })),
    getSlackFrequentReactions: vi.fn(async () => ({
      ok: true as const,
      reactions: CURATED_SLACK_REACTIONS.map((item) => ({
        emoji: item.emoji,
        count: 0,
        source: 'preset' as const,
      })),
      customEmojis: {},
      fromCache: true,
      hasCustomEmojiImages: false,
      scannedItems: 0,
    })),
    listSlackMentionTargets: vi.fn(async (input) => ({
      ok: true as const,
      candidates: [...SAMPLE_SLACK_MENTION_TARGETS],
      userCount: SAMPLE_SLACK_MENTION_TARGETS.filter((c) => c.kind === 'user').length,
      groupCount: SAMPLE_SLACK_MENTION_TARGETS.filter((c) => c.kind === 'usergroup').length,
      refreshed: input?.forceRefresh === true,
    })),
    assistSlackReply: vi.fn(async (input) => ({
      ok: true as const,
      text:
        input.action === 'translate_en'
          ? 'Got it, I will confirm the migration window tonight.'
          : '收到，今晚 22:00 的数据库迁移窗口没问题。',
      model: 'gemini-4-hydrogen-low',
      durationMs: 1200,
    })),
    cancelSlackReplyAssist: vi.fn(async () => ({ ok: true as const })),
    doctorSlackInbox: vi.fn(async () => SAMPLE_DOCTOR_OK),
    pickSlackEnvFile: vi.fn(async () => ({
      canceled: false as const,
      filePath: '~/.config/custom-slack/.env',
    })),
    onSlackEvent: vi.fn((listener: (event: SlackPushEvent) => void) => {
      slackListeners.add(listener);
      return () => {
        slackListeners.delete(listener);
      };
    }),

    getPreferences: vi.fn(async () => currentPrefs),
    getDesktopUpdateStatus: vi.fn(async () => desktopUpdateStatus),
    checkDesktopUpdates: vi.fn(async () => {
      desktopUpdateStatus = {
        ...desktopUpdateStatus,
        phase: 'up_to_date',
        updateAvailable: false,
        latestVersion: desktopUpdateStatus.currentVersion,
        checkedAt: Date.now(),
        message: `当前已是最新版本 v${desktopUpdateStatus.currentVersion}`,
        error: null,
      };
      return desktopUpdateStatus;
    }),
    installDesktopUpdate: vi.fn(async () => ({ ok: true as const })),
    cancelDesktopUpdate: vi.fn(async () => ({ ok: true as const })),
    setDesktopUpdateFeedUrl: vi.fn(async (feedUrl: string) => {
      const clean = feedUrl.trim();
      currentPrefs = { ...currentPrefs, desktopUpdateFeedUrl: clean };
      desktopUpdateStatus = {
        ...desktopUpdateStatus,
        customFeedUrl: clean,
        feedUrl: clean || DEFAULT_DESKTOP_UPDATE_FEED_URL,
      };
      return desktopUpdateStatus;
    }),
    onDesktopUpdateEvent: vi.fn((listener: (event: DesktopUpdatePushEvent) => void) => {
      desktopUpdateListeners.add(listener);
      return () => {
        desktopUpdateListeners.delete(listener);
      };
    }),
    setTheme: vi.fn(async (theme) => {
      currentPrefs = { ...currentPrefs, theme };
      return currentPrefs;
    }),
    setSshFontSize: vi.fn(async (sshFontSize) => {
      currentPrefs = { ...currentPrefs, sshFontSize };
      return currentPrefs;
    }),
    setVaultQuickAccessShortcut: vi.fn(async (vaultQuickAccessShortcut) => {
      currentPrefs = { ...currentPrefs, vaultQuickAccessShortcut: vaultQuickAccessShortcut.trim() };
      return currentPrefs;
    }),
    setSlackEnvPath: vi.fn(async (envPath) => {
      const trimmed = envPath.trim();
      currentPrefs = {
        ...currentPrefs,
        slackEnvPath: trimmed === '~/.config/slack-mcp/.env' ? '' : trimmed,
      };
      return currentPrefs;
    }),
    setSlackSyncHours: vi.fn(async (slackSyncHours) => {
      currentPrefs = { ...currentPrefs, slackSyncHours };
      return currentPrefs;
    }),
    setSlackAgyConfig: vi.fn(async (input) => {
      currentPrefs = {
        ...currentPrefs,
        slackAgyModel: input.model,
        slackAgyEffort: input.effort,
      };
      return currentPrefs;
    }),
    updateSlackSettings: vi.fn(async (patch) => {
      currentPrefs = {
        ...currentPrefs,
        ...patch,
      };
      return currentPrefs;
    }),
    savePeerConfig: vi.fn(async (input) => {
      currentPrefs = {
        ...currentPrefs,
        peerConfigs: {
          ...currentPrefs.peerConfigs,
          [input.peerIp]: { alias: input.alias, sshUser: input.sshUser },
        },
      };
      return currentPrefs;
    }),
    upsertPortPreset: vi.fn(async (preset) => {
      const rest = currentPrefs.portPresets.filter((item) => item.id !== preset.id);
      currentPrefs = { ...currentPrefs, portPresets: [...rest, preset] };
      return currentPrefs;
    }),
    deletePortPreset: vi.fn(async (presetId) => {
      currentPrefs = {
        ...currentPrefs,
        portPresets: currentPrefs.portPresets.filter((item) => item.id !== presetId),
      };
      return currentPrefs;
    }),
    getMobileCompanionStatus: vi.fn(async () => ({
      enabled: currentPrefs.mobileCompanionEnabled,
      running: currentPrefs.mobileCompanionEnabled,
      bindHost: currentPrefs.mobileCompanionEnabled ? '100.64.0.1' : null,
      port: currentPrefs.mobileCompanionPort,
      macName: 'macbook-pro',
      error: null,
      pairedDevices: [],
      activePairing: null,
      connectedClients: 0,
    })),
    setMobileCompanionEnabled: vi.fn(async (enabled: boolean) => {
      currentPrefs = { ...currentPrefs, mobileCompanionEnabled: enabled };
      return {
        enabled,
        running: enabled,
        bindHost: enabled ? '100.64.0.1' : null,
        port: currentPrefs.mobileCompanionPort,
        macName: 'macbook-pro',
        error: null,
        pairedDevices: [],
        activePairing: null,
        connectedClients: 0,
      };
    }),
    createMobilePairingSession: vi.fn(async () => {
      const pairing = {
        code: '482913',
        host: '100.64.0.1',
        port: currentPrefs.mobileCompanionPort,
        macName: 'macbook-pro',
        uri: `spacefold-pair://v1?host=100.64.0.1&port=${currentPrefs.mobileCompanionPort}&code=482913&name=macbook-pro`,
        expiresAt: Date.now() + 300_000,
      };
      return {
        ok: true as const,
        pairing,
        status: {
          enabled: true,
          running: true,
          bindHost: '100.64.0.1',
          port: currentPrefs.mobileCompanionPort,
          macName: 'macbook-pro',
          error: null,
          pairedDevices: [],
          activePairing: pairing,
          connectedClients: 0,
        },
      };
    }),
    revokeMobileDevice: vi.fn(async () => ({
      enabled: currentPrefs.mobileCompanionEnabled,
      running: currentPrefs.mobileCompanionEnabled,
      bindHost: currentPrefs.mobileCompanionEnabled ? '100.64.0.1' : null,
      port: currentPrefs.mobileCompanionPort,
      macName: 'macbook-pro',
      error: null,
      pairedDevices: [],
      activePairing: null,
      connectedClients: 0,
    })),
    revokeAllMobileDevices: vi.fn(async () => ({
      enabled: currentPrefs.mobileCompanionEnabled,
      running: currentPrefs.mobileCompanionEnabled,
      bindHost: currentPrefs.mobileCompanionEnabled ? '100.64.0.1' : null,
      port: currentPrefs.mobileCompanionPort,
      macName: 'macbook-pro',
      error: null,
      pairedDevices: [],
      activePairing: null,
      connectedClients: 0,
    })),
    listMobileDrops: vi.fn(async () => ({
      ok: true as const,
      items: [],
    })),
    sendMobileDropText: vi.fn(async (input: MobileDropSendTextInput) => {
      mobileDropSeq += 1;
      const item: MobileDropItem = {
        id: `drop-text-${mobileDropSeq}`,
        direction: 'mac_to_mobile',
        kind: input.kind ?? 'text',
        title: input.title ?? input.text.slice(0, 48),
        text: input.text,
        createdAt: Date.now(),
      };
      return { ok: true as const, item };
    }),
    sendMobileDropClipboard: vi.fn(async () => {
      mobileDropSeq += 1;
      const item: MobileDropItem = {
        id: `drop-clip-${mobileDropSeq}`,
        direction: 'mac_to_mobile',
        kind: 'text',
        title: 'Clipboard text',
        text: 'Clipboard text',
        createdAt: Date.now(),
      };
      return { ok: true as const, item };
    }),
    sendMobileDropFiles: vi.fn(async (input: MobileDropSendFilesInput) => {
      const items: MobileDropItem[] = input.filePaths.map((filePath: string) => {
        mobileDropSeq += 1;
        const fileName = filePath.split('/').pop() ?? 'file.bin';
        return {
          id: `drop-file-${mobileDropSeq}`,
          direction: 'mac_to_mobile',
          kind: 'file',
          title: fileName,
          fileName,
          size: 1024,
          savedPath: filePath,
          createdAt: Date.now(),
        };
      });
      return { ok: true as const, items, failed: [] };
    }),
    pickAndSendMobileDropFiles: vi.fn(async () => ({
      ok: false as const,
      canceled: true,
      message: '已取消选择',
    })),
    deleteMobileDrop: vi.fn(async () => ({
      ok: true as const,
      message: '已删除',
    })),
    revealMobileDropFile: vi.fn(async () => ({
      ok: true as const,
      message: '已在 Finder 中显示',
    })),
    getMacSystemStatus: vi.fn(async () => ({
      ok: true as const,
      ...currentMacSystem,
      updatedAt: Date.now(),
    })),
    setMacKeepAwake: vi.fn(async (input: MacKeepAwakeInput) => {
      const now = Date.now();
      const durationMinutes = input.enabled
        ? (input.durationMinutes ?? DEFAULT_KEEP_AWAKE_MINUTES)
        : null;
      currentMacSystem = {
        ...currentMacSystem,
        keepAwake: input.enabled
          ? {
              active: true,
              expiresAt: now + (durationMinutes ?? DEFAULT_KEEP_AWAKE_MINUTES) * 60_000,
              remainingSec: (durationMinutes ?? DEFAULT_KEEP_AWAKE_MINUTES) * 60,
              durationMinutes,
            }
          : {
              active: false,
              expiresAt: null,
              remainingSec: 0,
              durationMinutes: null,
            },
        updatedAt: now,
      };
      return {
        ok: true as const,
        ...currentMacSystem,
      };
    }),
    wakeMacDisplay: vi.fn(async () => ({ ok: true as const })),
    getPathForDroppedFile: vi.fn((file: File) => (file.name ? `/tmp/${file.name}` : null)),
    onMobileBridgeEvent: vi.fn((listener: (event: MobileBridgePushEvent) => void) => {
      mobileBridgeListeners.add(listener);
      return () => {
        mobileBridgeListeners.delete(listener);
      };
    }),
    getAgyStatus: vi.fn(async (): Promise<AgyStatus> => ({ ...SAMPLE_AGY_STATUS })),
    listAgySessions: vi.fn(async (): Promise<AgySessionSummary[]> => []),
    cancelAgySession: vi.fn(async (_sessionId: string) => ({ ok: true as const })),
    respondAgyPermission: vi.fn(async (_input: AgyRespondPermissionIpcInput) => ({
      ok: true as const,
    })),
    onAgyEvent: vi.fn((listener: (event: AgyPushEvent) => void) => {
      agyListeners.add(listener);
      return () => {
        agyListeners.delete(listener);
      };
    }),
    im: {
      getStatus: vi.fn(async () => ({ ...localImStatus })),
      reconnect: vi.fn(async () => ({ ...localImStatus })),
      updateConfig: vi.fn(async (input) => {
        localImStatus = {
          ...localImStatus,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.url !== undefined ? { url: input.url } : {}),
          ...(input.token !== undefined
            ? { hasToken: Boolean(input.token && input.token.trim().length > 0) }
            : {}),
        };
        return { ok: true as const, status: { ...localImStatus } };
      }),
      getServiceStatus: vi.fn(async () => ({
        projectPath: '',
        projectValid: false,
        projectError: '尚未选择 local-im-agent 项目目录',
        state: 'idle' as const,
        managedByDesk: false,
        externalRunning: localImStatus.connected,
        pid: null,
        startedAt: null,
        nodePath: null,
        hasDistBuild: false,
        logPath: null,
        lastError: null,
      })),
      pickProjectDir: vi.fn(async () => ({ canceled: true as const })),
      setProjectDir: vi.fn(async (projectPath: string) => ({
        ok: true as const,
        service: {
          projectPath,
          projectValid: projectPath.trim().length > 0,
          projectError: projectPath.trim().length > 0 ? null : '尚未选择 local-im-agent 项目目录',
          state: 'idle' as const,
          managedByDesk: false,
          externalRunning: false,
          pid: null,
          startedAt: null,
          nodePath: null,
          hasDistBuild: true,
          logPath: null,
          lastError: null,
        },
      })),
      startService: vi.fn(async () => ({
        ok: true as const,
        service: {
          projectPath: '/workspace/local-im-agent',
          projectValid: true,
          projectError: null,
          state: 'running' as const,
          managedByDesk: true,
          externalRunning: false,
          pid: 4242,
          startedAt: Date.now(),
          nodePath: '/opt/homebrew/bin/node',
          hasDistBuild: true,
          logPath: '/workspace/local-im-agent/.agent-runs/desk-launched.log',
          lastError: null,
        },
      })),
      stopService: vi.fn(async () => ({
        ok: true as const,
        service: {
          projectPath: '/workspace/local-im-agent',
          projectValid: true,
          projectError: null,
          state: 'idle' as const,
          managedByDesk: false,
          externalRunning: false,
          pid: null,
          startedAt: null,
          nodePath: '/opt/homebrew/bin/node',
          hasDistBuild: true,
          logPath: '/workspace/local-im-agent/.agent-runs/desk-launched.log',
          lastError: null,
        },
      })),
      restartService: vi.fn(async () => ({
        ok: true as const,
        service: {
          projectPath: '/workspace/local-im-agent',
          projectValid: true,
          projectError: null,
          state: 'running' as const,
          managedByDesk: true,
          externalRunning: false,
          pid: 4243,
          startedAt: Date.now(),
          nodePath: '/opt/homebrew/bin/node',
          hasDistBuild: true,
          logPath: '/workspace/local-im-agent/.agent-runs/desk-launched.log',
          lastError: null,
        },
      })),
      getServiceLogs: vi.fn(async () => ({ ok: true as const, logPath: null, lines: [] })),
      sync: vi.fn(async () => ({
        ok: true as const,
        latestPts: localImStatus.latestPts,
        fullResyncRequired: false,
        events: [],
      })),
      listChats: vi.fn(async () => ({
        ok: true as const,
        latestPts: localImStatus.latestPts,
        chats: [],
      })),
      createChat: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      patchChat: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      deleteChat: vi.fn(async () => ({ ok: true as const, pts: 1 })),
      listTopics: vi.fn(async () => ({ ok: true as const, topics: [] })),
      createTopic: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      patchTopic: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      getSession: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      getMessages: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      sendMessage: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      sendAction: vi.fn(async () => ({ ok: true as const })),
      markRead: vi.fn(async () => ({ ok: true as const, unreadCount: 0, pts: 1 })),
      saveDraft: vi.fn(async () => ({ ok: true as const, pts: 1 })),
      uploadAttachment: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      pickAndUploadAttachments: vi.fn(async () => ({ canceled: true as const })),
      getAttachmentData: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      search: vi.fn(async () => ({ ok: true as const, results: [] })),
      getChannelFeed: vi.fn(async (input: { channelId: string }) => {
        switch (input.channelId) {
          case 'channel:alerts':
            return {
              ok: true as const,
              feed: {
                kind: 'alerts' as const,
                channelId: 'channel:alerts' as const,
                available: true,
                unackedCount: 0,
                alerts: [],
                rules: [],
              },
            };
          case 'channel:briefing':
            return {
              ok: true as const,
              feed: {
                kind: 'briefing' as const,
                channelId: 'channel:briefing' as const,
                available: true,
                profiles: [],
                briefings: [],
                todayTodos: [],
                todayEvents: [],
              },
            };
          case 'channel:cron':
            return {
              ok: true as const,
              feed: {
                kind: 'cron' as const,
                channelId: 'channel:cron' as const,
                available: true,
                jobs: [],
                runs: [],
              },
            };
          default:
            return {
              ok: true as const,
              feed: {
                kind: 'intel' as const,
                channelId: 'channel:intel' as const,
                available: true,
                topics: [],
                items: [],
                stats: null,
              },
            };
        }
      }),
      runChannelAction: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      readLocalFilePreview: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      revealLocalFile: vi.fn(async () => ({ ok: true as const })),
      onEvent: vi.fn((listener: (event: LocalImPushEvent) => void) => {
        localImListeners.add(listener);
        return () => {
          localImListeners.delete(listener);
        };
      }),
    },
    maintenance: {
      getSnapshot: vi.fn(async () => ({
        ok: true as const,
        todayDate: '2026-12-09',
        projects: [],
        selectedProjectId: null,
        items: [],
        todayItems: [],
        carryoverItems: [],
        backlogPreview: [],
        syncActiveProjectIds: [],
        hasLinearApiKey: false,
      })),
      listProjects: vi.fn(async () => []),
      createProject: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      updateProject: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      deleteProject: vi.fn(async () => ({ ok: true as const })),
      pickRepoDir: vi.fn(async () => ({ canceled: true as const })),
      importJsonFile: vi.fn(async () => ({
        ok: false as const,
        canceled: true,
        message: '已取消导入',
      })),
      importJsonText: vi.fn(async (input) => ({
        ok: true as const,
        projectId: input.projectId,
        added: 0,
        updated: 0,
        skipped: 0,
        dryRun: input.dryRun === true,
        skippedItems: [],
        previewItems: [],
      })),
      exportJson: vi.fn(async (input) => ({
        ok: true as const,
        projectId: input.projectId,
        json: '{\n  "version": 1,\n  "items": []\n}\n',
        itemCount: 0,
      })),
      createItem: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      patchItem: vi.fn(async () => ({ ok: false as const, message: 'not mocked' })),
      batchPatchItems: vi.fn(async (input) => ({
        ok: true as const,
        updatedCount: input.itemIds.length,
        items: [],
      })),
      deleteItem: vi.fn(async () => ({ ok: true as const })),
      reorderToday: vi.fn(async () => ({ ok: true as const })),
      carryoverItems: vi.fn(async () => ({ ok: true as const, affectedCount: 0 })),
      getStandupText: vi.fn(async (input) => ({
        ok: true as const,
        format: input?.format ?? ('compact' as const),
        text: '2026-12-09 今日暂无安排任务',
        itemCount: 0,
      })),
      triggerSync: vi.fn(async () => ({
        ok: true as const,
        started: true,
        message: '已启动增量同步',
      })),
      cancelSync: vi.fn(async () => ({ ok: true as const })),
      listSyncRuns: vi.fn(async () => ({ ok: true as const, runs: [] })),
      getSyncProgress: vi.fn(async () => ({ ok: true as const, progress: null })),
      getOpenApiStatus: vi.fn(async () => ({
        ok: true as const,
        status: {
          enabled: true,
          running: true,
          host: '127.0.0.1',
          port: 19489,
          baseUrl: 'http://127.0.0.1:19489',
          mcpUrl: 'http://127.0.0.1:19489/mcp',
          token: 'sfm_mock_token_1234567890abcdef',
          tokenMasked: 'sfm_mo••••••cdef',
          discoveryFilePath: '~/.config/spacefold-desk/maintenance-api.json',
          mcpBridgeScriptPath: '/Applications/Spacefold Desk.app/Contents/Resources/scripts/maintenance-mcp-bridge.mjs',
          nodeExecutablePath: '/usr/local/bin/node',
          antigravityMcpConfigPath: '~/.gemini/config/mcp_config.json',
          antigravityMcpState: 'not_installed' as const,
          antigravityMcpError: null,
          error: null,
        },
      })),
      setOpenApiEnabled: vi.fn(async (input) => ({
        ok: true as const,
        status: {
          enabled: input.enabled,
          running: input.enabled,
          host: '127.0.0.1',
          port: 19489,
          baseUrl: input.enabled ? 'http://127.0.0.1:19489' : null,
          mcpUrl: input.enabled ? 'http://127.0.0.1:19489/mcp' : null,
          token: 'sfm_mock_token_1234567890abcdef',
          tokenMasked: 'sfm_mo••••••cdef',
          discoveryFilePath: '~/.config/spacefold-desk/maintenance-api.json',
          mcpBridgeScriptPath: '/Applications/Spacefold Desk.app/Contents/Resources/scripts/maintenance-mcp-bridge.mjs',
          nodeExecutablePath: '/usr/local/bin/node',
          antigravityMcpConfigPath: '~/.gemini/config/mcp_config.json',
          antigravityMcpState: 'not_installed' as const,
          antigravityMcpError: null,
          error: null,
        },
      })),
      rotateOpenApiToken: vi.fn(async () => ({
        ok: true as const,
        status: {
          enabled: true,
          running: true,
          host: '127.0.0.1',
          port: 19489,
          baseUrl: 'http://127.0.0.1:19489',
          mcpUrl: 'http://127.0.0.1:19489/mcp',
          token: 'sfm_rotated_token_9876543210fedcba',
          tokenMasked: 'sfm_ro••••••dcba',
          discoveryFilePath: '~/.config/spacefold-desk/maintenance-api.json',
          mcpBridgeScriptPath: '/Applications/Spacefold Desk.app/Contents/Resources/scripts/maintenance-mcp-bridge.mjs',
          nodeExecutablePath: '/usr/local/bin/node',
          antigravityMcpConfigPath: '~/.gemini/config/mcp_config.json',
          antigravityMcpState: 'not_installed' as const,
          antigravityMcpError: null,
          error: null,
        },
      })),
      syncAntigravityMcp: vi.fn(async (input) => ({
        ok: true as const,
        status: {
          enabled: true,
          running: true,
          host: '127.0.0.1',
          port: 19489,
          baseUrl: 'http://127.0.0.1:19489',
          mcpUrl: 'http://127.0.0.1:19489/mcp',
          token: 'sfm_mock_token_1234567890abcdef',
          tokenMasked: 'sfm_mo••••••cdef',
          discoveryFilePath: '~/.config/spacefold-desk/maintenance-api.json',
          mcpBridgeScriptPath: '/Applications/Spacefold Desk.app/Contents/Resources/scripts/maintenance-mcp-bridge.mjs',
          nodeExecutablePath: '/usr/local/bin/node',
          antigravityMcpConfigPath: '~/.gemini/config/mcp_config.json',
          antigravityMcpState:
            input.action === 'install' ? ('installed' as const) : ('not_installed' as const),
          antigravityMcpError: null,
          error: null,
        },
      })),
      getLinearKeyStatus: vi.fn(async () => ({
        ok: true as const,
        hasLinearApiKey: false,
        status: {
          connected: false,
          mode: 'none' as const,
          accountLabel: null,
          workspaceName: null,
          expiresAt: null,
          pendingOAuth: false,
        },
      })),
      setLinearKey: vi.fn(async (input) => {
        const connected = Boolean(input.apiKey && input.apiKey.trim().length > 0);
        return {
          ok: true as const,
          hasLinearApiKey: connected,
          status: {
            connected,
            mode: connected ? ('api_key' as const) : ('none' as const),
            accountLabel: connected ? 'Personal API Key' : null,
            workspaceName: null,
            expiresAt: null,
            pendingOAuth: false,
          },
        };
      }),
      getLinearAuthStatus: vi.fn(async () => ({
        ok: true as const,
        status: {
          connected: false,
          mode: 'none' as const,
          accountLabel: null,
          workspaceName: null,
          expiresAt: null,
          pendingOAuth: false,
        },
      })),
      startLinearOAuth: vi.fn(async () => ({
        ok: true as const,
        status: {
          connected: true,
          mode: 'oauth' as const,
          accountLabel: 'Demo Engineer',
          workspaceName: 'Acme Workspace',
          expiresAt: null,
          pendingOAuth: false,
        },
        teams: [{ id: 'team-1', key: 'ENG', name: 'Engineering' }],
      })),
      cancelLinearOAuth: vi.fn(async () => ({ ok: true as const })),
      disconnectLinear: vi.fn(async () => ({
        ok: true as const,
        status: {
          connected: false,
          mode: 'none' as const,
          accountLabel: null,
          workspaceName: null,
          expiresAt: null,
          pendingOAuth: false,
        },
      })),
      listLinearTeams: vi.fn(async () => ({
        ok: true as const,
        teams: [],
      })),
      openRepoFile: vi.fn(async () => ({ ok: true as const })),
      handoffToAcp: vi.fn(async () => ({
        ok: true as const,
        sessionId: 'acp-mock-1',
        promptSent: true,
      })),
      onEvent: vi.fn((listener: (event: MaintenancePushEvent) => void) => {
        maintenanceListeners.add(listener);
        return () => {
          maintenanceListeners.delete(listener);
        };
      }),
    },
    vault: {
      getStatus: vi.fn(async () => ({ ...mockVaultStatus })),
      createVault: vi.fn(async (input) => {
        const nowMs = Date.now();
        mockVaultStatus = {
          ...mockVaultStatus,
          initialized: true,
          unlocked: true,
          vaultId: 'vault-mock-1',
          keyEpoch: 1,
          revision: 1,
          entryCount: 0,
          updatedAt: nowMs,
          lockAt: nowMs + 300_000,
          touchIdEnabled: Boolean(input.enableTouchId && mockVaultStatus.touchIdAvailable),
          biometricSealed: Boolean(input.enableTouchId && mockVaultStatus.touchIdAvailable),
        };
        return { ok: true as const, status: { ...mockVaultStatus } };
      }),
      unlockWithPassword: vi.fn(async () => {
        const nowMs = Date.now();
        mockVaultStatus = {
          ...mockVaultStatus,
          unlocked: true,
          lockAt: nowMs + 300_000,
        };
        return { ok: true as const, status: { ...mockVaultStatus } };
      }),
      unlockWithTouchId: vi.fn(async () => {
        const nowMs = Date.now();
        mockVaultStatus = {
          ...mockVaultStatus,
          unlocked: true,
          lockAt: nowMs + 300_000,
        };
        return { ok: true as const, status: { ...mockVaultStatus } };
      }),
      lock: vi.fn(async () => {
        mockVaultStatus = { ...mockVaultStatus, unlocked: false, lockAt: null };
        return { ...mockVaultStatus };
      }),
      setTouchIdEnabled: vi.fn(async (enabled) => {
        mockVaultStatus = {
          ...mockVaultStatus,
          touchIdEnabled: enabled && mockVaultStatus.touchIdAvailable,
          biometricSealed: enabled && mockVaultStatus.touchIdAvailable,
        };
        return { ok: true as const, status: { ...mockVaultStatus } };
      }),
      listEntries: vi.fn(async () => ({
        ok: true as const,
        entries: [...mockVaultEntries],
        status: { ...mockVaultStatus },
      })),
      upsertEntry: vi.fn(async (input) => {
        const nowMs = Date.now();
        const entry: VaultEntryPayload = {
          id: input.id ?? `entry-${mockVaultEntries.length + 1}`,
          title: input.title,
          category: input.category ?? 'general',
          username: input.username ?? '',
          password: input.password,
          peerIds: input.peerIds ?? [],
          peerHosts: input.peerHosts ?? [],
          urls: input.urls ?? [],
          appPackages: input.appPackages ?? [],
          totp: input.totp
            ? {
                secret: input.totp.secret.replace(/[\s-]+/g, '').toUpperCase().replace(/=+$/, ''),
                issuer: input.totp.issuer ?? '',
                account: input.totp.account ?? '',
                digits: input.totp.digits ?? 6,
                period: input.totp.period ?? 30,
                algorithm: input.totp.algorithm ?? 'SHA1',
              }
            : null,
          customFields: (input.customFields ?? []).map((field: VaultCustomFieldInput) => ({
            label: field.label,
            value: field.value,
            hidden: field.hidden ?? false,
          })),
          tags: input.tags ?? [],
          favorite: input.favorite ?? false,
          notes: input.notes ?? '',
          autoSubmit: input.autoSubmit ?? true,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        const idx = mockVaultEntries.findIndex((item) => item.id === entry.id);
        if (idx >= 0) {
          mockVaultEntries[idx] = entry;
        } else {
          mockVaultEntries.unshift(entry);
        }
        mockVaultStatus = {
          ...mockVaultStatus,
          revision: mockVaultStatus.revision + 1,
          entryCount: mockVaultEntries.length,
          updatedAt: nowMs,
        };
        return { ok: true as const, entry, status: { ...mockVaultStatus } };
      }),
      deleteEntry: vi.fn(async (entryId) => {
        const idx = mockVaultEntries.findIndex((item) => item.id === entryId);
        if (idx >= 0) {
          mockVaultEntries.splice(idx, 1);
        }
        mockVaultStatus = {
          ...mockVaultStatus,
          revision: mockVaultStatus.revision + 1,
          entryCount: mockVaultEntries.length,
          updatedAt: Date.now(),
        };
        return { ok: true as const, id: entryId, status: { ...mockVaultStatus } };
      }),
      changeMasterPassword: vi.fn(async () => {
        mockVaultStatus = {
          ...mockVaultStatus,
          keyEpoch: mockVaultStatus.keyEpoch + 1,
          revision: mockVaultStatus.revision + 1,
          updatedAt: Date.now(),
        };
        return { ok: true as const, status: { ...mockVaultStatus } };
      }),
      copySecret: vi.fn(async () => ({
        ok: true as const,
        clearAfterMs: 30_000,
      })),
      exportEncryptedFile: vi.fn(async () => ({
        ok: true as const,
        filePath: '/tmp/spacefold-vault.sfvault',
        entryCount: mockVaultEntries.length,
      })),
      importEncryptedFile: vi.fn(async () => ({
        ok: false as const,
        canceled: true,
        message: '已取消导入',
      })),
      pickBackupDir: vi.fn(async () => ({
        canceled: false as const,
        dirPath: '/Users/demo/Library/Mobile Documents/com~apple~CloudDocs/SpacefoldVault',
      })),
      updateBackupConfig: vi.fn(async (input) => {
        mockVaultStatus = {
          ...mockVaultStatus,
          autoBackup: {
            ...mockVaultStatus.autoBackup,
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            ...(input.dirPath !== undefined ? { dirPath: input.dirPath } : {}),
            ...(input.maxSnapshots !== undefined ? { maxSnapshots: input.maxSnapshots } : {}),
          },
        };
        return { ok: true as const, status: { ...mockVaultStatus } };
      }),
      runBackupNow: vi.fn(async () => {
        const nowMs = Date.now();
        const dir = mockVaultStatus.autoBackup.dirPath ?? '/tmp/vault-backup';
        mockVaultStatus = {
          ...mockVaultStatus,
          autoBackup: {
            ...mockVaultStatus.autoBackup,
            lastBackupAt: nowMs,
            lastBackupError: null,
          },
        };
        return {
          ok: true as const,
          latestPath: `${dir}/spacefold-vault-latest.sfvault`,
          snapshotPath: `${dir}/spacefold-vault-20261222-120000-r${mockVaultStatus.revision}.sfvault`,
          status: { ...mockVaultStatus },
        };
      }),
      getGitSyncStatus: vi.fn(async () => ({ ...mockVaultGitSync })),
      updateGitSyncConfig: vi.fn(async (input) => {
        mockVaultGitSync = {
          ...mockVaultGitSync,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.remoteUrl !== undefined ? { remoteUrl: input.remoteUrl } : {}),
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.fileName !== undefined ? { fileName: input.fileName } : {}),
          ...(input.autoSync !== undefined ? { autoSync: input.autoSync } : {}),
          ...(input.pollIntervalMinutes !== undefined
            ? { pollIntervalMinutes: input.pollIntervalMinutes }
            : {}),
        };
        return { ok: true as const, gitSync: { ...mockVaultGitSync } };
      }),
      testGitSyncRemote: vi.fn(async (input) => ({
        ok: true as const,
        remoteReachable: true as const,
        branchExists: true,
        headSha: 'abc1234def56789012345678901234567890abcd',
        message: `连接成功，已检测到远端分支 ${input.branch ?? 'main'}（abc1234）`,
      })),
      runGitSyncNow: vi.fn(async (input) => {
        const mode = input?.mode ?? 'sync';
        const sha = 'abc1234def56789012345678901234567890abcd';
        mockVaultGitSync = {
          ...mockVaultGitSync,
          lastSyncAt: Date.now(),
          lastPushCommit: sha,
          lastSyncState: 'synced',
          lastSyncError: null,
          conflictKind: null,
          conflictRemoteVaultId: null,
          conflictRemoteKeyEpoch: null,
        };
        return {
          ok: true as const,
          pulled: mode !== 'replace_remote',
          pushed: mode !== 'adopt_remote',
          merged: mode !== 'replace_remote',
          replaced: mode !== 'sync',
          commitSha: sha,
          gitSync: { ...mockVaultGitSync },
          status: { ...mockVaultStatus },
          message: '已完成私有 Git 双向加密同步',
        };
      }),
      hideQuickAccess: vi.fn(async () => undefined),
      openMainFromQuickAccess: vi.fn(async () => undefined),
      onEvent: vi.fn((listener: (event: VaultPushEvent) => void) => {
        vaultListeners.add(listener);
        return () => {
          vaultListeners.delete(listener);
        };
      }),
    },
    ...overrides,
  };

  return {
    api,
    emitSshEvent: (event) => {
      for (const listener of sshListeners) {
        listener(event);
      }
    },
    emitSlackEvent: (event) => {
      for (const listener of slackListeners) {
        listener(event);
      }
    },
    emitMobileBridgeEvent: (event) => {
      for (const listener of mobileBridgeListeners) {
        listener(event);
      }
    },
    emitAgyEvent: (event) => {
      for (const listener of agyListeners) {
        listener(event);
      }
    },
    emitLocalImEvent: (event) => {
      for (const listener of localImListeners) {
        listener(event);
      }
    },
    emitMaintenanceEvent: (event) => {
      for (const listener of maintenanceListeners) {
        listener(event);
      }
    },
    emitVaultEvent: (event) => {
      for (const listener of vaultListeners) {
        listener(event);
      }
    },
    getLastSshSessionId: () => lastSshSessionId,
  };
}
