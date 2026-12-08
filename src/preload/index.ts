import * as electron from 'electron';
import type { IpcRendererEvent } from 'electron';
import {
  AgyPushEventSchema,
  DesktopUpdatePushEventSchema,
  MobileBridgePushEventSchema,
  SlackPushEventSchema,
  SshSessionEventSchema,
  type ActionResult,
  type ActiveTunnel,
  type AgyPushEvent,
  type AgyRespondPermissionIpcInput,
  type AgySessionSummary,
  type AgyStatus,
  type DeskPreferences,
  type DesktopUpdatePushEvent,
  type DesktopUpdateStatus,
  type MacKeepAwakeInput,
  type MacPrivacyPane,
  type MacSystemStatusResult,
  type MobileBridgePushEvent,
  type MobileCompanionStatus,
  type MobileDropActionResult,
  type MobileDropBatchSendResult,
  type MobileDropListResult,
  type MobileDropSendFilesInput,
  type MobileDropSendTextInput,
  type MobilePairingResult,
  type OpenPortInput,
  type OpenPortResult,
  type PickSlackEnvFileResult,
  type RustDeskLaunchResult,
  type RustDeskStatus,
  type SavePeerConfigInput,
  type SlackActionResult,
  type SlackAgyConfigInput,
  type SlackBatchStatusUpdateInput,
  type SlackContextResult,
  type SlackDoctorResult,
  type SlackDraftsResult,
  type SlackFilePreviewInput,
  type SlackFilePreviewResult,
  type SlackFrequentReactionsInput,
  type SlackFrequentReactionsResult,
  type SlackListResult,
  type SlackListenerState,
  type SlackMentionTargetsInput,
  type SlackMentionTargetsResult,
  type SlackPreferencesPatch,
  type SlackPushEvent,
  type SlackReactionInput,
  type SlackReplyAssistInput,
  type SlackReplyAssistResult,
  type SlackReplyInput,
  type SlackSaveDraftInput,
  type SlackStatusUpdateInput,
  type SlackSyncHours,
  type SlackTodoFilter,
  type SpacefoldDeskApi,
  type SshInput,
  type SshResizeInput,
  type SshSessionEvent,
  type SshStartInput,
  type TailscaleDaemonInfo,
  type TailscalePingResult,
  type TailscaleState,
  type ThemeMode,
  type UpsertPortPresetInput,
} from '../shared/types';
import { IPC_CHANNELS } from '../shared/ipc-channels';

const { contextBridge, ipcRenderer } = electron;

interface SshListenerEntry {
  readonly fn: (event: SshSessionEvent) => void;
}

const sshEventListeners = new Set<SshListenerEntry>();

interface DesktopUpdateListenerEntry {
  readonly fn: (event: DesktopUpdatePushEvent) => void;
}

const desktopUpdateEventListeners = new Set<DesktopUpdateListenerEntry>();

const handleDesktopUpdateIpcEvent = (
  _ipcEvent: IpcRendererEvent,
  rawPayload: unknown,
): void => {
  const parsed = DesktopUpdatePushEventSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return;
  }
  const event = parsed.data;
  for (const entry of Array.from(desktopUpdateEventListeners)) {
    try {
      entry.fn(event);
    } catch {
      // Isolate individual listener errors
    }
  }
};

const handleSshIpcEvent = (_ipcEvent: IpcRendererEvent, rawPayload: unknown): void => {
  const parsed = SshSessionEventSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return;
  }
  const event = parsed.data;
  for (const entry of Array.from(sshEventListeners)) {
    try {
      entry.fn(event);
    } catch {
      // Isolate individual listener errors so other terminal tabs keep receiving events
    }
  }
};

interface MobileBridgeListenerEntry {
  readonly fn: (event: MobileBridgePushEvent) => void;
}

const mobileBridgeEventListeners = new Set<MobileBridgeListenerEntry>();

const handleMobileBridgeIpcEvent = (_ipcEvent: IpcRendererEvent, rawPayload: unknown): void => {
  const parsed = MobileBridgePushEventSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return;
  }
  const event = parsed.data;
  for (const entry of Array.from(mobileBridgeEventListeners)) {
    try {
      entry.fn(event);
    } catch {
      // Isolate individual listener errors so other bridge listeners stay healthy
    }
  }
};

interface SlackListenerEntry {
  readonly fn: (event: SlackPushEvent) => void;
}

const slackEventListeners = new Set<SlackListenerEntry>();

const handleSlackIpcEvent = (_ipcEvent: IpcRendererEvent, rawPayload: unknown): void => {
  const parsed = SlackPushEventSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return;
  }
  const event = parsed.data;
  for (const entry of Array.from(slackEventListeners)) {
    try {
      entry.fn(event);
    } catch {
      // Isolate individual listener errors so other Slack subscribers stay healthy
    }
  }
};

interface AgyListenerEntry {
  readonly fn: (event: AgyPushEvent) => void;
}

const agyEventListeners = new Set<AgyListenerEntry>();

const handleAgyIpcEvent = (_ipcEvent: IpcRendererEvent, rawPayload: unknown): void => {
  const parsed = AgyPushEventSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return;
  }
  const event = parsed.data;
  for (const entry of Array.from(agyEventListeners)) {
    try {
      entry.fn(event);
    } catch {
      // Isolate individual listener errors so other AGY subscribers stay healthy
    }
  }
};

// Block default Chromium file/link drop navigation in the renderer window
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const preventDropNavigation = (event: Event): void => {
    event.preventDefault();
  };
  window.addEventListener('dragover', preventDropNavigation);
  window.addEventListener('drop', preventDropNavigation);
}

const api: SpacefoldDeskApi = {
  platform: process.platform,

  // Tailscale & Managed utun Daemon
  getTailscaleStatus: (): Promise<TailscaleState> =>
    ipcRenderer.invoke(IPC_CHANNELS.TAILSCALE_GET_STATUS),
  getTailscaleDaemonInfo: (): Promise<TailscaleDaemonInfo> =>
    ipcRenderer.invoke(IPC_CHANNELS.TAILSCALE_GET_DAEMON_INFO),
  pingTailscalePeer: (ip: string): Promise<TailscalePingResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TAILSCALE_PING_PEER, ip),
  installEmbeddedTailscaleDaemon: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TAILSCALE_INSTALL_DAEMON),
  uninstallEmbeddedTailscaleDaemon: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TAILSCALE_UNINSTALL_DAEMON),
  startTailscaleLogin: (): Promise<{ ok: true; authUrl?: string } | { ok: false; message: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.TAILSCALE_START_LOGIN),
  setTailscaleConnected: (connected: boolean): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TAILSCALE_SET_CONNECTED, connected),

  // RustDesk & Managed Embedded Host
  getRustDeskStatus: (): Promise<RustDeskStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUSTDESK_GET_STATUS),
  launchRustDesk: (ip: string): Promise<RustDeskLaunchResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUSTDESK_LAUNCH, ip),
  installEmbeddedRustDeskHost: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUSTDESK_INSTALL_HOST),
  uninstallEmbeddedRustDeskHost: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUSTDESK_UNINSTALL_HOST),
  restartRustDeskHost: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUSTDESK_RESTART_HOST),
  openMacPrivacySettings: (pane: MacPrivacyPane): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUSTDESK_OPEN_PRIVACY_SETTINGS, pane),
  revealRustDeskHostInFinder: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUSTDESK_REVEAL_HOST_APP),
  openExternalUrl: (url: string): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.OPEN_EXTERNAL_URL, url),
  copyToClipboard: (text: string): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.COPY_TO_CLIPBOARD, text),

  // Port forwards & tunnels
  listActiveTunnels: (): Promise<ActiveTunnel[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.TUNNELS_LIST),
  openPortOrTunnel: (input: OpenPortInput): Promise<OpenPortResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TUNNELS_OPEN, input),
  closeTunnel: (tunnelId: string): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.TUNNELS_CLOSE, tunnelId),

  // Embedded SSH PTY
  startSshSession: (input: SshStartInput): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SSH_START, input),
  writeSshInput: (input: SshInput): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SSH_WRITE, input),
  resizeSshSession: (input: SshResizeInput): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SSH_RESIZE, input),
  closeSshSession: (sessionId: string): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SSH_CLOSE, sessionId),
  onSshEvent: (listener: (event: SshSessionEvent) => void): (() => void) => {
    const entry: SshListenerEntry = { fn: listener };
    if (sshEventListeners.size === 0) {
      ipcRenderer.on(IPC_CHANNELS.SSH_EVENT, handleSshIpcEvent);
    }
    sshEventListeners.add(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      sshEventListeners.delete(entry);
      if (sshEventListeners.size === 0) {
        ipcRenderer.removeListener(IPC_CHANNELS.SSH_EVENT, handleSshIpcEvent);
      }
    };
  },

  // Slack Todo Inbox
  getSlackListenerState: (): Promise<SlackListenerState> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_GET_LISTENER_STATE),
  restartSlackListener: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_RESTART_LISTENER),
  listSlackTodos: (filter: SlackTodoFilter): Promise<SlackListResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_LIST_TODOS, filter),
  getSlackTodoContext: (todoId: number): Promise<SlackContextResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_GET_CONTEXT, todoId),
  fetchSlackFilePreview: (input: SlackFilePreviewInput): Promise<SlackFilePreviewResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_FETCH_FILE_PREVIEW, input),
  updateSlackTodoStatus: (input: SlackStatusUpdateInput): Promise<SlackActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_UPDATE_STATUS, input),
  batchUpdateSlackTodoStatus: (input: SlackBatchStatusUpdateInput): Promise<SlackActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_BATCH_UPDATE_STATUS, input),
  listSlackDrafts: (): Promise<SlackDraftsResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_LIST_DRAFTS),
  saveSlackDraft: (input: SlackSaveDraftInput): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_SAVE_DRAFT, input),
  syncSlackTodos: (hours?: number): Promise<SlackActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_SYNC, hours),
  replySlackTodo: (input: SlackReplyInput): Promise<SlackActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_REPLY, input),
  reactSlackTodo: (input: SlackReactionInput): Promise<SlackActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_REACT, input),
  getSlackFrequentReactions: (
    input?: SlackFrequentReactionsInput,
  ): Promise<SlackFrequentReactionsResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_GET_FREQUENT_REACTIONS, input),
  listSlackMentionTargets: (
    input?: SlackMentionTargetsInput,
  ): Promise<SlackMentionTargetsResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_LIST_MENTION_TARGETS, input),
  assistSlackReply: (input: SlackReplyAssistInput): Promise<SlackReplyAssistResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_ASSIST_REPLY, input),
  cancelSlackReplyAssist: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_CANCEL_ASSIST),
  doctorSlackInbox: (): Promise<SlackDoctorResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_DOCTOR),
  pickSlackEnvFile: (): Promise<PickSlackEnvFileResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SLACK_PICK_ENV_FILE),
  onSlackEvent: (listener: (event: SlackPushEvent) => void): (() => void) => {
    const entry: SlackListenerEntry = { fn: listener };
    if (slackEventListeners.size === 0) {
      ipcRenderer.on(IPC_CHANNELS.SLACK_EVENT, handleSlackIpcEvent);
    }
    slackEventListeners.add(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      slackEventListeners.delete(entry);
      if (slackEventListeners.size === 0) {
        ipcRenderer.removeListener(IPC_CHANNELS.SLACK_EVENT, handleSlackIpcEvent);
      }
    };
  },

  // Mobile Companion
  getMobileCompanionStatus: (): Promise<MobileCompanionStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_COMPANION_GET_STATUS),
  setMobileCompanionEnabled: (enabled: boolean): Promise<MobileCompanionStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_COMPANION_SET_ENABLED, enabled),
  createMobilePairingSession: (): Promise<MobilePairingResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_COMPANION_CREATE_PAIRING),
  revokeMobileDevice: (deviceId: string): Promise<MobileCompanionStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_COMPANION_REVOKE_DEVICE, deviceId),
  revokeAllMobileDevices: (): Promise<MobileCompanionStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_COMPANION_REVOKE_ALL),

  // Mobile Bridge (Bidirectional Drop & Realtime Events)
  listMobileDrops: (): Promise<MobileDropListResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_LIST_DROPS),
  sendMobileDropText: (input: MobileDropSendTextInput): Promise<MobileDropActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_SEND_TEXT, input),
  sendMobileDropClipboard: (): Promise<MobileDropActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_SEND_CLIPBOARD),
  sendMobileDropFiles: (input: MobileDropSendFilesInput): Promise<MobileDropBatchSendResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_SEND_FILES, input),
  pickAndSendMobileDropFiles: (): Promise<MobileDropBatchSendResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_PICK_AND_SEND_FILES),
  deleteMobileDrop: (dropId: string): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_DELETE_DROP, dropId),
  revealMobileDropFile: (dropId: string): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_REVEAL_DROP_FILE, dropId),
  getMacSystemStatus: (): Promise<MacSystemStatusResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_GET_SYSTEM_STATUS),
  setMacKeepAwake: (input: MacKeepAwakeInput): Promise<MacSystemStatusResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_SET_KEEP_AWAKE, input),
  wakeMacDisplay: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_BRIDGE_WAKE_DISPLAY),
  getPathForDroppedFile: (file: File): string | null => {
    try {
      const utils = electron.webUtils;
      if (utils && typeof utils.getPathForFile === 'function') {
        const resolved = utils.getPathForFile(file);
        return typeof resolved === 'string' && resolved.length > 0 ? resolved : null;
      }
    } catch {
      // Ignore unsupported File objects outside Electron drag-drop
    }
    return null;
  },
  onMobileBridgeEvent: (listener: (event: MobileBridgePushEvent) => void): (() => void) => {
    const entry: MobileBridgeListenerEntry = { fn: listener };
    if (mobileBridgeEventListeners.size === 0) {
      ipcRenderer.on(IPC_CHANNELS.MOBILE_BRIDGE_EVENT, handleMobileBridgeIpcEvent);
    }
    mobileBridgeEventListeners.add(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      mobileBridgeEventListeners.delete(entry);
      if (mobileBridgeEventListeners.size === 0) {
        ipcRenderer.removeListener(IPC_CHANNELS.MOBILE_BRIDGE_EVENT, handleMobileBridgeIpcEvent);
      }
    };
  },

  // Antigravity Remote (Desktop monitoring & permission approval)
  getAgyStatus: (): Promise<AgyStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGY_GET_STATUS),
  listAgySessions: (): Promise<AgySessionSummary[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGY_LIST_SESSIONS),
  cancelAgySession: (sessionId: string): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGY_CANCEL_SESSION, sessionId),
  respondAgyPermission: (input: AgyRespondPermissionIpcInput): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGY_RESPOND_PERMISSION, input),
  onAgyEvent: (listener: (event: AgyPushEvent) => void): (() => void) => {
    const entry: AgyListenerEntry = { fn: listener };
    if (agyEventListeners.size === 0) {
      ipcRenderer.on(IPC_CHANNELS.AGY_EVENT, handleAgyIpcEvent);
    }
    agyEventListeners.add(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      agyEventListeners.delete(entry);
      if (agyEventListeners.size === 0) {
        ipcRenderer.removeListener(IPC_CHANNELS.AGY_EVENT, handleAgyIpcEvent);
      }
    };
  },

  // Desktop Self-Updater
  getDesktopUpdateStatus: (): Promise<DesktopUpdateStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_UPDATE_GET_STATUS),
  checkDesktopUpdates: (): Promise<DesktopUpdateStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_UPDATE_CHECK),
  installDesktopUpdate: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_UPDATE_INSTALL),
  cancelDesktopUpdate: (): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_UPDATE_CANCEL),
  setDesktopUpdateFeedUrl: (feedUrl: string): Promise<DesktopUpdateStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_UPDATE_SET_FEED_URL, feedUrl),
  onDesktopUpdateEvent: (listener: (event: DesktopUpdatePushEvent) => void): (() => void) => {
    const entry: DesktopUpdateListenerEntry = { fn: listener };
    if (desktopUpdateEventListeners.size === 0) {
      ipcRenderer.on(IPC_CHANNELS.DESKTOP_UPDATE_EVENT, handleDesktopUpdateIpcEvent);
    }
    desktopUpdateEventListeners.add(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      desktopUpdateEventListeners.delete(entry);
      if (desktopUpdateEventListeners.size === 0) {
        ipcRenderer.removeListener(IPC_CHANNELS.DESKTOP_UPDATE_EVENT, handleDesktopUpdateIpcEvent);
      }
    };
  },

  // Preferences
  getPreferences: (): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_GET),
  setTheme: (theme: ThemeMode): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_SET_THEME, theme),
  setSshFontSize: (fontSize: number): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_SET_SSH_FONT_SIZE, fontSize),
  setSlackEnvPath: (envPath: string): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_SET_SLACK_ENV_PATH, envPath),
  setSlackSyncHours: (hours: SlackSyncHours): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_SET_SLACK_SYNC_HOURS, hours),
  setSlackAgyConfig: (input: SlackAgyConfigInput): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_SET_SLACK_AGY_CONFIG, input),
  updateSlackSettings: (patch: SlackPreferencesPatch): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_UPDATE_SLACK_SETTINGS, patch),
  savePeerConfig: (input: SavePeerConfigInput): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_SAVE_PEER_CONFIG, input),
  upsertPortPreset: (preset: UpsertPortPresetInput): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_UPSERT_PORT_PRESET, preset),
  deletePortPreset: (presetId: string): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_DELETE_PORT_PRESET, presetId),
};

contextBridge.exposeInMainWorld('spacefoldDesk', api);
