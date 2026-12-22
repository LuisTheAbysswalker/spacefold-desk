import * as electron from 'electron';
import type { IpcRendererEvent } from 'electron';
import {
  AgyPushEventSchema,
  DesktopUpdatePushEventSchema,
  MaintenancePushEventSchema,
  MobileBridgePushEventSchema,
  SlackPushEventSchema,
  SshSessionEventSchema,
  VaultPushEventSchema,
  type ActionResult,
  type ActiveTunnel,
  type AgyPushEvent,
  type AgyRespondPermissionIpcInput,
  type AgySessionSummary,
  type AgyStatus,
  type DeskPreferences,
  type DesktopUpdatePushEvent,
  type DesktopUpdateStatus,
  type LocalImActionInput,
  type LocalImActionResponseData,
  type LocalImAttachmentDataResult,
  type LocalImChannelActionResponseData,
  type LocalImChannelFeed,
  type LocalImConfigUpdateInput,
  type LocalImCreateChatData,
  type LocalImCreateChatInput,
  type LocalImCreateTopicData,
  type LocalImCreateTopicInput,
  type LocalImDeleteChatData,
  type LocalImFilePreviewResult,
  type LocalImFolder,
  type LocalImGetChannelFeedInput,
  type LocalImGetMessagesData,
  type LocalImGetMessagesInput,
  type LocalImGetSessionData,
  type LocalImGetSessionInput,
  type LocalImListChatsData,
  type LocalImListTopicsData,
  type LocalImMarkReadData,
  type LocalImMarkReadInput,
  type LocalImPatchChatData,
  type LocalImPatchChatInput,
  type LocalImPatchTopicData,
  type LocalImPatchTopicInput,
  type LocalImPickAttachmentsResult,
  type LocalImPickProjectDirResult,
  type LocalImPushEvent,
  type LocalImResult,
  type LocalImRunChannelActionInput,
  type LocalImSaveDraftData,
  type LocalImSaveDraftInput,
  type LocalImSearchData,
  type LocalImSearchInput,
  type LocalImSendMessageData,
  type LocalImSendMessageInput,
  type LocalImServiceActionResult,
  type LocalImServiceLogsResult,
  type LocalImServiceStatus,
  type LocalImStatus,
  type LocalImSyncResponse,
  type LocalImUploadAttachmentData,
  type LocalImUploadAttachmentInput,
  type MacKeepAwakeInput,
  type MacPrivacyPane,
  type MacSystemStatusResult,
  type MaintenanceBatchPatchItemsInput,
  type MaintenanceBatchPatchResult,
  type MaintenanceCarryoverInput,
  type MaintenanceCarryoverResult,
  type MaintenanceCreateItemInput,
  type MaintenanceCreateProjectInput,
  type MaintenanceExportJsonInput,
  type MaintenanceExportJsonResult,
  type MaintenanceHandoffAcpInput,
  type MaintenanceHandoffAcpResult,
  type MaintenanceImportJsonFileInput,
  type MaintenanceImportJsonInput,
  type MaintenanceImportResult,
  type MaintenanceItemResult,
  type MaintenanceLinearAuthResult,
  type MaintenanceLinearKeyStatusResult,
  type MaintenanceLinearTeamsResult,
  type MaintenanceListSyncRunsInput,
  type MaintenanceOpenApiStatusResult,
  type MaintenanceOpenRepoFileInput,
  type MaintenancePatchItemInput,
  type MaintenancePickRepoResult,
  type MaintenanceProjectResult,
  type MaintenancePushEvent,
  type MaintenanceReorderTodayInput,
  type MaintenanceSetLinearKeyInput,
  type MaintenanceSetOpenApiEnabledInput,
  type MaintenanceSnapshotInput,
  type MaintenanceSnapshotResult,
  type MaintenanceStandupInput,
  type MaintenanceStandupResult,
  type MaintenanceSyncAntigravityMcpInput,
  type MaintenanceSyncProgressResult,
  type MaintenanceSyncRunsResult,
  type MaintenanceTriggerSyncInput,
  type MaintenanceTriggerSyncResult,
  type MaintenanceUpdateProjectInput,
  type MobileBridgePushEvent,
  type ProjectSummary,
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
  type RustDeskAccessConfig,
  type RustDeskLaunchResult,
  type RustDeskStatus,
  type UpdateRustDeskAccessConfigInput,
  type UpdateRustDeskAccessConfigResult,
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
  type VaultChangeMasterPasswordInput,
  type VaultCopySecretInput,
  type VaultCopySecretResult,
  type VaultCreateInput,
  type VaultDeleteEntryResult,
  type VaultEntriesResult,
  type VaultEntryResult,
  type VaultExportFileResult,
  type VaultGitSyncConfig,
  type VaultGitSyncConfigResult,
  type VaultGitSyncResult,
  type VaultImportFileInput,
  type VaultImportFileResult,
  type VaultPickBackupDirResult,
  type VaultPushEvent,
  type VaultRunBackupResult,
  type VaultRunGitSyncInput,
  type VaultStatusResult,
  type VaultStatusSnapshot,
  type VaultTestGitRemoteInput,
  type VaultTestGitRemoteResult,
  type VaultUpdateBackupConfigInput,
  type VaultUpdateGitSyncConfigInput,
  type VaultUpsertEntryInput,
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

interface LocalImListenerEntry {
  readonly fn: (event: LocalImPushEvent) => void;
}

const localImEventListeners = new Set<LocalImListenerEntry>();

const LOCAL_IM_PUSH_EVENT_TYPES = new Set<LocalImPushEvent['type']>([
  'im_status',
  'im_service',
  'im_ready',
  'im_pts',
  'im_stream',
  'im_navigate',
]);

// Lightweight tag/shape guard for trusted Main->Preload push events (already Zod-validated at the
// untrusted HTTP/SSE boundary in LocalImBridgeService) to avoid redundant 25Hz renderer-thread parsing.
function isLocalImPushEvent(rawPayload: unknown): rawPayload is LocalImPushEvent {
  if (typeof rawPayload !== 'object' || rawPayload === null) {
    return false;
  }
  const rec = rawPayload as Record<string, unknown>;
  if (
    typeof rec.type !== 'string' ||
    !LOCAL_IM_PUSH_EVENT_TYPES.has(rec.type as LocalImPushEvent['type'])
  ) {
    return false;
  }
  switch (rec.type) {
    case 'im_status':
      return typeof rec.status === 'object' && rec.status !== null;
    case 'im_service':
      return typeof rec.service === 'object' && rec.service !== null;
    case 'im_ready':
      return (
        typeof rec.latestPts === 'number' && Number.isFinite(rec.latestPts) && rec.latestPts >= 0
      );
    case 'im_pts':
      return typeof rec.event === 'object' && rec.event !== null;
    case 'im_stream':
      return typeof rec.frame === 'object' && rec.frame !== null;
    case 'im_navigate':
      return typeof rec.chatId === 'string' && rec.chatId.length > 0;
    default:
      return false;
  }
}

const handleLocalImIpcEvent = (_ipcEvent: IpcRendererEvent, rawPayload: unknown): void => {
  if (!isLocalImPushEvent(rawPayload)) {
    return;
  }
  for (const entry of Array.from(localImEventListeners)) {
    try {
      entry.fn(rawPayload);
    } catch {
      // Isolate individual listener errors so other Local IM subscribers stay healthy
    }
  }
};

interface MaintenanceListenerEntry {
  readonly fn: (event: MaintenancePushEvent) => void;
}

const maintenanceEventListeners = new Set<MaintenanceListenerEntry>();

const handleMaintenanceIpcEvent = (_ipcEvent: IpcRendererEvent, rawPayload: unknown): void => {
  const parsed = MaintenancePushEventSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return;
  }
  const event = parsed.data;
  for (const entry of Array.from(maintenanceEventListeners)) {
    try {
      entry.fn(event);
    } catch {
      // Isolate individual listener errors so other Maintenance Board subscribers stay healthy
    }
  }
};

interface VaultListenerEntry {
  readonly fn: (event: VaultPushEvent) => void;
}

const vaultEventListeners = new Set<VaultListenerEntry>();

const handleVaultIpcEvent = (_ipcEvent: IpcRendererEvent, rawPayload: unknown): void => {
  const parsed = VaultPushEventSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return;
  }
  const event = parsed.data;
  for (const entry of Array.from(vaultEventListeners)) {
    try {
      entry.fn(event);
    } catch {
      // Isolate individual listener errors so other Vault subscribers stay healthy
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
  getRustDeskAccessConfig: (): Promise<RustDeskAccessConfig> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUSTDESK_GET_ACCESS_CONFIG),
  updateRustDeskAccessConfig: (
    input: UpdateRustDeskAccessConfigInput,
  ): Promise<UpdateRustDeskAccessConfigResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUSTDESK_UPDATE_ACCESS_CONFIG, input),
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

  // Local Agent IM Bridge (local-im-agent)
  im: {
    getStatus: (): Promise<LocalImStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_GET_STATUS),
    reconnect: (): Promise<LocalImStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_RECONNECT),
    updateConfig: (
      input: LocalImConfigUpdateInput,
    ): Promise<LocalImResult<{ readonly status: LocalImStatus }>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_UPDATE_CONFIG, input),
    getServiceStatus: (): Promise<LocalImServiceStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_GET_SERVICE_STATUS),
    pickProjectDir: (): Promise<LocalImPickProjectDirResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_PICK_PROJECT_DIR),
    setProjectDir: (projectPath: string): Promise<LocalImServiceActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_SET_PROJECT_DIR, projectPath),
    startService: (): Promise<LocalImServiceActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_START_SERVICE),
    stopService: (): Promise<LocalImServiceActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_STOP_SERVICE),
    restartService: (): Promise<LocalImServiceActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_RESTART_SERVICE),
    getServiceLogs: (maxLines?: number): Promise<LocalImServiceLogsResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_GET_SERVICE_LOGS, maxLines),
    sync: (sincePts: number): Promise<LocalImResult<LocalImSyncResponse>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_SYNC, sincePts),
    listChats: (folder?: LocalImFolder): Promise<LocalImResult<LocalImListChatsData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_LIST_CHATS, folder),
    createChat: (input: LocalImCreateChatInput): Promise<LocalImResult<LocalImCreateChatData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_CREATE_CHAT, input),
    patchChat: (input: LocalImPatchChatInput): Promise<LocalImResult<LocalImPatchChatData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_PATCH_CHAT, input),
    deleteChat: (chatId: string): Promise<LocalImResult<LocalImDeleteChatData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_DELETE_CHAT, chatId),
    listTopics: (chatId: string): Promise<LocalImResult<LocalImListTopicsData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_LIST_TOPICS, chatId),
    createTopic: (
      input: LocalImCreateTopicInput,
    ): Promise<LocalImResult<LocalImCreateTopicData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_CREATE_TOPIC, input),
    patchTopic: (input: LocalImPatchTopicInput): Promise<LocalImResult<LocalImPatchTopicData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_PATCH_TOPIC, input),
    getSession: (
      input: LocalImGetSessionInput,
    ): Promise<LocalImResult<LocalImGetSessionData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_GET_SESSION, input),
    getMessages: (
      input: LocalImGetMessagesInput,
    ): Promise<LocalImResult<LocalImGetMessagesData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_GET_MESSAGES, input),
    sendMessage: (
      input: LocalImSendMessageInput,
    ): Promise<LocalImResult<LocalImSendMessageData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_SEND_MESSAGE, input),
    sendAction: (
      input: LocalImActionInput,
    ): Promise<LocalImResult<LocalImActionResponseData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_SEND_ACTION, input),
    markRead: (input: LocalImMarkReadInput): Promise<LocalImResult<LocalImMarkReadData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_MARK_READ, input),
    saveDraft: (input: LocalImSaveDraftInput): Promise<LocalImResult<LocalImSaveDraftData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_SAVE_DRAFT, input),
    uploadAttachment: (
      input: LocalImUploadAttachmentInput,
    ): Promise<LocalImResult<LocalImUploadAttachmentData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_UPLOAD_ATTACHMENT, input),
    pickAndUploadAttachments: (): Promise<LocalImPickAttachmentsResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_PICK_AND_UPLOAD_ATTACHMENTS),
    getAttachmentData: (attachmentId: string): Promise<LocalImAttachmentDataResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_GET_ATTACHMENT_DATA, attachmentId),
    search: (input: LocalImSearchInput): Promise<LocalImResult<LocalImSearchData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_SEARCH, input),
    getChannelFeed: (
      input: LocalImGetChannelFeedInput,
    ): Promise<LocalImResult<{ readonly feed: LocalImChannelFeed }>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_GET_CHANNEL_FEED, input),
    runChannelAction: (
      input: LocalImRunChannelActionInput,
    ): Promise<LocalImResult<LocalImChannelActionResponseData>> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_RUN_CHANNEL_ACTION, input),
    readLocalFilePreview: (filePath: string): Promise<LocalImFilePreviewResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_READ_LOCAL_FILE_PREVIEW, filePath),
    revealLocalFile: (filePath: string): Promise<ActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.IM_REVEAL_LOCAL_FILE, filePath),
    onEvent: (listener: (event: LocalImPushEvent) => void): (() => void) => {
      const entry: LocalImListenerEntry = { fn: listener };
      if (localImEventListeners.size === 0) {
        ipcRenderer.on(IPC_CHANNELS.IM_EVENT, handleLocalImIpcEvent);
      }
      localImEventListeners.add(entry);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        localImEventListeners.delete(entry);
        if (localImEventListeners.size === 0) {
          ipcRenderer.removeListener(IPC_CHANNELS.IM_EVENT, handleLocalImIpcEvent);
        }
      };
    },
  },

  // Universal Maintenance Board (Multi-Repo Backlog, Today & Standup)
  maintenance: {
    getSnapshot: (input?: MaintenanceSnapshotInput): Promise<MaintenanceSnapshotResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_GET_SNAPSHOT, input),
    listProjects: (): Promise<ProjectSummary[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_LIST_PROJECTS),
    createProject: (input: MaintenanceCreateProjectInput): Promise<MaintenanceProjectResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_CREATE_PROJECT, input),
    updateProject: (input: MaintenanceUpdateProjectInput): Promise<MaintenanceProjectResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_UPDATE_PROJECT, input),
    deleteProject: (projectId: string): Promise<ActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_DELETE_PROJECT, projectId),
    pickRepoDir: (): Promise<MaintenancePickRepoResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_PICK_REPO_DIR),
    importJsonFile: (input: MaintenanceImportJsonFileInput): Promise<MaintenanceImportResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_IMPORT_JSON_FILE, input),
    importJsonText: (input: MaintenanceImportJsonInput): Promise<MaintenanceImportResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_IMPORT_JSON_TEXT, input),
    exportJson: (input: MaintenanceExportJsonInput): Promise<MaintenanceExportJsonResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_EXPORT_JSON, input),
    createItem: (input: MaintenanceCreateItemInput): Promise<MaintenanceItemResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_CREATE_ITEM, input),
    patchItem: (input: MaintenancePatchItemInput): Promise<MaintenanceItemResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_PATCH_ITEM, input),
    batchPatchItems: (
      input: MaintenanceBatchPatchItemsInput,
    ): Promise<MaintenanceBatchPatchResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_BATCH_PATCH_ITEMS, input),
    deleteItem: (itemId: string): Promise<ActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_DELETE_ITEM, itemId),
    reorderToday: (input: MaintenanceReorderTodayInput): Promise<ActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_REORDER_TODAY, input),
    carryoverItems: (input: MaintenanceCarryoverInput): Promise<MaintenanceCarryoverResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_CARRYOVER_ITEMS, input),
    getStandupText: (input?: MaintenanceStandupInput): Promise<MaintenanceStandupResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_GET_STANDUP_TEXT, input),
    triggerSync: (input: MaintenanceTriggerSyncInput): Promise<MaintenanceTriggerSyncResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_TRIGGER_SYNC, input),
    cancelSync: (projectId: string): Promise<ActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_CANCEL_SYNC, projectId),
    listSyncRuns: (input: MaintenanceListSyncRunsInput): Promise<MaintenanceSyncRunsResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_LIST_SYNC_RUNS, input),
    getSyncProgress: (projectId: string): Promise<MaintenanceSyncProgressResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_GET_SYNC_PROGRESS, projectId),
    getOpenApiStatus: (): Promise<MaintenanceOpenApiStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_GET_OPEN_API_STATUS),
    setOpenApiEnabled: (
      input: MaintenanceSetOpenApiEnabledInput,
    ): Promise<MaintenanceOpenApiStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_SET_OPEN_API_ENABLED, input),
    rotateOpenApiToken: (): Promise<MaintenanceOpenApiStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_ROTATE_OPEN_API_TOKEN),
    syncAntigravityMcp: (
      input: MaintenanceSyncAntigravityMcpInput,
    ): Promise<MaintenanceOpenApiStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_SYNC_ANTIGRAVITY_MCP, input),
    getLinearKeyStatus: (): Promise<MaintenanceLinearKeyStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_GET_LINEAR_KEY_STATUS),
    setLinearKey: (
      input: MaintenanceSetLinearKeyInput,
    ): Promise<MaintenanceLinearKeyStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_SET_LINEAR_KEY, input),
    getLinearAuthStatus: (): Promise<MaintenanceLinearAuthResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_LINEAR_AUTH_STATUS),
    startLinearOAuth: (): Promise<MaintenanceLinearAuthResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_LINEAR_OAUTH_START),
    cancelLinearOAuth: (): Promise<ActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_LINEAR_OAUTH_CANCEL),
    disconnectLinear: (): Promise<MaintenanceLinearAuthResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_LINEAR_DISCONNECT),
    listLinearTeams: (): Promise<MaintenanceLinearTeamsResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_LINEAR_LIST_TEAMS),
    openRepoFile: (input: MaintenanceOpenRepoFileInput): Promise<ActionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_OPEN_REPO_FILE, input),
    handoffToAcp: (input: MaintenanceHandoffAcpInput): Promise<MaintenanceHandoffAcpResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.MAINTENANCE_HANDOFF_ACP, input),
    onEvent: (listener: (event: MaintenancePushEvent) => void): (() => void) => {
      const entry: MaintenanceListenerEntry = { fn: listener };
      if (maintenanceEventListeners.size === 0) {
        ipcRenderer.on(IPC_CHANNELS.MAINTENANCE_EVENT, handleMaintenanceIpcEvent);
      }
      maintenanceEventListeners.add(entry);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        maintenanceEventListeners.delete(entry);
        if (maintenanceEventListeners.size === 0) {
          ipcRenderer.removeListener(IPC_CHANNELS.MAINTENANCE_EVENT, handleMaintenanceIpcEvent);
        }
      };
    },
  },

  // Unified E2EE Password Vault
  vault: {
    getStatus: (): Promise<VaultStatusSnapshot> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_GET_STATUS),
    createVault: (input: VaultCreateInput): Promise<VaultStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_CREATE, input),
    unlockWithPassword: (masterPassword: string): Promise<VaultStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_UNLOCK_PASSWORD, { masterPassword }),
    unlockWithTouchId: (): Promise<VaultStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_UNLOCK_TOUCH_ID),
    lock: (): Promise<VaultStatusSnapshot> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_LOCK),
    setTouchIdEnabled: (enabled: boolean): Promise<VaultStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_SET_TOUCH_ID_ENABLED, { enabled }),
    listEntries: (): Promise<VaultEntriesResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_LIST_ENTRIES),
    upsertEntry: (input: VaultUpsertEntryInput): Promise<VaultEntryResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_UPSERT_ENTRY, input),
    deleteEntry: (entryId: string): Promise<VaultDeleteEntryResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_DELETE_ENTRY, entryId),
    changeMasterPassword: (
      input: VaultChangeMasterPasswordInput,
    ): Promise<VaultStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_CHANGE_MASTER_PASSWORD, input),
    copySecret: (input: VaultCopySecretInput): Promise<VaultCopySecretResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_COPY_SECRET, input),
    exportEncryptedFile: (): Promise<VaultExportFileResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_EXPORT_ENCRYPTED_FILE),
    importEncryptedFile: (input?: VaultImportFileInput): Promise<VaultImportFileResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_IMPORT_ENCRYPTED_FILE, input),
    pickBackupDir: (): Promise<VaultPickBackupDirResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_PICK_BACKUP_DIR),
    updateBackupConfig: (input: VaultUpdateBackupConfigInput): Promise<VaultStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_UPDATE_BACKUP_CONFIG, input),
    runBackupNow: (): Promise<VaultRunBackupResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_RUN_BACKUP_NOW),
    getGitSyncStatus: (): Promise<VaultGitSyncConfig> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_GET_GIT_SYNC_STATUS),
    updateGitSyncConfig: (
      input: VaultUpdateGitSyncConfigInput,
    ): Promise<VaultGitSyncConfigResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_UPDATE_GIT_SYNC_CONFIG, input),
    testGitSyncRemote: (input: VaultTestGitRemoteInput): Promise<VaultTestGitRemoteResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_TEST_GIT_SYNC_REMOTE, input),
    runGitSyncNow: (input?: VaultRunGitSyncInput): Promise<VaultGitSyncResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_RUN_GIT_SYNC_NOW, input),
    hideQuickAccess: (): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_HIDE_QUICK_ACCESS),
    openMainFromQuickAccess: (): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_OPEN_MAIN_FROM_QUICK_ACCESS),
    onEvent: (listener: (event: VaultPushEvent) => void): (() => void) => {
      const entry: VaultListenerEntry = { fn: listener };
      if (vaultEventListeners.size === 0) {
        ipcRenderer.on(IPC_CHANNELS.VAULT_EVENT, handleVaultIpcEvent);
      }
      vaultEventListeners.add(entry);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        vaultEventListeners.delete(entry);
        if (vaultEventListeners.size === 0) {
          ipcRenderer.removeListener(IPC_CHANNELS.VAULT_EVENT, handleVaultIpcEvent);
        }
      };
    },
  },

  // Preferences
  getPreferences: (): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_GET),
  setTheme: (theme: ThemeMode): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_SET_THEME, theme),
  setSshFontSize: (fontSize: number): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_SET_SSH_FONT_SIZE, fontSize),
  setVaultQuickAccessShortcut: (shortcut: string): Promise<DeskPreferences> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREFS_SET_VAULT_QUICK_ACCESS_SHORTCUT, shortcut),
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
