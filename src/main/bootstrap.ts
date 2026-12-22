import { createHash } from 'node:crypto';
import {
  app,
  clipboard,
  dialog,
  globalShortcut,
  nativeImage,
  powerSaveBlocker,
  protocol,
  safeStorage,
  shell,
  systemPreferences,
} from 'electron';
import { IPC_CHANNELS } from '../shared/ipc-channels';
import {
  DEFAULT_SEND_CLIPBOARD_SHORTCUT,
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  DEFAULT_SLACK_SYNC_HOURS,
  DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT,
  createEmptySlackCounts,
  type AgyEffortLevel,
  type DeskPreferences,
  type MaintenancePushEvent,
  type MobileDropBatchSendResult,
  type SlackAgyConfigInput,
  type SlackPreferencesPatch,
  type SlackPushEvent,
  type SlackSyncHours,
  type SlackTodoCounts,
} from '../shared/types';
import { AgyAcpBridgeService } from './services/agy-acp-bridge';
import { AgyAssistService } from './services/agy-assist';
import { AgyDesktopHistoryService } from './services/agy-desktop-history';
import { DesktopUpdateService } from './services/desktop-updater';
import {
  createLocalImMediaProtocolHandler,
  LOCAL_IM_MEDIA_PROTOCOL_SCHEME,
  LocalImBridgeService,
} from './services/local-im-bridge';
import { LocalImLauncherService } from './services/local-im-launcher';
import { MacPowerControl } from './services/mac-power-control';
import { MacWindowControl } from './services/mac-window-control';
import {
  LinearOAuthService,
  MaintenanceOpenApiServer,
  MaintenanceSecretStore,
  MaintenanceStore,
  MaintenanceSyncService,
  defaultMaintenanceDbPath,
  resolveMaintenanceMcpBridgeScriptPath,
} from './services/maintenance';
import {
  isTailnetIpv4,
  MobileCompanionServer,
  type BridgeClipboardAdapter,
  type MobileCompanionSlackPreferences,
} from './services/mobile-companion';
import { MobileDropStore, defaultMobileDropStorageDir } from './services/mobile-drop-store';
import { PasswordVaultService } from './services/password-vault';
import { PreferencesStore } from './services/preferences';
import { resolveResourceSubdir } from './services/resource-paths';
import { RustDeskService } from './services/rustdesk';
import { resolvePtyHelperPath, SshPtyManager, TunnelManager } from './services/ssh-pty';
import { TailscaleService } from './services/tailscale';
import { VaultGitSyncService } from './services/vault-git-sync';
import { loadSlackEnv, redactSlackTokens, type SlackEnvConfig } from './slack/env';
import { SlackInboxService } from './slack/inbox-service';
import { SlackSocketListener } from './slack/listener';
import { SlackInboxStore } from './slack/store';
import { isWithinDndWindow, type WindowTrayController } from './window-tray';

const CLIPBOARD_SAMPLE_FULL_LIMIT = 24 * 1024;
const CLIPBOARD_SAMPLE_CHUNK_SIZE = 8 * 1024;

function hashSampledBuffer(buf: Buffer): string {
  const hash = createHash('sha256');
  hash.update(String(buf.length));
  hash.update('\0');
  if (buf.length <= CLIPBOARD_SAMPLE_FULL_LIMIT) {
    hash.update(buf);
  } else {
    const mid = Math.floor(buf.length / 2) - CLIPBOARD_SAMPLE_CHUNK_SIZE / 2;
    hash.update(buf.subarray(0, CLIPBOARD_SAMPLE_CHUNK_SIZE));
    hash.update(buf.subarray(mid, mid + CLIPBOARD_SAMPLE_CHUNK_SIZE));
    hash.update(buf.subarray(buf.length - CLIPBOARD_SAMPLE_CHUNK_SIZE));
  }
  return hash.digest('hex');
}

function hashSampledText(text: string): string {
  const hash = createHash('sha256');
  hash.update(String(text.length));
  hash.update('\0');
  if (text.length <= CLIPBOARD_SAMPLE_FULL_LIMIT) {
    hash.update(text);
  } else {
    const mid = Math.floor(text.length / 2) - CLIPBOARD_SAMPLE_CHUNK_SIZE / 2;
    hash.update(text.slice(0, CLIPBOARD_SAMPLE_CHUNK_SIZE));
    hash.update(text.slice(mid, mid + CLIPBOARD_SAMPLE_CHUNK_SIZE));
    hash.update(text.slice(text.length - CLIPBOARD_SAMPLE_CHUNK_SIZE));
  }
  return hash.digest('hex');
}

function createElectronClipboardAdapter(): BridgeClipboardAdapter {
  return {
    getChangeToken: () => {
      const text = clipboard.readText();
      if (text.length > 0) {
        return `t:${text.length}:${hashSampledText(text)}`;
      }
      const formats = clipboard.availableFormats();
      const hasImageFormat = formats.some((fmt) => fmt.toLowerCase().startsWith('image/'));
      if (!hasImageFormat) {
        return 'empty';
      }
      // Cheap pasteboard raw-buffer probe avoids calling nativeImage.toPNG() every 1s
      if (typeof clipboard.readBuffer === 'function') {
        const rawPng = clipboard.readBuffer('public.png');
        if (rawPng.length > 0) {
          return `png:${hashSampledBuffer(rawPng)}`;
        }
        const rawTiff = clipboard.readBuffer('public.tiff');
        if (rawTiff.length > 0) {
          return `tiff:${hashSampledBuffer(rawTiff)}`;
        }
      }
      return null;
    },
    readText: () => clipboard.readText(),
    writeText: (text: string) => {
      clipboard.writeText(text);
    },
    readImage: () => {
      const formats = clipboard.availableFormats();
      const hasImageFormat = formats.some((fmt) => fmt.toLowerCase().startsWith('image/'));
      if (!hasImageFormat) {
        return null;
      }
      // Reuse raw public.png bytes directly when already PNG-encoded on macOS pasteboard
      if (typeof clipboard.readBuffer === 'function') {
        const rawPng = clipboard.readBuffer('public.png');
        if (
          rawPng.length >= 8 &&
          rawPng[0] === 0x89 &&
          rawPng[1] === 0x50 &&
          rawPng[2] === 0x4e &&
          rawPng[3] === 0x47
        ) {
          const decoded = nativeImage.createFromBuffer(rawPng);
          if (!decoded.isEmpty()) {
            const size = decoded.getSize();
            if (size.width > 0 && size.height > 0) {
              return {
                pngBytes: rawPng,
                width: size.width,
                height: size.height,
              };
            }
          }
        }
      }
      const img = clipboard.readImage();
      if (img.isEmpty()) {
        return null;
      }
      const size = img.getSize();
      const pngBytes = img.toPNG();
      if (pngBytes.length === 0 || size.width <= 0 || size.height <= 0) {
        return null;
      }
      return {
        pngBytes,
        width: size.width,
        height: size.height,
      };
    },
    writeImage: (rawBytes: Buffer) => {
      const img = nativeImage.createFromBuffer(rawBytes);
      if (img.isEmpty()) {
        return {
          ok: false,
          message: '无法解析图片数据，请确认格式为 PNG / JPEG / WebP 且文件未损坏',
        };
      }
      const size = img.getSize();
      if (size.width <= 0 || size.height <= 0) {
        return {
          ok: false,
          message: '图片尺寸无效',
        };
      }
      clipboard.writeImage(img);
      return {
        ok: true,
        width: size.width,
        height: size.height,
      };
    },
  };
}

export interface MainServiceContainerOptions {
  readonly appRoot: string;
  readonly resourcesPath: string | undefined;
  readonly userDataPath: string;
  readonly windowTray: WindowTrayController;
}

/**
 * Central service container replacing module-level mutable globals in Electron main process.
 * Manages service lifecycles, Slack runtime reconciliation, and clean shutdown.
 */
export class MainServiceContainer {
  readonly preferencesStore: PreferencesStore;
  readonly windowTray: WindowTrayController;
  readonly slackInboxService: SlackInboxService;

  tailscaleService: TailscaleService | null = null;
  rustDeskService: RustDeskService | null = null;
  sshPtyManager: SshPtyManager | null = null;
  tunnelManager: TunnelManager | null = null;
  slackStore: SlackInboxStore | null = null;
  slackListener: SlackSocketListener | null = null;
  agyAssistService: AgyAssistService | null = null;
  agyDesktopHistory: AgyDesktopHistoryService | null = null;
  agyAcpBridge: AgyAcpBridgeService | null = null;
  macPowerControl: MacPowerControl | null = null;
  mobileCompanionServer: MobileCompanionServer | null = null;
  desktopUpdateService: DesktopUpdateService | null = null;
  localImBridge: LocalImBridgeService | null = null;
  localImLauncher: LocalImLauncherService | null = null;
  maintenanceStore: MaintenanceStore | null = null;
  maintenanceSecretStore: MaintenanceSecretStore | null = null;
  maintenanceLinearOAuth: LinearOAuthService | null = null;
  maintenanceSyncService: MaintenanceSyncService | null = null;
  maintenanceOpenApiServer: MaintenanceOpenApiServer | null = null;
  passwordVault: PasswordVaultService | null = null;
  vaultGitSync: VaultGitSyncService | null = null;

  configuredSlackEnvPath = '';
  configuredSlackSyncHours: SlackSyncHours = DEFAULT_SLACK_SYNC_HOURS;
  configuredSlackAgyModel: string = DEFAULT_SLACK_AGY_MODEL;
  configuredSlackAgyEffort: AgyEffortLevel = DEFAULT_SLACK_AGY_EFFORT;
  configuredSlackAgyStylePrompt = '';
  configuredSlackMutedChannelIds: string[] = [];
  configuredSlackMutedChannelNames: Record<string, string> = {};
  configuredSlackMutedBotIds: string[] = [];
  configuredSlackAllowedBotIds: string[] = [];
  configuredSlackNotifyDmOnly = false;
  configuredSlackDndStart = '';
  configuredSlackDndEnd = '';

  private localImMediaProtocolRegistered = false;
  private disposed = false;
  private currentSlackDbPath: string | null = null;
  private slackReconcileQueue: Promise<void> = Promise.resolve();
  private readonly activeSlackOps = new Set<Promise<unknown>>();
  private readonly cleanupHooks = new Set<() => void>();
  private readonly registeredShortcuts = new Set<string>();
  private readonly appRoot: string;
  private readonly resourcesPath: string | undefined;
  private readonly userDataPath: string;

  get isDisposed(): boolean {
    return this.disposed;
  }

  registerCleanupHook(hook: () => void): () => void {
    this.cleanupHooks.add(hook);
    return () => {
      this.cleanupHooks.delete(hook);
    };
  }

  private runCleanupHooks(): void {
    for (const hook of Array.from(this.cleanupHooks)) {
      this.cleanupHooks.delete(hook);
      try {
        hook();
      } catch {
        // Ignore cleanup hook errors on teardown
      }
    }
  }

  constructor(options: MainServiceContainerOptions) {
    this.appRoot = options.appRoot;
    this.resourcesPath = options.resourcesPath;
    this.userDataPath = options.userDataPath;
    this.windowTray = options.windowTray;
    this.preferencesStore = new PreferencesStore(options.userDataPath, { safeStorage });

    this.slackInboxService = new SlackInboxService({
      store: () => this.slackStore,
      listener: () => this.slackListener,
      agyAssist: () => this.agyAssistService,
      getAgyConfig: () => ({
        model: this.configuredSlackAgyModel,
        effort: this.configuredSlackAgyEffort,
        stylePrompt: this.configuredSlackAgyStylePrompt,
      }),
      onAssistStream: (event) => {
        this.emitSlackEvent(event);
      },
      onDraftUpdated: (todoId, draft) => {
        this.emitSlackEvent({
          type: 'draft_updated',
          todoId,
          draft,
        });
      },
      onCountsChanged: (counts, { broadcast }) => {
        this.windowTray.updateTrayBadge(counts);
        if (broadcast) {
          this.emitSlackEvent({
            type: 'todos_updated',
            counts,
          });
        }
      },
    });
  }

  private getResourcesBinDir(): string {
    return resolveResourceSubdir({
      subdir: 'bin',
      expectedEntry: 'spacefold-tailscaled',
      appRoot: this.appRoot,
      resourcesPath: this.resourcesPath,
    });
  }

  private getResourcesRuntimeDir(): string {
    return resolveResourceSubdir({
      subdir: 'runtime',
      expectedEntry: 'SpacefoldHost.app',
      appRoot: this.appRoot,
      resourcesPath: this.resourcesPath,
    });
  }

  loadActiveSlackEnv(): SlackEnvConfig {
    return loadSlackEnv({ envFilePath: this.configuredSlackEnvPath });
  }

  getSlackCounts(): SlackTodoCounts | null {
    return this.slackStore ? this.slackStore.getCounts() : null;
  }

  async waitForSlackReady(): Promise<void> {
    while (true) {
      const currentQueue = this.slackReconcileQueue;
      await currentQueue;
      if (this.slackReconcileQueue === currentQueue) {
        break;
      }
    }
  }

  async runTrackedSlackOp<T>(operation: () => Promise<T>): Promise<T> {
    await this.waitForSlackReady();
    const opPromise = Promise.resolve().then(operation);
    this.activeSlackOps.add(opPromise);
    try {
      return await opPromise;
    } finally {
      this.activeSlackOps.delete(opPromise);
    }
  }

  syncSlackNow(): void {
    void this.runTrackedSlackOp(async () => {
      await this.slackListener?.syncNow(this.configuredSlackSyncHours);
    }).catch(() => undefined);
  }

  handleSystemResume(): void {
    if (this.disposed) return;
    this.tailscaleService?.invalidateStatusCache();
    this.slackListener?.handleSystemResume();
    this.localImBridge?.handleSystemResume();
    this.maintenanceSyncService?.checkScheduledSyncs();
    this.vaultGitSync?.handleSystemResume();
    if (this.mobileCompanionServer?.getStatus().enabled) {
      void this.mobileCompanionServer.handleSystemResume().catch(() => undefined);
    }
  }

  private emitSlackEvent(event: SlackPushEvent): void {
    this.windowTray.sendToRenderer(IPC_CHANNELS.SLACK_EVENT, event);
    this.mobileCompanionServer?.broadcastSlackEvent(event);
  }

  emitMaintenanceEvent(event: MaintenancePushEvent): void {
    this.windowTray.sendToRenderer(IPC_CHANNELS.MAINTENANCE_EVENT, event);
    if (event.kind !== 'sync_progress') {
      this.mobileCompanionServer?.broadcastMaintenanceEvent(event);
    }
  }

  async updateSlackAgyConfig(input: SlackAgyConfigInput): Promise<DeskPreferences> {
    const nextPrefs = await this.preferencesStore.setSlackAgyConfig(input);
    this.configuredSlackAgyModel = nextPrefs.slackAgyModel;
    this.configuredSlackAgyEffort = nextPrefs.slackAgyEffort;
    return nextPrefs;
  }

  getSlackPrefsSnapshot(): MobileCompanionSlackPreferences {
    return {
      slackAgyStylePrompt: this.configuredSlackAgyStylePrompt,
      slackMutedChannelIds: [...this.configuredSlackMutedChannelIds],
      slackMutedChannelNames: { ...this.configuredSlackMutedChannelNames },
      slackMutedBotIds: [...this.configuredSlackMutedBotIds],
      slackAllowedBotIds: [...this.configuredSlackAllowedBotIds],
      slackNotifyDmOnly: this.configuredSlackNotifyDmOnly,
      slackDndStart: this.configuredSlackDndStart,
      slackDndEnd: this.configuredSlackDndEnd,
    };
  }

  private applySlackSettings(prefs: DeskPreferences): void {
    this.configuredSlackAgyStylePrompt = prefs.slackAgyStylePrompt;
    this.configuredSlackMutedChannelIds = [...prefs.slackMutedChannelIds];
    this.configuredSlackMutedChannelNames = { ...prefs.slackMutedChannelNames };
    this.configuredSlackMutedBotIds = [...prefs.slackMutedBotIds];
    this.configuredSlackAllowedBotIds = [...prefs.slackAllowedBotIds];
    this.configuredSlackNotifyDmOnly = prefs.slackNotifyDmOnly;
    this.configuredSlackDndStart = prefs.slackDndStart;
    this.configuredSlackDndEnd = prefs.slackDndEnd;
  }

  async updateSlackSettings(patch: SlackPreferencesPatch): Promise<DeskPreferences> {
    const nextPrefs = await this.preferencesStore.updateSlackSettings(patch);
    this.applySlackSettings(nextPrefs);
    return nextPrefs;
  }

  reconcileGlobalShortcuts(
    prefs: DeskPreferences,
    options?: { readonly strictVaultShortcut?: boolean },
  ): { readonly ok: true } | { readonly ok: false; readonly message: string } {
    for (const acc of Array.from(this.registeredShortcuts)) {
      try {
        globalShortcut.unregister(acc);
      } catch {
        // Ignore unregister failures during shortcut reconciliation
      }
    }
    this.registeredShortcuts.clear();

    const trayShortcut = (prefs.trayShortcut ?? 'CommandOrControl+Shift+S').trim();
    const sendClipboardShortcut = (
      prefs.sendClipboardShortcut ?? DEFAULT_SEND_CLIPBOARD_SHORTCUT
    ).trim();
    const vaultQuickAccessShortcut = (
      prefs.vaultQuickAccessShortcut ?? DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT
    ).trim();

    if (trayShortcut.length > 0) {
      try {
        if (
          globalShortcut.register(trayShortcut, () => {
            this.windowTray.toggleMainWindow();
          })
        ) {
          this.registeredShortcuts.add(trayShortcut);
        }
      } catch {
        // Fallback gracefully if another app owns the global shortcut
      }
    }

    if (sendClipboardShortcut.length > 0 && sendClipboardShortcut !== trayShortcut) {
      try {
        if (
          globalShortcut.register(sendClipboardShortcut, () => {
            void this.triggerSendClipboardToMobile();
          })
        ) {
          this.registeredShortcuts.add(sendClipboardShortcut);
        }
      } catch {
        // Fallback gracefully if another app owns the send-clipboard shortcut
      }
    }

    let vaultShortcutError: string | null = null;
    if (vaultQuickAccessShortcut.length > 0) {
      if (
        vaultQuickAccessShortcut === trayShortcut ||
        vaultQuickAccessShortcut === sendClipboardShortcut
      ) {
        vaultShortcutError = '密码库快速访问快捷键与已有全局快捷键冲突，请更换其他组合';
      } else {
        try {
          const registered = globalShortcut.register(vaultQuickAccessShortcut, () => {
            this.windowTray.toggleVaultQuickAccessWindow();
          });
          if (registered) {
            this.registeredShortcuts.add(vaultQuickAccessShortcut);
          } else {
            vaultShortcutError = '无法注册该全局快捷键（可能格式无效或已被系统/其他应用占用）';
          }
        } catch {
          vaultShortcutError = '全局快捷键格式无效，请使用 Electron 加速器语法（如 CommandOrControl+Shift+\\）';
        }
      }
    }

    this.windowTray.updateTrayShortcuts({
      trayShortcut,
      sendClipboardShortcut,
      vaultQuickAccessShortcut,
    });

    if (options?.strictVaultShortcut && vaultShortcutError !== null) {
      return { ok: false, message: vaultShortcutError };
    }
    return { ok: true };
  }

  async updateVaultQuickAccessShortcut(rawShortcut: string): Promise<DeskPreferences> {
    const previousPrefs = await this.preferencesStore.load();
    const nextPrefs = await this.preferencesStore.setVaultQuickAccessShortcut(rawShortcut);
    const result = this.reconcileGlobalShortcuts(nextPrefs, { strictVaultShortcut: true });
    if (!result.ok) {
      await this.preferencesStore
        .setVaultQuickAccessShortcut(previousPrefs.vaultQuickAccessShortcut)
        .catch(() => undefined);
      this.reconcileGlobalShortcuts(previousPrefs);
      throw new Error(result.message);
    }
    return nextPrefs;
  }

  startSlackListener(): void {
    if (this.disposed) return;
    void this.slackListener?.start().catch(() => undefined);
  }

  startMobileCompanionIfEnabled(): void {
    if (this.disposed) return;
    if (this.mobileCompanionServer?.getStatus().enabled) {
      void this.mobileCompanionServer.reconcile().catch(() => undefined);
    }
  }

  startLocalImBridge(): void {
    if (this.disposed) return;
    void this.localImBridge?.start().catch(() => undefined);
  }

  startMaintenanceScheduler(): void {
    if (this.disposed) return;
    this.maintenanceSyncService?.startScheduler();
    void this.maintenanceOpenApiServer?.startIfEnabled().catch(() => undefined);
  }

  startVaultGitSync(): void {
    if (this.disposed) return;
    this.vaultGitSync?.start();
  }

  registerLocalImMediaProtocol(): void {
    if (this.localImMediaProtocolRegistered || typeof protocol?.handle !== 'function') {
      return;
    }
    this.localImMediaProtocolRegistered = true;
    protocol.handle(
      LOCAL_IM_MEDIA_PROTOCOL_SCHEME,
      createLocalImMediaProtocolHandler(() => this.localImBridge),
    );
  }

  async triggerSendClipboardToMobile(): Promise<void> {
    const server = this.mobileCompanionServer;
    if (!server) {
      this.windowTray.showBridgeNotice('移动端联机未就绪', '伴侣服务尚未初始化，请稍后重试');
      return;
    }
    if (!server.getStatus().enabled) {
      this.windowTray.showBridgeNotice(
        '移动端联机未开启',
        '请先在设置「手机联机」中开启伴侣服务',
      );
      return;
    }
    try {
      const result = await server.sendDesktopClipboardDrop();
      if (result.ok) {
        this.windowTray.showBridgeNotice('已发送到手机', result.item.title);
      } else {
        this.windowTray.showBridgeNotice('发送剪贴板失败', result.message);
      }
    } catch {
      this.windowTray.showBridgeNotice('发送剪贴板失败', '读取或推送 Mac 剪贴板时发生异常');
    }
  }

  async pickAndSendMobileDropFiles(): Promise<MobileDropBatchSendResult> {
    if (!this.mobileCompanionServer) {
      return { ok: false, message: '移动端伴侣服务尚未初始化' };
    }
    const dialogOptions: Electron.OpenDialogOptions = {
      title: '选择要发送到手机的文件',
      buttonLabel: '发送到手机',
      properties: ['openFile', 'multiSelections'],
    };
    const mainWindow = this.windowTray.getMainWindow();
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);

    if (res.canceled || res.filePaths.length === 0) {
      return { ok: false, canceled: true, message: '已取消选择' };
    }

    return this.mobileCompanionServer.sendDesktopFilesDrop(res.filePaths);
  }

  initSlackRuntime(autoStart: boolean): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const run = this.slackReconcileQueue.then(async () => {
      if (this.disposed) {
        return;
      }
      const env = this.loadActiveSlackEnv();
      const needsStoreRebuild =
        !this.slackStore || !this.slackListener || this.currentSlackDbPath !== env.dbPath;

      if (needsStoreRebuild) {
        const previousListener = this.slackListener;
        const previousStore = this.slackStore;
        // Stop old listener immediately and drain in-flight event/sync tasks before closing DB
        this.slackListener = null;
        this.slackStore = null;
        this.currentSlackDbPath = null;

        await previousListener?.stopAndDrain(1500);

        // Wait for any in-flight syncNow / store operations on the previous store to finish
        if (this.activeSlackOps.size > 0) {
          await Promise.allSettled(Array.from(this.activeSlackOps));
        }
        previousStore?.close();

        if (this.disposed) {
          return;
        }

        try {
          this.slackStore = new SlackInboxStore(env.dbPath);
          this.currentSlackDbPath = env.dbPath;
          const counts = this.slackStore.getCounts();
          this.windowTray.updateTrayBadge(counts);

          this.slackListener = new SlackSocketListener({
            store: this.slackStore,
            loadEnv: () => this.loadActiveSlackEnv(),
            getSyncHours: () => this.configuredSlackSyncHours,
            getFilterPrefs: () => ({
              mutedChannelIds: this.configuredSlackMutedChannelIds,
              mutedBotIds: this.configuredSlackMutedBotIds,
              allowedBotIds: this.configuredSlackAllowedBotIds,
            }),
            onStateChange: (state) => {
              this.emitSlackEvent({
                type: 'listener_state',
                state,
              });
            },
            onTodosUpdated: (nextCounts) => {
              this.windowTray.updateTrayBadge(nextCounts);
              this.emitSlackEvent({
                type: 'todos_updated',
                counts: nextCounts,
              });
            },
            onNewTodos: (todos, source) => {
              this.windowTray.showSlackNotification(todos, source, {
                notifyDmOnly: this.configuredSlackNotifyDmOnly,
                dndStart: this.configuredSlackDndStart,
                dndEnd: this.configuredSlackDndEnd,
              });
              if (source === 'realtime' && todos.length > 0) {
                const currentCounts = this.getSlackCounts() ?? createEmptySlackCounts();
                this.mobileCompanionServer?.broadcastSlackEvent({
                  type: 'todos_updated',
                  counts: currentCounts,
                  newTodos: todos.map((item) => ({
                    id: item.id,
                    source: item.source,
                    channelName: item.channelName,
                    senderName: item.senderName,
                    displayText: item.displayText.slice(0, 180),
                  })),
                });
              }
            },
          });

          this.emitSlackEvent({
            type: 'todos_updated',
            counts,
          });
        } catch (err: unknown) {
          console.error(
            '[spacefold-desk] Failed to initialize Slack store:',
            redactSlackTokens(err instanceof Error ? err.message : String(err)),
          );
          this.slackStore = null;
          this.slackListener = null;
          this.currentSlackDbPath = null;
          this.emitSlackEvent({
            type: 'listener_state',
            state: {
              status: 'error',
              message: redactSlackTokens(
                err instanceof Error ? `初始化 Slack 待办库失败: ${err.message}` : '初始化 Slack 待办库失败',
              ),
              nextRetryAt: null,
            },
          });
          return;
        }
      } else if (autoStart && this.slackListener) {
        await this.slackListener.stopAndDrain(1500);
        if (this.activeSlackOps.size > 0) {
          await Promise.allSettled(Array.from(this.activeSlackOps));
        }
      }

      if (this.disposed) {
        return;
      }

      if (autoStart && this.slackListener) {
        await this.slackListener.restart();
      }
    });

    this.slackReconcileQueue = run.catch(() => undefined);
    return run;
  }

  initCoreServices(initialPrefs: DeskPreferences): void {
    this.configuredSlackEnvPath = initialPrefs.slackEnvPath;
    this.configuredSlackSyncHours = initialPrefs.slackSyncHours;
    this.configuredSlackAgyModel = initialPrefs.slackAgyModel;
    this.configuredSlackAgyEffort = initialPrefs.slackAgyEffort;
    this.applySlackSettings(initialPrefs);

    this.tailscaleService = new TailscaleService({
      resourcesBinDir: this.getResourcesBinDir(),
    });

    this.rustDeskService = new RustDeskService({
      resourcesRuntimeDir: this.getResourcesRuntimeDir(),
      openExternal: (url) => shell.openExternal(url),
      showItemInFolder: (fullPath) => shell.showItemInFolder(fullPath),
      getLocalTailscaleIp: () => this.tailscaleService?.getLocalIp() ?? Promise.resolve(null),
      // Remote screen capture & input control execute inside SpacefoldHost.app (com.carriez.rustdesk),
      // NOT inside Electron's Spacefold Desk shell (com.spacefold.desk). Electron's systemPreferences
      // APIs only inspect this Electron shell and would misreport SpacefoldHost.app's real TCC status,
      // while macOS SIP protects cross-app TCC reads; therefore return null so the UI guides users
      // directly to authorize RustDesk / SpacefoldHost.app in System Settings.
      checkMacPermissions: async () => ({
        screenRecordingGranted: null,
        accessibilityGranted: null,
      }),
    });

    this.sshPtyManager = new SshPtyManager({
      ptyHelperPath: resolvePtyHelperPath(this.appRoot, this.resourcesPath),
      onEvent: (event) => {
        this.windowTray.sendToRenderer(IPC_CHANNELS.SSH_EVENT, event);
      },
    });

    this.tunnelManager = new TunnelManager({
      openExternal: (url) => shell.openExternal(url),
      onTunnelsChanged: () => {
        this.windowTray.sendToRenderer(IPC_CHANNELS.MOBILE_BRIDGE_EVENT, {
          type: 'tunnels_updated',
        });
      },
    });

    this.agyAssistService = new AgyAssistService();
    this.agyDesktopHistory = new AgyDesktopHistoryService();
    this.agyAcpBridge = new AgyAcpBridgeService({
      userDataDir: this.userDataPath,
      listDesktopWorkspaces: () =>
        this.agyDesktopHistory?.listRecentWorkspaces() ?? Promise.resolve([]),
      onEvent: (event) => {
        this.windowTray.sendToRenderer(IPC_CHANNELS.AGY_EVENT, event);
        this.mobileCompanionServer?.broadcastAgyEvent(event);
      },
    });

    const dropStore = new MobileDropStore({
      storageDir: defaultMobileDropStorageDir(this.userDataPath),
    });

    const macWindowControl = new MacWindowControl({
      checkAccessibility: () =>
        process.platform === 'darwin' && systemPreferences.isTrustedAccessibilityClient(false),
    });

    this.macPowerControl = new MacPowerControl({
      powerSaveBlocker,
      getMacName: () => this.mobileCompanionServer?.getStatus().macName ?? '',
    });

    this.localImBridge = new LocalImBridgeService({
      enabled: initialPrefs.localImEnabled,
      url: initialPrefs.localImUrl,
      loadToken: () => this.preferencesStore.getLocalImToken(),
      onEvent: (event) => {
        this.windowTray.sendToRenderer(IPC_CHANNELS.IM_EVENT, event);
        this.mobileCompanionServer?.broadcastImEvent(event);
      },
      onNotification: (notice) => {
        this.windowTray.showLocalImNotification(notice);
      },
    });

    this.localImLauncher = new LocalImLauncherService({
      userDataPath: this.userDataPath,
      initialProjectPath: initialPrefs.localImProjectPath,
      getBridgeStatus: () =>
        this.localImBridge?.getStatus() ?? {
          connected: false,
          enabled: false,
          url: initialPrefs.localImUrl,
          hasToken: false,
          latestPts: 0,
          unreadTotal: 0,
          activeRunsCount: 0,
        },
      refreshBridgeStatus: async () => {
        if (!this.localImBridge) {
          return {
            connected: false,
            enabled: false,
            url: initialPrefs.localImUrl,
            hasToken: false,
            latestPts: 0,
            unreadTotal: 0,
            activeRunsCount: 0,
          };
        }
        return this.localImBridge.refreshStatus();
      },
      reconnectBridge: async () => {
        if (!this.localImBridge) {
          return {
            connected: false,
            enabled: false,
            url: initialPrefs.localImUrl,
            hasToken: false,
            latestPts: 0,
            unreadTotal: 0,
            activeRunsCount: 0,
          };
        }
        return this.localImBridge.reconnect();
      },
      onServiceStatusChanged: (service) => {
        this.windowTray.sendToRenderer(IPC_CHANNELS.IM_EVENT, {
          type: 'im_service',
          service,
        });
      },
    });

    this.maintenanceSecretStore = new MaintenanceSecretStore(this.userDataPath, { safeStorage });
    this.maintenanceLinearOAuth = new LinearOAuthService({
      baseDir: this.userDataPath,
      secretStore: this.maintenanceSecretStore,
      safeStorage,
      openExternalUrl: (url) => shell.openExternal(url),
    });
    try {
      const store = new MaintenanceStore(defaultMaintenanceDbPath(this.userDataPath));
      const notifyP0Discovered = (
        project: { readonly name: string },
        p0Items: readonly { readonly title: string }[],
      ): void => {
        if (isWithinDndWindow(this.configuredSlackDndStart, this.configuredSlackDndEnd)) {
          return;
        }
        const firstTitle = p0Items[0]?.title ?? '';
        const body =
          p0Items.length === 1
            ? `${project.name}: ${firstTitle}`
            : `${project.name} 发现 ${p0Items.length} 条 P0 维护项：${firstTitle}`;
        this.windowTray.showBridgeNotice('维护看板发现 P0 风险', body);
      };

      const syncService = new MaintenanceSyncService({
        store,
        loadLinearApiKey: () =>
          this.maintenanceSecretStore?.getLinearApiKey() ?? Promise.resolve(null),
        linearOAuthService: this.maintenanceLinearOAuth,
        onEvent: (event) => {
          this.emitMaintenanceEvent(event);
        },
        onP0Discovered: notifyP0Discovered,
      });
      this.maintenanceStore = store;
      this.maintenanceSyncService = syncService;
      this.maintenanceOpenApiServer = new MaintenanceOpenApiServer({
        store,
        syncService,
        userDataPath: this.userDataPath,
        safeStorage,
        mcpBridgeScriptPath: resolveMaintenanceMcpBridgeScriptPath(
          this.appRoot,
          this.resourcesPath,
        ),
        onMutation: (event) => {
          this.emitMaintenanceEvent(event);
        },
        onP0Discovered: notifyP0Discovered,
      });
    } catch (err: unknown) {
      console.error(
        '[spacefold-desk] Failed to initialize Maintenance Board store:',
        err instanceof Error ? err.message : String(err),
      );
      this.maintenanceStore = null;
      this.maintenanceSyncService = null;
      this.maintenanceOpenApiServer = null;
    }

    const requireMaintStore = (): MaintenanceStore => {
      const store = this.maintenanceStore;
      if (!store) {
        throw new Error('维护看板存储服务已关闭或尚未初始化');
      }
      return store;
    };
    const requireMaintSync = (): MaintenanceSyncService => {
      const sync = this.maintenanceSyncService;
      if (!sync) {
        throw new Error('维护看板同步服务已关闭或尚未初始化');
      }
      return sync;
    };
    const maintenanceCompanionAdapter =
      this.maintenanceStore && this.maintenanceSyncService
        ? {
            getSnapshot: (projectId?: string | null) =>
              requireMaintStore().getMobileBoardSnapshot({
                projectId: projectId ?? null,
                syncActiveProjectIds: this.maintenanceSyncService?.getActiveSyncProjectIds() ?? [],
              }),
            getMobileSnapshot: (projectId?: string | null) =>
              requireMaintStore().getMobileBoardSnapshot({
                projectId: projectId ?? null,
                syncActiveProjectIds: this.maintenanceSyncService?.getActiveSyncProjectIds() ?? [],
              }),
            createItem: (input: Parameters<MaintenanceStore['createItem']>[0]) =>
              requireMaintStore().createItem(input),
            patchItem: (input: Parameters<MaintenanceStore['patchItem']>[0]) =>
              requireMaintStore().patchItem(input),
            reorderTodayItems: (input: Parameters<MaintenanceStore['reorderTodayItems']>[0]) =>
              requireMaintStore().reorderTodayItems(input),
            formatStandupText: (input: Parameters<MaintenanceStore['formatStandupText']>[0]) =>
              requireMaintStore().formatStandupText(input),
            triggerSync: (
              projectId: string,
              mode: Parameters<MaintenanceSyncService['triggerSync']>[1],
            ) => requireMaintSync().triggerSync(projectId, mode),
            onMutation: (event: MaintenancePushEvent) => {
              this.emitMaintenanceEvent(event);
            },
          }
        : undefined;

    this.passwordVault = new PasswordVaultService({
      userDataPath: this.userDataPath,
      safeStorage,
      canPromptTouchId: () =>
        process.platform === 'darwin' &&
        typeof systemPreferences.canPromptTouchID === 'function' &&
        systemPreferences.canPromptTouchID(),
      promptTouchId: (reason) => systemPreferences.promptTouchID(reason),
      clipboard: {
        readText: () => clipboard.readText(),
        writeText: (text: string) => {
          clipboard.writeText(text);
        },
        clear: () => {
          clipboard.clear();
        },
      },
      onEvent: (event) => {
        this.windowTray.sendToRenderer(IPC_CHANNELS.VAULT_EVENT, event);
      },
      onVaultUpdated: (meta) => {
        this.mobileCompanionServer?.broadcastVaultUpdated(meta);
        this.vaultGitSync?.notifyLocalVaultChanged();
      },
    });

    this.vaultGitSync = new VaultGitSyncService({
      userDataPath: this.userDataPath,
      passwordVault: this.passwordVault,
      onStatusChanged: (gitSync) => {
        this.windowTray.sendToRenderer(IPC_CHANNELS.VAULT_EVENT, {
          type: 'vault_git_sync_changed',
          gitSync,
        });
      },
    });

    this.mobileCompanionServer = new MobileCompanionServer({
      userDataPath: this.userDataPath,
      dropStore,
      macWindowControl,
      macPowerControl: this.macPowerControl,
      agyAcpBridge: this.agyAcpBridge,
      agyDesktopHistory: this.agyDesktopHistory,
      localImBridge: this.localImBridge,
      maintenanceService: maintenanceCompanionAdapter,
      passwordVault: this.passwordVault,
      clipboardAdapter: createElectronClipboardAdapter(),
      openExternalUrl: (url) => shell.openExternal(url),
      onBridgeEvent: (event) => {
        this.windowTray.sendToRenderer(IPC_CHANNELS.MOBILE_BRIDGE_EVENT, event);
      },
      onMobileDropReceived: (item, action) => {
        this.windowTray.showMobileDropNotification(item, action);
      },
      port: initialPrefs.mobileCompanionPort,
      enabled: initialPrefs.mobileCompanionEnabled,
      resolveBindHost: async () => {
        const state = await this.tailscaleService?.getStatus();
        if (!state || state.status !== 'ready' || !state.self) {
          return null;
        }
        if (isTailnetIpv4(state.self.ip)) {
          return state.self.ip;
        }
        const ipv4 = state.self.allIps.find((candidate) => isTailnetIpv4(candidate));
        return ipv4 ?? null;
      },
      slackInboxService: this.slackInboxService,
      runTrackedSlackOp: (operation) => this.runTrackedSlackOp(operation),
      getAgyConfig: () => ({
        model: this.configuredSlackAgyModel,
        effort: this.configuredSlackAgyEffort,
      }),
      updateAgyConfig: async (input) => {
        const nextPrefs = await this.updateSlackAgyConfig(input);
        return {
          model: nextPrefs.slackAgyModel,
          effort: nextPrefs.slackAgyEffort,
        };
      },
      getSlackPrefs: () => this.getSlackPrefsSnapshot(),
      updateSlackPrefs: async (patch) => {
        await this.updateSlackSettings(patch);
        return this.getSlackPrefsSnapshot();
      },
      getSyncHours: () => this.configuredSlackSyncHours,
      getCounts: () => this.getSlackCounts(),
    });

    this.desktopUpdateService = new DesktopUpdateService({
      currentVersion: app.getVersion(),
      appRoot: this.appRoot,
      userDataPath: this.userDataPath,
      initialCustomFeedUrl: initialPrefs.desktopUpdateFeedUrl,
      requestQuitFn: () => {
        app.quit();
      },
      onEvent: (event) => {
        this.windowTray.sendToRenderer(IPC_CHANNELS.DESKTOP_UPDATE_EVENT, event);
      },
    });

    this.windowTray.setBridgeTrayHandlers({
      onSendClipboardToMobile: () => {
        void this.triggerSendClipboardToMobile();
      },
      onPickAndSendFileToMobile: () => {
        void this.pickAndSendMobileDropFiles()
          .then((result) => {
            if (result.ok) {
              const summary =
                result.items.length === 1
                  ? (result.items[0]?.title ?? '1 个文件')
                  : `${result.items.length} 个文件`;
              this.windowTray.showBridgeNotice('已发送到手机', summary);
            } else if (!result.canceled) {
              this.windowTray.showBridgeNotice('发送文件失败', result.message);
            }
          })
          .catch(() => undefined);
      },
      onRevealDropFile: async (dropId: string) => {
        const resolved = await this.mobileCompanionServer?.resolveDropFileForReveal(dropId);
        if (resolved?.ok) {
          shell.showItemInFolder(resolved.filePath);
          return true;
        }
        return false;
      },
    });
  }

  async initServices(initialPrefs: DeskPreferences): Promise<void> {
    this.initCoreServices(initialPrefs);
    await this.initSlackRuntime(false);
  }

  async cleanupResourcesAsync(timeoutMs: number = 3_000): Promise<void> {
    this.disposed = true;
    this.runCleanupHooks();
    globalShortcut.unregisterAll();

    const drainTasks: Array<Promise<unknown>> = [
      this.preferencesStore.drainWrites(),
      this.slackReconcileQueue.catch(() => undefined),
    ];
    if (this.maintenanceSyncService) {
      drainTasks.push(this.maintenanceSyncService.disposeAndDrain(3_000));
    }
    if (this.maintenanceOpenApiServer) {
      drainTasks.push(this.maintenanceOpenApiServer.dispose());
    }
    if (this.maintenanceSecretStore) {
      drainTasks.push(this.maintenanceSecretStore.drainWrites());
    }
    if (this.maintenanceLinearOAuth) {
      this.maintenanceLinearOAuth.dispose();
      drainTasks.push(this.maintenanceLinearOAuth.drainWrites());
    }
    if (this.mobileCompanionServer) {
      drainTasks.push(this.mobileCompanionServer.dispose());
    }
    if (this.vaultGitSync) {
      drainTasks.push(this.vaultGitSync.dispose());
    }
    if (this.passwordVault) {
      drainTasks.push(this.passwordVault.drainWrites());
    }
    if (this.slackListener) {
      drainTasks.push(this.slackListener.stopAndDrain(Math.max(200, timeoutMs - 200)));
    }
    if (this.activeSlackOps.size > 0) {
      drainTasks.push(Promise.allSettled(Array.from(this.activeSlackOps)));
    }

    if (this.localImMediaProtocolRegistered && typeof protocol?.unhandle === 'function') {
      this.localImMediaProtocolRegistered = false;
      try {
        protocol.unhandle(LOCAL_IM_MEDIA_PROTOCOL_SCHEME);
      } catch {
        // Ignore teardown race during shutdown
      }
    }
    this.agyAcpBridge?.dispose();
    this.localImLauncher?.dispose();
    this.localImBridge?.dispose();
    this.macPowerControl?.dispose();
    this.agyAssistService?.dispose();
    this.desktopUpdateService?.dispose();
    this.passwordVault?.dispose();
    this.sshPtyManager?.disposeAll();
    this.tunnelManager?.disposeAll();

    let timerHandle: NodeJS.Timeout | null = null;
    const deadline = new Promise<void>((resolve) => {
      timerHandle = setTimeout(resolve, Math.max(0, timeoutMs));
      timerHandle.unref();
    });
    try {
      await Promise.race([Promise.allSettled(drainTasks), deadline]);
    } finally {
      if (timerHandle !== null) {
        clearTimeout(timerHandle);
      }
    }

    this.slackStore?.close();
    this.slackStore = null;
    this.maintenanceStore?.close();
    this.maintenanceStore = null;
    this.windowTray.destroyTray();
  }
}
