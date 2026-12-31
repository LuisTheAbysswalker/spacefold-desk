import { createHash, randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { join } from 'node:path';
import {
  DEFAULT_MOBILE_COMPANION_PORT,
  type ActionResult,
  type AgyEffortLevel,
  type LocalImPushEvent,
  type MacActiveApp,
  type MobileBridgePushEvent,
  type MobileClipboardSource,
  type MobileClipboardState,
  type MobileCompanionStatus,
  type MobileDropActionResult,
  type MobileDropBatchSendResult,
  type MobileDropFileAction,
  type MobileDropItem,
  type MobileDropSendTextInput,
  type MobileDropTextAction,
  type MobilePairedDevice,
  type MobilePairingResult,
  type SlackAgyConfigInput,
  type SlackPreferencesPatch,
  type SlackPushEvent,
  type SlackSyncHours,
  type SlackTodoCounts,
  type VaultUpdatedMeta,
} from '../../shared/types';
import { redactSlackTokens } from '../utils/slack-redaction';
import type { MacFsBrowserLike } from './mac-fs-browser';
import { MacPowerControl, type MacPowerControlLike } from './mac-power-control';
import { MacWindowControl, type MacWindowControlLike } from './mac-window-control';
import {
  formatImSseEventPayload,
  handleMobileCompanionImRequest,
  type LocalImBridgeLike,
} from './mobile-companion-im-proxy';
import { MobileDropStore, defaultMobileDropStorageDir } from './mobile-drop-store';
import { defaultMobileUpdatesDir } from './mobile-update-store';
import { firstHeaderString, sha256Hex } from './service-utils';
import { handleCompanionBridgeRoutes } from './companion/companion-bridge-routes';
import {
  authenticateDeviceBearer,
  buildMobilePairingSession,
  checkPairRateLimit,
  handleCompanionPairRequest,
  loadPairedDevicesSync,
  persistPairedDevicesAtomic,
} from './companion/companion-pairing';
import { handleCompanionSlackRoutes } from './companion/companion-slack-routes';
import {
  ACTIVE_APP_POLL_BACKOFF_MULTIPLIER,
  ACTIVE_APP_POLL_IDLE_THRESHOLD_TICKS,
  ACTIVE_APP_POLL_MAX_BACKOFF_MS,
  CLIPBOARD_POLL_BACKOFF_MULTIPLIER,
  CLIPBOARD_POLL_IDLE_THRESHOLD_TICKS,
  CLIPBOARD_POLL_MAX_BACKOFF_MS,
  DEFAULT_ACTIVE_APP_POLL_MS,
  DEFAULT_CLIPBOARD_POLL_MS,
  DEFAULT_PAIR_RATE_LIMIT_MAX,
  DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS,
  DEFAULT_RETRY_INTERVAL_MS,
  DEFAULT_SSE_HEARTBEAT_MS,
  DEVICES_FILENAME,
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_CLIPBOARD_RESTORE_TEXT_BYTES,
  MAX_CLIPBOARD_TEXT_BYTES,
  MAX_SSE_CLIENTS,
  MAX_SSE_CLIENTS_PER_DEVICE_CHANNEL,
  MAX_SSE_WRITE_BUFFER_BYTES,
  PayloadTooLargeError,
  SSE_KEEPALIVE_INITIAL_DELAY_MS,
  TAILNET_BIND_ERROR_MESSAGE,
  clampUtf8Text,
  createNoopClipboardAdapter,
  decodeRouteSegment,
  defaultMacName,
  formatClipboardImageFileName,
  isAllowedCompanionHostHeader,
  isLoopbackIp,
  isTailnetIpv4,
  parseNonNegativeIntQuery,
  readJsonBodyOrRespond,
  readRawBodyWithLimit,
  resolveCachedMacComputerName,
  resolveMacComputerName,
  sendJson,
  stripIpv4MappedPrefix,
  type ActivePairingState,
  type BridgeClipboardAdapter,
  type BridgeClipboardImageData,
  type BridgeClipboardWriteImageResult,
  type ClipboardSnapshot,
  type MobileCompanionServerOptions,
  type MobileCompanionSlackPreferences,
  type MobileCompanionSlackServiceLike,
  type PasswordVaultCompanionLike,
  type PendingClipboardRestore,
  type PreviousClipboardPayload,
  type ResolveMacComputerNameOptions,
  type SlackFilePreviewBytesResult,
  type SseChannelKind,
  type SseClientEntry,
  type StoredMobileDeviceRecord,
} from './companion/companion-types';
import { handleCompanionVaultRoutes } from './companion/companion-vault-routes';

export {
  isAllowedCompanionHostHeader,
  isLoopbackIp,
  isTailnetIpv4,
  resolveMacComputerName,
  type BridgeClipboardAdapter,
  type BridgeClipboardImageData,
  type BridgeClipboardWriteImageResult,
  type LocalImBridgeLike,
  type MacFsBrowserLike,
  type MobileCompanionServerOptions,
  type MobileCompanionSlackPreferences,
  type MobileCompanionSlackServiceLike,
  type PasswordVaultCompanionLike,
  type ResolveMacComputerNameOptions,
  type SlackFilePreviewBytesResult,
};

/**
 * Tailnet-only (100.64.0.0/10) HTTP + SSE companion bridge for Spacefold Mobile.
 * Enforces fail-closed IP binding & source verification, single-use 6-digit pairing codes,
 * SHA-256 hashed 256-bit device bearer tokens (0o600 atomic storage), and delegates all
 * Slack mutations through SlackInboxService to preserve every desktop safety invariant.
 */
export class MobileCompanionServer {
  private readonly devicesFilePath: string;
  private readonly mobileUpdatesDir: string;
  private readonly dropStore: MobileDropStore;
  private readonly macWindowControl: MacWindowControlLike;
  private readonly macPowerControl: MacPowerControlLike;
  private readonly macFsBrowser?: MacFsBrowserLike;
  private readonly localImBridge?: LocalImBridgeLike;
  private readonly passwordVault?: PasswordVaultCompanionLike;
  private readonly ownsMacPowerControl: boolean;
  private readonly clipboardAdapter: BridgeClipboardAdapter;
  private readonly openExternalUrlFn: (url: string) => Promise<void>;
  private readonly onBridgeEvent?: (event: MobileBridgePushEvent) => void;
  private readonly onMobileDropReceived?: (
    item: MobileDropItem,
    action: MobileDropTextAction | MobileDropFileAction,
  ) => void;
  private readonly clipboardPollIntervalMs: number;
  private readonly activeAppPollIntervalMs: number;
  private readonly configuredPort: number;
  private macName: string;
  private readonly macNameReady: Promise<void>;
  private readonly resolveBindHost: () => Promise<string | null>;
  private readonly slackInboxService: MobileCompanionSlackServiceLike;
  private readonly runTrackedSlackOp: <T>(operation: () => Promise<T>) => Promise<T>;
  private readonly getAgyConfig: () => { model: string; effort: AgyEffortLevel };
  private readonly updateAgyConfig: (
    input: SlackAgyConfigInput,
  ) => Promise<{ model: string; effort: AgyEffortLevel }>;
  private readonly getSlackPrefs?: () => MobileCompanionSlackPreferences;
  private readonly updateSlackPrefs?: (
    patch: SlackPreferencesPatch,
  ) => Promise<MobileCompanionSlackPreferences>;
  private readonly getSyncHours: () => SlackSyncHours;
  private readonly getCounts: () => SlackTodoCounts | null;
  private readonly now: () => number;
  private readonly allowLoopbackForTest: boolean;
  private readonly resolveClientIp: (req: IncomingMessage) => string | undefined;
  private readonly sseHeartbeatMs: number;
  private readonly retryIntervalMs: number;
  private readonly pairRateLimitWindowMs: number;
  private readonly pairRateLimitMax: number;

  private enabled: boolean;
  private disposed = false;
  private server: Server | null = null;
  private bindHost: string | null = null;
  private boundPort: number | null = null;
  private lastError: string | null = null;
  private activePairing: ActivePairingState | null = null;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private sseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private clipboardPollTimer: ReturnType<typeof setTimeout> | null = null;
  private clipboardUnchangedTicks = 0;
  private activeAppPollTimer: ReturnType<typeof setTimeout> | null = null;
  private activeAppFocusFollowupTimer: ReturnType<typeof setTimeout> | null = null;
  private activeAppUnchangedTicks = 0;
  private activeAppRefreshPromise: Promise<MacActiveApp | null> | null = null;
  private activeAppRefreshQueued = false;
  private lastActiveApp: MacActiveApp | null = null;
  private lastActiveAppFingerprint = '';
  private activeAppBroadcastSeq = 0;
  private pendingClipboardRestore: PendingClipboardRestore | null = null;
  private clipboardRev = 0;
  private clipboardUpdatedAt = 0;
  private clipboardFingerprint = '';
  private clipboardInitialized = false;
  private cachedClipboardProbeToken: string | null = null;
  private cachedClipboardSnapshot: ClipboardSnapshot | null = null;
  private devices = new Map<string, StoredMobileDeviceRecord>();
  private readonly lastUsedPersistedAt = new Map<string, number>();
  private readonly sseClients = new Map<string, SseClientEntry>();
  private readonly pairRateHits = new Map<string, number[]>();

  private lifecycleQueue: Promise<void> = Promise.resolve();
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(options: MobileCompanionServerOptions) {
    this.devicesFilePath = join(options.userDataPath, DEVICES_FILENAME);
    this.mobileUpdatesDir = options.mobileUpdatesDir ?? defaultMobileUpdatesDir();
    this.dropStore =
      options.dropStore ??
      new MobileDropStore({
        storageDir: defaultMobileDropStorageDir(options.userDataPath),
        now: options.now,
      });
    this.macWindowControl = options.macWindowControl ?? new MacWindowControl();
    this.ownsMacPowerControl = options.macPowerControl === undefined;
    this.macPowerControl = options.macPowerControl ?? new MacPowerControl({ now: options.now });
    this.macFsBrowser = options.macFsBrowser;
    this.localImBridge = options.localImBridge;
    this.passwordVault = options.passwordVault;
    this.clipboardAdapter = options.clipboardAdapter ?? createNoopClipboardAdapter();
    this.openExternalUrlFn = options.openExternalUrl ?? (async () => undefined);
    this.onBridgeEvent = options.onBridgeEvent;
    this.onMobileDropReceived = options.onMobileDropReceived;
    this.clipboardPollIntervalMs = options.clipboardPollIntervalMs ?? DEFAULT_CLIPBOARD_POLL_MS;
    this.activeAppPollIntervalMs = options.activeAppPollIntervalMs ?? DEFAULT_ACTIVE_APP_POLL_MS;
    this.configuredPort = options.port ?? DEFAULT_MOBILE_COMPANION_PORT;
    this.enabled = options.enabled ?? false;
    const explicitMacName = options.macName?.trim();
    this.macName =
      explicitMacName && explicitMacName.length > 0 ? explicitMacName : defaultMacName();
    this.resolveBindHost = options.resolveBindHost;
    this.slackInboxService = options.slackInboxService;
    this.runTrackedSlackOp = options.runTrackedSlackOp ?? ((op) => op());
    this.getAgyConfig = options.getAgyConfig;
    this.updateAgyConfig = options.updateAgyConfig;
    this.getSlackPrefs = options.getSlackPrefs;
    this.updateSlackPrefs = options.updateSlackPrefs;
    this.getSyncHours = options.getSyncHours;
    this.getCounts = options.getCounts;
    this.now = options.now ?? (() => Date.now());
    this.allowLoopbackForTest = options.allowLoopbackForTest === true;
    this.resolveClientIp = options.resolveClientIp ?? ((req) => req.socket.remoteAddress);
    this.sseHeartbeatMs = options.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    this.pairRateLimitWindowMs =
      options.pairRateLimitWindowMs ?? DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS;
    this.pairRateLimitMax = options.pairRateLimitMax ?? DEFAULT_PAIR_RATE_LIMIT_MAX;

    if (explicitMacName && explicitMacName.length > 0) {
      this.macNameReady = Promise.resolve();
    } else {
      const resolver = options.resolveMacName ?? resolveCachedMacComputerName;
      this.macNameReady = Promise.resolve()
        .then(() => resolver())
        .then((resolved) => {
          const trimmed = resolved?.trim();
          if (!this.disposed && trimmed && trimmed.length > 0) {
            this.macName = trimmed;
          }
        })
        .catch(() => undefined);
    }

    this.devices = loadPairedDevicesSync(this.devicesFilePath);
  }

  get devicesPath(): string {
    return this.devicesFilePath;
  }

  getStatus(): MobileCompanionStatus {
    this.pruneExpiredPairing();
    const pairedDevices: MobilePairedDevice[] = Array.from(this.devices.values())
      .map((record) => ({
        id: record.id,
        name: record.name,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);

    return {
      enabled: this.enabled,
      running: this.server !== null && this.server.listening,
      bindHost: this.bindHost,
      port: this.getActivePort(),
      macName: this.macName,
      error: this.lastError,
      pairedDevices,
      activePairing: this.activePairing ? { ...this.activePairing.session } : null,
      connectedClients: this.sseClients.size,
    };
  }

  async setEnabled(enabled: boolean): Promise<MobileCompanionStatus> {
    await this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return;
      }
      this.enabled = enabled;
      if (enabled) {
        await this.startInternal();
      } else {
        this.clearRetryTimer();
        this.lastError = null;
        await this.stopInternal();
      }
    });
    return this.getStatus();
  }

  async reconcile(): Promise<MobileCompanionStatus> {
    if (this.enabled && !this.disposed) {
      await this.start();
    }
    return this.getStatus();
  }

  async handleSystemResume(): Promise<MobileCompanionStatus> {
    this.disconnectAllSseClients();
    return this.reconcile();
  }

  async start(): Promise<MobileCompanionStatus> {
    await this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return;
      }
      await this.startInternal();
    });
    return this.getStatus();
  }

  async stop(): Promise<MobileCompanionStatus> {
    await this.enqueueLifecycle(async () => {
      this.clearRetryTimer();
      await this.stopInternal();
    });
    return this.getStatus();
  }

  async createPairingSession(): Promise<MobilePairingResult> {
    if (!this.enabled) {
      return {
        ok: false,
        message: '请先开启移动端联机服务',
        status: this.getStatus(),
      };
    }

    if (!this.isRunning()) {
      await this.start();
    }

    if (!this.isRunning() || this.bindHost === null) {
      return {
        ok: false,
        message: this.lastError ?? TAILNET_BIND_ERROR_MESSAGE,
        status: this.getStatus(),
      };
    }

    await this.macNameReady;

    const session = buildMobilePairingSession({
      host: this.bindHost,
      port: this.getActivePort(),
      macName: this.macName,
      nowMs: this.now(),
    });

    this.activePairing = {
      session,
      failedAttempts: 0,
    };

    return {
      ok: true,
      pairing: { ...session },
      status: this.getStatus(),
    };
  }

  async revokeDevice(deviceId: string): Promise<MobileCompanionStatus> {
    const trimmed = deviceId.trim();
    if (trimmed.length === 0) {
      return this.getStatus();
    }
    const existed = this.devices.delete(trimmed);
    this.lastUsedPersistedAt.delete(trimmed);
    this.disconnectSseClientsForDevice(trimmed);
    if (existed) {
      await this.persistDevices();
    }
    return this.getStatus();
  }

  async revokeAllDevices(): Promise<MobileCompanionStatus> {
    const hadDevices = this.devices.size > 0;
    this.devices.clear();
    this.lastUsedPersistedAt.clear();
    this.disconnectAllSseClients();
    if (hadDevices) {
      await this.persistDevices();
    }
    return this.getStatus();
  }

  private notifyDesktopBridgeEvent(event: MobileBridgePushEvent): void {
    try {
      this.onBridgeEvent?.(event);
    } catch {
      // Isolate desktop listener errors from companion HTTP/SSE paths
    }
  }

  private emitCompanionStatusChanged(): void {
    this.notifyDesktopBridgeEvent({
      type: 'companion_status_changed',
      connectedClients: this.sseClients.size,
      running: this.isRunning(),
    });
  }

  broadcastSlackEvent(event: SlackPushEvent): void {
    if (this.sseClients.size === 0) {
      return;
    }
    const payload = `event: slack\ndata: ${JSON.stringify(event)}\n\n`;
    this.writeSsePayload(payload);
  }

  broadcastBridgeEvent(event: MobileBridgePushEvent): void {
    if (event.type === 'active_app_changed') {
      if (!this.hasBridgeSseClient()) {
        return;
      }
      const payload = `event: bridge\ndata: ${JSON.stringify(event)}\n\n`;
      this.writeSsePayload(payload, (entry) => entry.channel === 'bridge');
      return;
    }
    this.notifyDesktopBridgeEvent(event);
    if (
      event.type === 'companion_status_changed' ||
      event.type === 'preferences_updated' ||
      event.type === 'tunnels_updated'
    ) {
      return;
    }
    if (this.sseClients.size === 0) {
      return;
    }
    const payload = `event: bridge\ndata: ${JSON.stringify(event)}\n\n`;
    this.writeSsePayload(payload);
  }

  private hasBridgeSseClient(): boolean {
    for (const entry of this.sseClients.values()) {
      if (entry.channel === 'bridge') {
        return true;
      }
    }
    return false;
  }

  broadcastImEvent(event: LocalImPushEvent): void {
    if (this.sseClients.size === 0) {
      return;
    }
    const payload = formatImSseEventPayload(event);
    if (!payload) {
      return;
    }
    // Multiplex IM events strictly onto /api/v1/bridge/events clients (never onto /api/v1/slack/events)
    this.writeSsePayload(payload, (entry) => entry.channel === 'bridge');
  }

  broadcastVaultUpdated(meta: VaultUpdatedMeta): void {
    if (this.disposed || !this.hasBridgeSseClient()) {
      return;
    }
    const payload = `event: vault_updated\ndata: ${JSON.stringify({
      vaultId: meta.vaultId,
      keyEpoch: meta.keyEpoch,
      revision: meta.revision,
      updatedAt: meta.updatedAt,
    })}\n\n`;
    // Broadcast opaque vault revision metadata strictly onto /api/v1/bridge/events (zero secrets)
    this.writeSsePayload(payload, (entry) => entry.channel === 'bridge');
  }

  listDrops(): MobileDropItem[] {
    return this.dropStore.listItems();
  }

  async sendDesktopTextDrop(input: MobileDropSendTextInput): Promise<MobileDropActionResult> {
    const result = await this.dropStore.createTextDrop({
      direction: 'mac_to_mobile',
      text: input.text,
      kind: input.kind,
      title: input.title,
    });
    if (!result.ok) {
      return { ok: false, message: result.message };
    }
    this.broadcastBridgeEvent({ type: 'drop_created', item: result.item });
    return { ok: true, item: result.item };
  }

  async sendDesktopClipboardDrop(): Promise<MobileDropActionResult> {
    let text = '';
    try {
      text = this.clipboardAdapter.readText();
    } catch {
      text = '';
    }
    const trimmed = text.trim();
    if (trimmed.length > 0) {
      if (this.passwordVault?.isClipboardTextConcealed?.(text)) {
        return { ok: false, message: '当前剪贴板为密码库敏感内容，已禁止同步发送' };
      }
      return this.sendDesktopTextDrop({ text: trimmed });
    }

    let img: BridgeClipboardImageData | null = null;
    try {
      img = this.clipboardAdapter.readImage();
    } catch {
      img = null;
    }
    if (img && img.pngBytes.length > 0) {
      const staged = await this.dropStore.stageBufferForMobile({
        buffer: img.pngBytes,
        fileName: formatClipboardImageFileName(this.now()),
        mime: 'image/png',
        title: `Mac 剪贴板图片 (${img.width}×${img.height})`,
      });
      if (!staged.ok) {
        return { ok: false, message: staged.message };
      }
      this.broadcastBridgeEvent({ type: 'drop_created', item: staged.item });
      return { ok: true, item: staged.item };
    }

    return { ok: false, message: '当前 Mac 剪贴板为空（无文字或图片）' };
  }

  async sendDesktopFilesDrop(filePaths: readonly string[]): Promise<MobileDropBatchSendResult> {
    if (filePaths.length === 0) {
      return { ok: false, message: '请至少选择一个文件' };
    }
    const items: MobileDropItem[] = [];
    const failed: Array<{ filePath: string; message: string }> = [];

    for (const filePath of filePaths) {
      const staged = await this.dropStore.stageLocalFileForMobile(filePath);
      if (staged.ok) {
        items.push(staged.item);
        this.broadcastBridgeEvent({ type: 'drop_created', item: staged.item });
      } else {
        failed.push({ filePath, message: staged.message });
      }
    }

    if (items.length === 0) {
      return {
        ok: false,
        message: failed[0]?.message ?? '发送文件失败',
      };
    }

    return { ok: true, items, failed };
  }

  async deleteDrop(dropId: string): Promise<ActionResult> {
    const trimmed = dropId.trim();
    const { deleted } = await this.dropStore.deleteDrop(trimmed);
    if (!deleted) {
      return { ok: false, message: '随手传记录不存在' };
    }
    this.broadcastBridgeEvent({ type: 'drop_deleted', id: trimmed });
    return { ok: true };
  }

  async resolveDropFileForReveal(
    dropId: string,
  ): Promise<
    { readonly ok: true; readonly filePath: string } | { readonly ok: false; readonly message: string }
  > {
    return this.dropStore.resolveFileForReveal(dropId.trim());
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.enabled = false;
    this.clearRetryTimer();
    this.clearSseHeartbeatTimer();
    this.clearClipboardPollTimer();
    this.clearActiveAppPollTimer(true);
    this.cachedClipboardSnapshot = null;
    this.cachedClipboardProbeToken = null;
    this.clearClipboardRestoreTimer();
    if (this.ownsMacPowerControl) {
      this.macPowerControl.dispose();
    }
    this.activePairing = null;
    this.disconnectAllSseClients();

    // Wait for any in-flight start/stop lifecycle operation before finalizing server teardown
    await this.lifecycleQueue.catch(() => undefined);
    this.disconnectAllSseClients();

    const existingServer = this.server;
    this.server = null;
    this.bindHost = null;
    this.boundPort = null;

    if (existingServer) {
      await new Promise<void>((resolve) => {
        existingServer.close(() => {
          resolve();
        });
        if (typeof existingServer.closeAllConnections === 'function') {
          existingServer.closeAllConnections();
        }
      });
    }
    await Promise.allSettled([
      this.dropStore.drainWrites(),
      this.persistQueue.catch(() => undefined),
    ]);
  }

  // -------------------------------------------------------------------------
  // Active Foreground Mac App Polling & SSE Notification
  // -------------------------------------------------------------------------

  private clearActiveAppPollTimer(resetCachedState = false): void {
    if (this.activeAppPollTimer !== null) {
      clearTimeout(this.activeAppPollTimer);
      this.activeAppPollTimer = null;
    }
    if (this.activeAppFocusFollowupTimer !== null) {
      clearTimeout(this.activeAppFocusFollowupTimer);
      this.activeAppFocusFollowupTimer = null;
    }
    this.activeAppUnchangedTicks = 0;
    if (resetCachedState) {
      this.activeAppRefreshQueued = false;
      this.lastActiveApp = null;
      this.lastActiveAppFingerprint = '';
    }
  }

  private canPollActiveApp(): boolean {
    return (
      !this.disposed &&
      this.activeAppPollIntervalMs > 0 &&
      typeof this.macWindowControl.getActiveApp === 'function' &&
      this.hasBridgeSseClient()
    );
  }

  private resolveNextActiveAppPollDelayMs(): number {
    const base = this.activeAppPollIntervalMs;
    if (this.activeAppUnchangedTicks < ACTIVE_APP_POLL_IDLE_THRESHOLD_TICKS) {
      return base;
    }
    return Math.min(
      ACTIVE_APP_POLL_MAX_BACKOFF_MS,
      Math.max(base, base * ACTIVE_APP_POLL_BACKOFF_MULTIPLIER),
    );
  }

  private scheduleNextActiveAppPoll(): void {
    if (this.activeAppPollTimer !== null) {
      clearTimeout(this.activeAppPollTimer);
      this.activeAppPollTimer = null;
    }
    if (!this.canPollActiveApp()) {
      return;
    }
    const delayMs = this.resolveNextActiveAppPollDelayMs();
    this.activeAppPollTimer = setTimeout(() => {
      this.activeAppPollTimer = null;
      if (!this.canPollActiveApp()) {
        this.clearActiveAppPollTimer();
        return;
      }
      void this.pollActiveAppTick().finally(() => {
        if (this.canPollActiveApp()) {
          this.scheduleNextActiveAppPoll();
        }
      });
    }, delayMs);
    this.activeAppPollTimer.unref();
  }

  private syncActiveAppPollTimer(): void {
    if (!this.canPollActiveApp()) {
      this.clearActiveAppPollTimer();
      return;
    }
    if (this.activeAppPollTimer !== null) {
      return;
    }
    this.scheduleNextActiveAppPoll();
  }

  private resetActiveAppPollBackoff(): void {
    const wasBackedOff = this.activeAppUnchangedTicks >= ACTIVE_APP_POLL_IDLE_THRESHOLD_TICKS;
    this.activeAppUnchangedTicks = 0;
    if (!this.canPollActiveApp()) {
      if (this.activeAppPollTimer !== null) {
        this.clearActiveAppPollTimer();
      }
      return;
    }
    if (this.activeAppPollTimer === null || wasBackedOff) {
      this.scheduleNextActiveAppPoll();
    }
  }

  private buildActiveAppFingerprint(app: MacActiveApp): string {
    return `${app.pid}:${app.bundleId}:${app.appName}:${app.windowTitle}:${app.displayIndex ?? ''}:${app.displayOriginX ?? ''}:${app.displayOriginY ?? ''}:${app.displayCount ?? ''}`;
  }

  private toActiveAppChangedEvent(app: MacActiveApp): MobileBridgePushEvent {
    return {
      type: 'active_app_changed',
      pid: app.pid,
      bundleId: app.bundleId,
      appName: app.appName,
      windowTitle: app.windowTitle,
      updatedAt: app.updatedAt,
      ...(app.displayIndex !== undefined ? { displayIndex: app.displayIndex } : {}),
      ...(app.displayId !== undefined ? { displayId: app.displayId } : {}),
      ...(app.displayOriginX !== undefined ? { displayOriginX: app.displayOriginX } : {}),
      ...(app.displayOriginY !== undefined ? { displayOriginY: app.displayOriginY } : {}),
      ...(app.displayCount !== undefined ? { displayCount: app.displayCount } : {}),
    };
  }

  private refreshActiveApp(
    emitIfChanged: boolean,
    queueIfInFlight = false,
  ): Promise<MacActiveApp | null> {
    if (this.disposed || typeof this.macWindowControl.getActiveApp !== 'function') {
      return Promise.resolve(this.lastActiveApp);
    }
    if (this.activeAppRefreshPromise !== null) {
      if (queueIfInFlight) {
        this.activeAppRefreshQueued = true;
        return this.activeAppRefreshPromise.then(() =>
          this.disposed ? null : this.refreshActiveApp(emitIfChanged, false),
        );
      }
      return this.activeAppRefreshPromise;
    }
    let run: Promise<MacActiveApp | null> | null = null;
    run = (async (): Promise<MacActiveApp | null> => {
      try {
        const app = await this.macWindowControl.getActiveApp!();
        if (this.disposed) {
          return null;
        }
        if (!app) {
          return this.lastActiveApp;
        }
        const fp = this.buildActiveAppFingerprint(app);
        const changed = fp !== this.lastActiveAppFingerprint;
        this.lastActiveApp = app;
        if (changed) {
          this.lastActiveAppFingerprint = fp;
          this.activeAppUnchangedTicks = 0;
          if (emitIfChanged) {
            this.activeAppBroadcastSeq += 1;
            this.broadcastBridgeEvent(this.toActiveAppChangedEvent(app));
          }
        } else if (this.activeAppUnchangedTicks < ACTIVE_APP_POLL_IDLE_THRESHOLD_TICKS) {
          this.activeAppUnchangedTicks += 1;
        }
        return app;
      } catch {
        return this.lastActiveApp;
      } finally {
        if (this.activeAppRefreshPromise === run) {
          this.activeAppRefreshPromise = null;
        }
        if (this.activeAppRefreshQueued && !this.disposed) {
          this.activeAppRefreshQueued = false;
          void this.refreshActiveApp(true, false).catch(() => undefined);
        }
      }
    })();
    this.activeAppRefreshPromise = run;
    return run;
  }

  private schedulePostFocusActiveAppRefresh(): void {
    this.macWindowControl.invalidateActiveAppCache?.();
    this.resetActiveAppPollBackoff();
    void this.refreshActiveApp(true, true).catch(() => undefined);
    if (this.activeAppFocusFollowupTimer !== null) {
      clearTimeout(this.activeAppFocusFollowupTimer);
      this.activeAppFocusFollowupTimer = null;
    }
    if (!this.canPollActiveApp()) {
      return;
    }
    this.activeAppFocusFollowupTimer = setTimeout(() => {
      this.activeAppFocusFollowupTimer = null;
      if (!this.disposed && this.hasBridgeSseClient()) {
        void this.refreshActiveApp(true, false).catch(() => undefined);
      }
    }, 180);
    this.activeAppFocusFollowupTimer.unref();
  }

  private async pollActiveAppTick(): Promise<void> {
    await this.refreshActiveApp(true);
  }

  private async pushInitialActiveAppToClient(entry: SseClientEntry): Promise<void> {
    if (
      this.disposed ||
      entry.channel !== 'bridge' ||
      this.activeAppPollIntervalMs <= 0 ||
      typeof this.macWindowControl.getActiveApp !== 'function'
    ) {
      return;
    }
    const seqBefore = this.activeAppBroadcastSeq;
    const app = await this.refreshActiveApp(true);
    if (
      this.disposed ||
      !app ||
      this.activeAppBroadcastSeq !== seqBefore ||
      !this.sseClients.has(entry.id) ||
      entry.res.writableEnded ||
      entry.res.destroyed ||
      !entry.res.writable
    ) {
      return;
    }
    const payload = `event: bridge\ndata: ${JSON.stringify(this.toActiveAppChangedEvent(app))}\n\n`;
    try {
      entry.res.write(payload);
    } catch {
      this.removeSseClient(entry.id, true);
    }
  }

  // -------------------------------------------------------------------------
  // Clipboard Polling, Anti-Loop Fingerprinting & Quick-Input Auto-Restore
  // -------------------------------------------------------------------------

  private clearClipboardPollTimer(): void {
    if (this.clipboardPollTimer !== null) {
      clearTimeout(this.clipboardPollTimer);
      this.clipboardPollTimer = null;
    }
    this.clipboardUnchangedTicks = 0;
    this.cachedClipboardSnapshot = null;
    this.cachedClipboardProbeToken = null;
  }

  private resolveNextClipboardPollDelayMs(): number {
    const base = this.clipboardPollIntervalMs;
    if (this.clipboardUnchangedTicks < CLIPBOARD_POLL_IDLE_THRESHOLD_TICKS) {
      return base;
    }
    return Math.min(
      CLIPBOARD_POLL_MAX_BACKOFF_MS,
      Math.max(base, base * CLIPBOARD_POLL_BACKOFF_MULTIPLIER),
    );
  }

  private scheduleNextClipboardPoll(): void {
    if (this.clipboardPollTimer !== null) {
      clearTimeout(this.clipboardPollTimer);
      this.clipboardPollTimer = null;
    }
    if (this.disposed || this.sseClients.size === 0 || this.clipboardPollIntervalMs <= 0) {
      return;
    }
    const delayMs = this.resolveNextClipboardPollDelayMs();
    this.clipboardPollTimer = setTimeout(() => {
      this.clipboardPollTimer = null;
      if (this.disposed || this.sseClients.size === 0) {
        this.clearClipboardPollTimer();
        return;
      }
      this.pollClipboardTick();
      this.scheduleNextClipboardPoll();
    }, delayMs);
    this.clipboardPollTimer.unref();
  }

  private resetClipboardPollBackoff(): void {
    const wasBackedOff = this.clipboardUnchangedTicks >= CLIPBOARD_POLL_IDLE_THRESHOLD_TICKS;
    this.clipboardUnchangedTicks = 0;
    if (this.disposed || this.sseClients.size === 0 || this.clipboardPollIntervalMs <= 0) {
      if (this.clipboardPollTimer !== null) {
        this.clearClipboardPollTimer();
      }
      return;
    }
    if (!this.clipboardInitialized) {
      const initial = this.readClipboardSnapshot();
      this.clipboardFingerprint = initial.fingerprint;
      this.clipboardUpdatedAt = this.now();
      this.clipboardInitialized = true;
    }
    if (this.clipboardPollTimer === null || wasBackedOff) {
      this.scheduleNextClipboardPoll();
    }
  }

  private clearClipboardRestoreTimer(): void {
    if (this.pendingClipboardRestore !== null) {
      clearTimeout(this.pendingClipboardRestore.timer);
      this.pendingClipboardRestore = null;
    }
  }

  private capturePreviousClipboardForRestore(): PreviousClipboardPayload | null {
    const currentSnapshot = this.readClipboardSnapshot();
    const activePending = this.pendingClipboardRestore;
    if (
      activePending !== null &&
      this.clipboardRev === activePending.expectedRev &&
      currentSnapshot.fingerprint === activePending.expectedFingerprint
    ) {
      return activePending.previous;
    }

    let rawText = '';
    try {
      rawText = this.clipboardAdapter.readText();
    } catch {
      rawText = '';
    }
    if (rawText.length > 0) {
      if (Buffer.byteLength(rawText, 'utf8') > MAX_CLIPBOARD_RESTORE_TEXT_BYTES) {
        return null;
      }
      return { kind: 'text', text: rawText };
    }

    if (
      currentSnapshot.kind === 'image' &&
      currentSnapshot.pngBytes &&
      currentSnapshot.pngBytes.length > 0
    ) {
      if (currentSnapshot.pngBytes.length > MAX_CLIPBOARD_IMAGE_BYTES) {
        return null;
      }
      return { kind: 'image', pngBytes: Buffer.from(currentSnapshot.pngBytes) };
    }

    return { kind: 'empty' };
  }

  private executePendingClipboardRestore(entry: PendingClipboardRestore): void {
    if (this.disposed || this.pendingClipboardRestore !== entry) {
      return;
    }
    this.pendingClipboardRestore = null;

    if (this.clipboardRev !== entry.expectedRev) {
      return;
    }

    const liveSnapshot = this.readClipboardSnapshot();
    if (liveSnapshot.fingerprint !== entry.expectedFingerprint) {
      return;
    }

    try {
      if (entry.previous.kind === 'text') {
        this.clipboardAdapter.writeText(entry.previous.text);
      } else if (entry.previous.kind === 'image') {
        const writeRes = this.clipboardAdapter.writeImage(entry.previous.pngBytes);
        if (!writeRes.ok) {
          return;
        }
      } else {
        this.clipboardAdapter.writeText('');
      }
    } catch {
      return;
    }

    this.cachedClipboardProbeToken = null;
    this.cachedClipboardSnapshot = null;
    const restoredSnapshot = this.readClipboardSnapshot();
    this.clipboardRev += 1;
    this.clipboardUpdatedAt = this.now();
    this.clipboardFingerprint = restoredSnapshot.fingerprint;
    this.clipboardInitialized = true;
    this.resetClipboardPollBackoff();
  }

  private readClipboardChangeToken(): string | null {
    if (typeof this.clipboardAdapter.getChangeToken !== 'function') {
      return null;
    }
    try {
      return this.clipboardAdapter.getChangeToken();
    } catch {
      return null;
    }
  }

  private syncClipboardPollTimer(): void {
    if (this.disposed || this.sseClients.size === 0 || this.clipboardPollIntervalMs <= 0) {
      this.clearClipboardPollTimer();
      return;
    }
    if (this.clipboardPollTimer !== null) {
      return;
    }
    if (!this.clipboardInitialized) {
      const initial = this.readClipboardSnapshot();
      this.clipboardFingerprint = initial.fingerprint;
      this.clipboardUpdatedAt = this.now();
      this.clipboardInitialized = true;
    }
    this.scheduleNextClipboardPoll();
  }

  private readClipboardSnapshot(): ClipboardSnapshot {
    const probeToken = this.readClipboardChangeToken();
    if (
      probeToken !== null &&
      probeToken === this.cachedClipboardProbeToken &&
      this.cachedClipboardSnapshot !== null
    ) {
      return this.cachedClipboardSnapshot;
    }

    let text = '';
    try {
      text = this.clipboardAdapter.readText();
    } catch {
      text = '';
    }
    if (text.length > 0) {
      if (this.passwordVault?.isClipboardTextConcealed?.(text)) {
        const concealedSnapshot: ClipboardSnapshot = {
          kind: 'empty',
          fingerprint: 'empty',
        };
        this.cachedClipboardProbeToken = probeToken;
        this.cachedClipboardSnapshot = concealedSnapshot;
        return concealedSnapshot;
      }
      const textBytes = Buffer.byteLength(text, 'utf8');
      const clampedText = clampUtf8Text(text, MAX_CLIPBOARD_TEXT_BYTES);
      const snapshot: ClipboardSnapshot = {
        kind: 'text',
        fingerprint: `text:${sha256Hex(text)}`,
        text: clampedText,
        textLength: textBytes,
      };
      this.cachedClipboardProbeToken = probeToken;
      this.cachedClipboardSnapshot = snapshot;
      return snapshot;
    }

    let img: BridgeClipboardImageData | null = null;
    try {
      img = this.clipboardAdapter.readImage();
    } catch {
      img = null;
    }
    if (img && img.pngBytes.length > 0) {
      const imgHash = createHash('sha256').update(img.pngBytes).digest('hex');
      const snapshot: ClipboardSnapshot = {
        kind: 'image',
        fingerprint: `image:${imgHash}`,
        imageBytes: img.pngBytes.length,
        pngBytes: img.pngBytes,
      };
      this.cachedClipboardProbeToken = probeToken;
      this.cachedClipboardSnapshot = snapshot;
      return snapshot;
    }

    const emptySnapshot: ClipboardSnapshot = {
      kind: 'empty',
      fingerprint: 'empty',
    };
    this.cachedClipboardProbeToken = probeToken;
    this.cachedClipboardSnapshot = emptySnapshot;
    return emptySnapshot;
  }

  private syncClipboardFromAdapter(emitIfChanged: boolean): {
    readonly state: MobileClipboardState;
    readonly pngBytes?: Buffer;
    readonly changed: boolean;
  } {
    const snapshot = this.readClipboardSnapshot();
    const nowMs = this.now();
    let changed = false;

    if (!this.clipboardInitialized) {
      this.clipboardFingerprint = snapshot.fingerprint;
      this.clipboardUpdatedAt = nowMs;
      this.clipboardInitialized = true;
      if (snapshot.kind !== 'empty' && this.clipboardRev === 0) {
        this.clipboardRev = 1;
      }
    } else if (snapshot.fingerprint !== this.clipboardFingerprint) {
      changed = true;
      this.clipboardRev += 1;
      this.clipboardUpdatedAt = nowMs;
      this.clipboardFingerprint = snapshot.fingerprint;
      if (emitIfChanged) {
        this.emitClipboardChanged(snapshot, 'mac');
      }
    }

    const state: MobileClipboardState = {
      kind: snapshot.kind,
      rev: this.clipboardRev,
      updatedAt: this.clipboardUpdatedAt,
      ...(snapshot.kind === 'text'
        ? { text: snapshot.text, textLength: snapshot.textLength }
        : {}),
      ...(snapshot.kind === 'image'
        ? { imageMime: 'image/png', imageBytes: snapshot.imageBytes }
        : {}),
    };
    return { state, pngBytes: snapshot.pngBytes, changed };
  }

  private pollClipboardTick(): void {
    let changed = false;
    try {
      changed = this.syncClipboardFromAdapter(true).changed;
    } catch {
      // Never let a transient OS pasteboard error break the poll loop
    }
    if (changed) {
      this.clipboardUnchangedTicks = 0;
    } else if (this.clipboardUnchangedTicks < CLIPBOARD_POLL_IDLE_THRESHOLD_TICKS) {
      this.clipboardUnchangedTicks += 1;
    }
  }

  private emitClipboardChanged(snapshot: ClipboardSnapshot, source: MobileClipboardSource): void {
    this.broadcastBridgeEvent({
      type: 'clipboard_changed',
      kind: snapshot.kind,
      rev: this.clipboardRev,
      updatedAt: this.clipboardUpdatedAt,
      source,
      ...(snapshot.kind === 'text'
        ? { text: snapshot.text, textLength: snapshot.textLength }
        : {}),
      ...(snapshot.kind === 'image' ? { imageBytes: snapshot.imageBytes } : {}),
    });
  }

  private writeClipboardTextFromMobile(
    text: string,
    restorePreviousAfterMs?: number,
  ): {
    readonly rev: number;
    readonly updatedAt: number;
    readonly restoreScheduled: boolean;
  } {
    const wantsRestore =
      restorePreviousAfterMs !== undefined && restorePreviousAfterMs > 0 && !this.disposed;
    const previousPayload = wantsRestore ? this.capturePreviousClipboardForRestore() : null;

    this.clearClipboardRestoreTimer();
    this.clipboardAdapter.writeText(text);
    const nowMs = this.now();
    const textBytes = Buffer.byteLength(text, 'utf8');
    const snapshot: ClipboardSnapshot =
      text.length > 0
        ? {
            kind: 'text',
            fingerprint: `text:${sha256Hex(text)}`,
            text: clampUtf8Text(text, MAX_CLIPBOARD_TEXT_BYTES),
            textLength: textBytes,
          }
        : {
            kind: 'empty',
            fingerprint: 'empty',
          };

    this.clipboardRev += 1;
    this.clipboardUpdatedAt = nowMs;
    this.clipboardFingerprint = snapshot.fingerprint;
    this.clipboardInitialized = true;
    this.cachedClipboardSnapshot = snapshot;
    this.cachedClipboardProbeToken = this.readClipboardChangeToken();
    this.resetClipboardPollBackoff();
    this.emitClipboardChanged(snapshot, 'mobile');

    let restoreScheduled = false;
    if (wantsRestore && previousPayload !== null && restorePreviousAfterMs !== undefined) {
      const expectedRev = this.clipboardRev;
      const expectedFingerprint = snapshot.fingerprint;
      const entry: PendingClipboardRestore = {
        timer: setTimeout(() => {
          this.executePendingClipboardRestore(entry);
        }, restorePreviousAfterMs),
        expectedRev,
        expectedFingerprint,
        previous: previousPayload,
      };
      entry.timer.unref();
      this.pendingClipboardRestore = entry;
      restoreScheduled = true;
    }

    return {
      rev: this.clipboardRev,
      updatedAt: this.clipboardUpdatedAt,
      restoreScheduled,
    };
  }

  private writeClipboardImageFromMobile(rawBytes: Buffer):
    | {
        readonly ok: true;
        readonly rev: number;
        readonly bytes: number;
        readonly width: number;
        readonly height: number;
      }
    | { readonly ok: false; readonly message: string } {
    this.clearClipboardRestoreTimer();
    const written = this.clipboardAdapter.writeImage(rawBytes);
    if (!written.ok) {
      return written;
    }

    let readBackPng: Buffer | null = null;
    try {
      readBackPng = this.clipboardAdapter.readImage()?.pngBytes ?? null;
    } catch {
      readBackPng = null;
    }
    const fingerprintSource = readBackPng && readBackPng.length > 0 ? readBackPng : rawBytes;
    const imgHash = createHash('sha256').update(fingerprintSource).digest('hex');
    const nowMs = this.now();
    const snapshot: ClipboardSnapshot = {
      kind: 'image',
      fingerprint: `image:${imgHash}`,
      imageBytes: fingerprintSource.length,
      pngBytes: fingerprintSource,
    };

    this.clipboardRev += 1;
    this.clipboardUpdatedAt = nowMs;
    this.clipboardFingerprint = snapshot.fingerprint;
    this.clipboardInitialized = true;
    this.cachedClipboardSnapshot = snapshot;
    this.cachedClipboardProbeToken = this.readClipboardChangeToken();
    this.resetClipboardPollBackoff();
    this.emitClipboardChanged(snapshot, 'mobile');

    return {
      ok: true,
      rev: this.clipboardRev,
      bytes: rawBytes.length,
      width: written.width,
      height: written.height,
    };
  }

  // -------------------------------------------------------------------------
  // Server Lifecycle & Network Guarding
  // -------------------------------------------------------------------------

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private ensureRetryTimerIfNeeded(): void {
    if (this.disposed || !this.enabled || this.isRunning()) {
      this.clearRetryTimer();
      return;
    }
    if (this.retryTimer !== null || this.retryIntervalMs <= 0) {
      return;
    }
    this.retryTimer = setInterval(() => {
      if (this.disposed || !this.enabled || this.isRunning()) {
        this.clearRetryTimer();
        return;
      }
      void this.start().catch(() => undefined);
    }, this.retryIntervalMs);
    this.retryTimer.unref();
  }

  private isRunning(): boolean {
    return this.server !== null && this.server.listening;
  }

  private getActivePort(): number {
    if (this.boundPort !== null && this.boundPort >= 1024 && this.boundPort <= 65535) {
      return this.boundPort;
    }
    return this.configuredPort >= 1024 && this.configuredPort <= 65535
      ? this.configuredPort
      : DEFAULT_MOBILE_COMPANION_PORT;
  }

  private isAllowedHost(host: string): boolean {
    if (isTailnetIpv4(host)) {
      return true;
    }
    return this.allowLoopbackForTest && isLoopbackIp(host);
  }

  private isAllowedSourceIp(rawIp: string | undefined): boolean {
    if (!rawIp) {
      return false;
    }
    if (isTailnetIpv4(rawIp)) {
      return true;
    }
    return this.allowLoopbackForTest && isLoopbackIp(rawIp);
  }

  private async startInternal(): Promise<void> {
    if (this.disposed) {
      return;
    }
    let rawHost: string | null = null;
    try {
      rawHost = await this.resolveBindHost();
    } catch {
      rawHost = null;
    }

    if (this.disposed) {
      return;
    }

    const candidateHost = typeof rawHost === 'string' ? rawHost.trim() : '';
    if (candidateHost.length === 0 || !this.isAllowedHost(candidateHost)) {
      await this.stopInternal();
      this.lastError = TAILNET_BIND_ERROR_MESSAGE;
      this.ensureRetryTimerIfNeeded();
      return;
    }

    const normalizedHost = stripIpv4MappedPrefix(candidateHost);

    if (this.isRunning() && this.bindHost === normalizedHost) {
      this.lastError = null;
      this.clearRetryTimer();
      return;
    }

    await this.stopInternal();

    if (this.disposed) {
      return;
    }

    const httpServer = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            ok: false,
            error: 'internal_error',
            message: redactSlackTokens(err instanceof Error ? err.message : '服务端内部错误'),
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    httpServer.requestTimeout = 0;
    httpServer.keepAliveTimeout = 45_000;
    httpServer.headersTimeout = 50_000;

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          httpServer.off('listening', onListening);
          reject(err);
        };
        const onListening = (): void => {
          httpServer.off('error', onError);
          resolve();
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(this.configuredPort, normalizedHost);
      });
    } catch (err: unknown) {
      try {
        httpServer.close();
      } catch {
        // Ignore close errors on failed bind
      }
      this.server = null;
      this.bindHost = null;
      this.boundPort = null;
      this.lastError = redactSlackTokens(
        err instanceof Error
          ? `无法在 ${normalizedHost}:${this.configuredPort} 启动服务: ${err.message}`
          : `无法在 ${normalizedHost}:${this.configuredPort} 启动服务`,
      );
      this.ensureRetryTimerIfNeeded();
      return;
    }

    if (this.disposed) {
      httpServer.close();
      return;
    }

    httpServer.on('error', (err: Error) => {
      this.lastError = redactSlackTokens(`服务运行异常: ${err.message}`);
    });

    const address = httpServer.address();
    const resolvedPort =
      address && typeof address === 'object' ? address.port : this.configuredPort;

    this.server = httpServer;
    this.bindHost = normalizedHost;
    this.boundPort = resolvedPort;
    this.lastError = null;
    this.clearRetryTimer();
    this.emitCompanionStatusChanged();
  }

  private async stopInternal(): Promise<void> {
    const wasRunning = this.isRunning();
    this.activePairing = null;
    this.clearSseHeartbeatTimer();
    this.clearClipboardPollTimer();
    this.clearActiveAppPollTimer(true);
    this.cachedClipboardSnapshot = null;
    this.cachedClipboardProbeToken = null;
    this.clearClipboardRestoreTimer();
    this.disconnectAllSseClients();
    const existingServer = this.server;
    this.server = null;
    this.bindHost = null;
    this.boundPort = null;

    if (!existingServer) {
      if (wasRunning) {
        this.emitCompanionStatusChanged();
      }
      return;
    }

    await new Promise<void>((resolve) => {
      existingServer.close(() => {
        resolve();
      });
      if (typeof existingServer.closeAllConnections === 'function') {
        existingServer.closeAllConnections();
      }
    });
    this.emitCompanionStatusChanged();
  }

  private enqueueLifecycle(task: () => Promise<void>): Promise<void> {
    const run = this.lifecycleQueue.then(task, task);
    this.lifecycleQueue = run.catch(() => undefined);
    return run;
  }

  private persistDevices(): Promise<void> {
    const run = this.persistQueue.then(() =>
      persistPairedDevicesAtomic(this.devicesFilePath, this.devices),
    );
    this.persistQueue = run.catch(() => undefined);
    return run;
  }

  private pruneExpiredPairing(): void {
    if (this.activePairing && this.now() >= this.activePairing.session.expiresAt) {
      this.activePairing = null;
    }
  }

  private isAllowedHostHeader(rawHost: string | undefined): boolean {
    return isAllowedCompanionHostHeader(rawHost, {
      bindHost: this.bindHost,
      boundPort: this.boundPort ?? this.configuredPort,
      allowLoopbackForTest: this.allowLoopbackForTest,
    });
  }

  // -------------------------------------------------------------------------
  // HTTP Request Middleware & Modular Route Dispatch
  // -------------------------------------------------------------------------

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const clientIp = this.resolveClientIp(req);
    if (!this.isAllowedSourceIp(clientIp)) {
      sendJson(res, 403, {
        ok: false,
        error: 'forbidden_origin',
        message: '仅允许来自 Tailnet (100.64.0.0/10) 的连接访问',
      });
      return;
    }

    const originHeader = firstHeaderString(req.headers.origin)?.trim();
    const secFetchSite = firstHeaderString(req.headers['sec-fetch-site'])?.trim();
    if ((originHeader && originHeader.length > 0) || (secFetchSite && secFetchSite.length > 0)) {
      req.resume();
      sendJson(res, 403, {
        ok: false,
        error: 'forbidden_browser_origin',
        message: '拒绝来自浏览器跨站上下文的请求',
      });
      return;
    }

    const hostHeader = firstHeaderString(req.headers.host);
    if (!this.isAllowedHostHeader(hostHeader)) {
      req.resume();
      sendJson(res, 403, {
        ok: false,
        error: 'forbidden_host',
        message: '请求 Host 与伴侣监听地址不匹配',
      });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_url',
        message: '请求路径无效',
      });
      return;
    }

    const pathname = parsedUrl.pathname;

    // Unauthenticated endpoint (still Tailnet-only + rate-limited + 6-digit single-use code)
    if (pathname === '/api/v1/pair') {
      if (method !== 'POST') {
        sendJson(res, 405, {
          ok: false,
          error: 'method_not_allowed',
          message: '仅支持 POST 请求',
        });
        return;
      }
      await handleCompanionPairRequest(
        {
          checkRateLimit: (ip) =>
            checkPairRateLimit({
              pairRateHits: this.pairRateHits,
              rawIp: ip,
              nowMs: this.now(),
              windowMs: this.pairRateLimitWindowMs,
              maxHits: this.pairRateLimitMax,
            }),
          pruneExpiredPairing: () => this.pruneExpiredPairing(),
          getActivePairing: () => this.activePairing,
          clearActivePairing: () => {
            this.activePairing = null;
          },
          getMacName: () => this.macName,
          now: this.now,
          devices: this.devices,
          lastUsedPersistedAt: this.lastUsedPersistedAt,
          persistDevices: () => this.persistDevices(),
        },
        req,
        res,
        clientIp ?? 'unknown',
      );
      return;
    }

    // All other /api/v1/* endpoints require a valid Bearer device token
    const device = authenticateDeviceBearer({
      req,
      devices: this.devices,
      lastUsedPersistedAt: this.lastUsedPersistedAt,
      nowMs: this.now(),
      onPersistDevices: () => {
        void this.persistDevices().catch(() => undefined);
      },
    });
    if (!device) {
      sendJson(res, 401, {
        ok: false,
        error: 'unauthorized',
        message: '设备令牌无效或已被吊销，请重新配对',
      });
      return;
    }

    // SSE stream subscriptions
    if (
      (pathname === '/api/v1/slack/events' || pathname === '/api/v1/bridge/events') &&
      method === 'GET'
    ) {
      const channel: SseChannelKind = pathname === '/api/v1/slack/events' ? 'slack' : 'bridge';
      this.handleSseSubscribe(req, res, device.id, channel);
      return;
    }

    // Slack Inbox REST routes
    if (pathname.startsWith('/api/v1/slack/')) {
      const handled = await handleCompanionSlackRoutes(
        {
          slackInboxService: this.slackInboxService,
          runTrackedSlackOp: this.runTrackedSlackOp,
          getCounts: this.getCounts,
          getSlackPrefs: this.getSlackPrefs,
          updateSlackPrefs: this.updateSlackPrefs,
          updateAgyConfig: this.updateAgyConfig,
          notifyDesktopBridgeEvent: (ev) => this.notifyDesktopBridgeEvent(ev),
        },
        req,
        res,
        method,
        pathname,
        parsedUrl,
      );
      if (handled) return;
    }

    // Health, Mobile Update, Bridge (Clipboard, Windows, System/Wake, Drops), and Mac FS routes
    if (
      pathname === '/api/v1/health' ||
      pathname.startsWith('/api/v1/mobile-update/') ||
      pathname.startsWith('/api/v1/bridge/') ||
      pathname.startsWith('/api/v1/fs/') ||
      pathname.startsWith('/api/v1/agy/fs/')
    ) {
      const handled = await handleCompanionBridgeRoutes(
        {
          getMacName: () => this.macName,
          macNameReady: this.macNameReady,
          mobileUpdatesDir: this.mobileUpdatesDir,
          slackInboxService: this.slackInboxService,
          getAgyConfig: this.getAgyConfig,
          getSyncHours: this.getSyncHours,
          getCounts: this.getCounts,
          clipboardAdapter: this.clipboardAdapter,
          syncClipboardFromAdapter: (emit) => this.syncClipboardFromAdapter(emit),
          writeClipboardTextFromMobile: (text, restoreMs) =>
            this.writeClipboardTextFromMobile(text, restoreMs),
          writeClipboardImageFromMobile: (rawBytes) => this.writeClipboardImageFromMobile(rawBytes),
          macWindowControl: this.macWindowControl,
          getActiveAppState: () => this.refreshActiveApp(true, true),
          notifyWindowFocused: () => {
            this.schedulePostFocusActiveAppRefresh();
          },
          macPowerControl: this.macPowerControl,
          macFsBrowser: this.macFsBrowser,
          dropStore: this.dropStore,
          openExternalUrlFn: this.openExternalUrlFn,
          onMobileDropReceived: this.onMobileDropReceived,
          notifyDesktopBridgeEvent: (ev) => this.notifyDesktopBridgeEvent(ev),
          broadcastBridgeEvent: (ev) => this.broadcastBridgeEvent(ev),
        },
        req,
        res,
        method,
        pathname,
        parsedUrl,
      );
      if (handled) return;
    }

    // Local Agent IM Allowlisted Proxy Endpoints (`/api/v1/im/*`)
    if (pathname.startsWith('/api/v1/im/')) {
      const handled = await handleMobileCompanionImRequest(
        {
          getBridge: () => this.localImBridge ?? null,
          sendJson,
          decodeRouteSegment,
          parseNonNegativeIntQuery,
          readJsonBodyOrRespond,
          readRawBodyWithLimit,
          isPayloadTooLargeError: (err) => err instanceof PayloadTooLargeError,
        },
        req,
        res,
        method,
        pathname,
        parsedUrl,
      );
      if (handled) return;
    }

    // Unified E2EE Password Vault Sync & Ephemeral Mobile Unlock Handoff Endpoints (`/api/v1/vault*`)
    if (pathname === '/api/v1/vault' || pathname.startsWith('/api/v1/vault/')) {
      const handled = await handleCompanionVaultRoutes(
        this.passwordVault,
        req,
        res,
        method,
        pathname,
      );
      if (handled) return;
    }

    sendJson(res, 404, {
      ok: false,
      error: 'not_found',
      message: '接口不存在',
    });
  }

  // -------------------------------------------------------------------------
  // SSE Client Registry, Heartbeat & Broadcast Helpers
  // -------------------------------------------------------------------------

  private writeSsePayload(
    payload: string,
    filter?: (entry: SseClientEntry) => boolean,
  ): void {
    for (const entry of Array.from(this.sseClients.values())) {
      if (filter && !filter(entry)) {
        continue;
      }
      if (
        entry.res.writableEnded ||
        entry.res.destroyed ||
        !entry.res.writable ||
        entry.res.writableLength > MAX_SSE_WRITE_BUFFER_BYTES
      ) {
        this.removeSseClient(entry.id, true);
        continue;
      }
      try {
        entry.res.write(payload);
        if (entry.res.writableLength > MAX_SSE_WRITE_BUFFER_BYTES) {
          this.removeSseClient(entry.id, true);
        }
      } catch {
        this.removeSseClient(entry.id, true);
      }
    }
  }

  private clearSseHeartbeatTimer(): void {
    if (this.sseHeartbeatTimer !== null) {
      clearInterval(this.sseHeartbeatTimer);
      this.sseHeartbeatTimer = null;
    }
  }

  private sendSseHeartbeatTick(): void {
    for (const entry of Array.from(this.sseClients.values())) {
      if (
        entry.res.writableEnded ||
        entry.res.destroyed ||
        !entry.res.writable ||
        entry.res.writableLength > MAX_SSE_WRITE_BUFFER_BYTES
      ) {
        this.removeSseClient(entry.id, true);
        continue;
      }
      if (entry.res.writableNeedDrain) {
        entry.consecutiveDrainTicks += 1;
        if (entry.consecutiveDrainTicks >= 2) {
          this.removeSseClient(entry.id, true);
          continue;
        }
      } else {
        entry.consecutiveDrainTicks = 0;
      }
      try {
        const ok = entry.res.write(': ping\n\n');
        if (entry.res.writableLength > MAX_SSE_WRITE_BUFFER_BYTES) {
          this.removeSseClient(entry.id, true);
          continue;
        }
        if ((!ok || entry.res.writableNeedDrain) && entry.consecutiveDrainTicks === 0) {
          entry.consecutiveDrainTicks = 1;
        }
      } catch {
        this.removeSseClient(entry.id, true);
      }
    }
  }

  private syncSseHeartbeatTimer(): void {
    if (this.disposed || this.sseClients.size === 0 || this.sseHeartbeatMs <= 0) {
      this.clearSseHeartbeatTimer();
      return;
    }
    if (this.sseHeartbeatTimer !== null) {
      return;
    }
    this.sseHeartbeatTimer = setInterval(() => {
      if (this.disposed || this.sseClients.size === 0) {
        this.clearSseHeartbeatTimer();
        return;
      }
      this.sendSseHeartbeatTick();
    }, this.sseHeartbeatMs);
    this.sseHeartbeatTimer.unref();
  }

  private handleSseSubscribe(
    req: IncomingMessage,
    res: ServerResponse,
    deviceId: string,
    channel: SseChannelKind,
  ): void {
    const sameDeviceChannel = Array.from(this.sseClients.values())
      .filter((entry) => entry.deviceId === deviceId && entry.channel === channel)
      .sort((a, b) => a.connectedAt - b.connectedAt);
    while (sameDeviceChannel.length >= MAX_SSE_CLIENTS_PER_DEVICE_CHANNEL) {
      const oldest = sameDeviceChannel.shift();
      if (oldest) {
        this.removeSseClient(oldest.id, true);
      }
    }

    if (this.sseClients.size >= MAX_SSE_CLIENTS) {
      sendJson(res, 503, {
        ok: false,
        error: 'too_many_clients',
        message: `实时连接数已达上限 (${MAX_SSE_CLIENTS})`,
      });
      return;
    }

    const clientId = randomUUID();
    let closedEarly = false;
    const cleanup = (): void => {
      closedEarly = true;
      this.removeSseClient(clientId, false);
    };

    res.on('error', cleanup);
    req.once('close', cleanup);
    res.once('close', cleanup);

    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true, SSE_KEEPALIVE_INITIAL_DELAY_MS);

    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
    } catch {
      this.removeSseClient(clientId, false);
      try {
        res.destroy();
      } catch {
        // Ignore teardown errors
      }
      return;
    }

    if (closedEarly || res.destroyed || res.writableEnded) {
      return;
    }

    const entry: SseClientEntry = {
      id: clientId,
      deviceId,
      channel,
      res,
      connectedAt: this.now(),
      consecutiveDrainTicks: 0,
    };
    this.sseClients.set(clientId, entry);
    this.syncSseHeartbeatTimer();
    this.resetClipboardPollBackoff();
    if (channel === 'bridge') {
      this.resetActiveAppPollBackoff();
      void this.pushInitialActiveAppToClient(entry);
    }
    this.emitCompanionStatusChanged();
  }

  private removeSseClient(clientId: string, terminateSocket: boolean): void {
    const entry = this.sseClients.get(clientId);
    if (!entry) {
      return;
    }
    this.sseClients.delete(clientId);
    this.syncSseHeartbeatTimer();
    this.syncClipboardPollTimer();
    this.syncActiveAppPollTimer();
    this.emitCompanionStatusChanged();
    if (terminateSocket) {
      if (entry.res.listenerCount('error') === 0) {
        entry.res.on('error', () => undefined);
      }
      try {
        entry.res.destroy();
      } catch {
        // Ignore teardown errors
      }
    }
  }

  private disconnectSseClientsForDevice(deviceId: string): void {
    for (const entry of Array.from(this.sseClients.values())) {
      if (entry.deviceId === deviceId) {
        this.removeSseClient(entry.id, true);
      }
    }
  }

  private disconnectAllSseClients(): void {
    for (const clientId of Array.from(this.sseClients.keys())) {
      this.removeSseClient(clientId, true);
    }
  }
}
