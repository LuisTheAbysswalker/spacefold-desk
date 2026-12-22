import { z } from 'zod';
import {
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  DEFAULT_SLACK_SYNC_HOURS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_ITEMS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_SENDER_CHARS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS,
  normalizeSlackAssistContextItem,
  normalizeSlackAssistContextMessages,
} from './constants';
import {
  DEFAULT_LOCAL_IM_URL,
  LocalImPushEventSchema,
  LocalImUrlSchema,
  type SpacefoldDeskImApi,
} from './local-im-types';
import {
  MaintenancePushEventSchema,
  type SpacefoldDeskMaintenanceApi,
} from './maintenance-types';
import { type SpacefoldDeskVaultApi } from './vault-types';

export * from './local-im-types';
export * from './maintenance-types';
export * from './vault-health';
export * from './vault-totp';
export * from './vault-types';

export function formatFirstZodIssue(error: z.ZodError, fallback = 'invalid'): string {
  const issue = error.issues[0];
  if (!issue) {
    return fallback;
  }
  return issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message;
}

export const NavTabSchema = z.enum([
  'devices',
  'terminal',
  'slack',
  'im',
  'maintenance',
  'vault',
  'settings',
]);
export type NavTab = z.infer<typeof NavTabSchema>;

// ---------------------------------------------------------------------------
// Theme & Preferences
// ---------------------------------------------------------------------------

export const ThemeModeSchema = z.enum(['dark', 'light', 'system']);
export type ThemeMode = z.infer<typeof ThemeModeSchema>;

export const PeerCustomConfigSchema = z.object({
  alias: z.string().max(64).default(''),
  sshUser: z.string().max(64).default(''),
});
export type PeerCustomConfig = z.infer<typeof PeerCustomConfigSchema>;

export const PortPresetSchema = z.object({
  id: z.string().min(1),
  peerIp: z.string().min(1),
  title: z.string().min(1).max(64),
  port: z.number().int().min(1).max(65535),
  path: z.string().max(256).default(''),
  https: z.boolean().default(false),
  viaSsh: z.boolean().default(false),
});
export type PortPreset = z.infer<typeof PortPresetSchema>;

export {
  AGY_EFFORT_OPTIONS,
  AGY_EFFORT_VALUES,
  AGY_MODEL_OPTIONS,
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  DEFAULT_SLACK_ENV_DISPLAY_PATH,
  DEFAULT_SLACK_SYNC_HOURS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_ITEMS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_SENDER_CHARS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS,
  SLACK_ASSIST_CONTEXT_MAX_ITEMS,
  SLACK_ASSIST_CONTEXT_MAX_SENDER_CHARS,
  SLACK_ASSIST_CONTEXT_MAX_TEXT_CHARS,
  SLACK_SYNC_HOUR_OPTIONS,
  clampAgyEffortForModel,
  formatAgyModelEffortSummary,
  formatSlackSyncHoursLabel,
  getAgyModelSpec,
  normalizeSlackAssistContextItem,
  normalizeSlackAssistContextMessages,
  stripAgyEffortSuffix,
  type AgyEffortLevel,
  type AgyEffortOptionSpec,
  type AgyModelOptionSpec,
  type NormalizedSlackAssistContextMessage,
  type SlackAssistContextMessageLike,
  type SlackSyncHours,
} from './constants';

export const SlackSyncHoursSchema = z.union([
  z.literal(6),
  z.literal(24),
  z.literal(72),
  z.literal(168),
]);

export const AgyEffortLevelSchema = z.enum(['low', 'medium', 'high', 'xhigh']);

export const SlackAgyModelInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .regex(/^[A-Za-z0-9._-]+$/, '模型名称包含非法字符');

export const SlackAgyConfigInputSchema = z.object({
  model: SlackAgyModelInputSchema,
  effort: AgyEffortLevelSchema,
});
export type SlackAgyConfigInput = z.infer<typeof SlackAgyConfigInputSchema>;

export const SlackEnvPathInputSchema = z
  .string()
  .max(1024)
  .refine((v) => !/[\0\r\n]/.test(v), '配置文件路径包含非法控制字符');

export const PickSlackEnvFileResultSchema = z.discriminatedUnion('canceled', [
  z.object({ canceled: z.literal(true) }),
  z.object({ canceled: z.literal(false), filePath: z.string().min(1) }),
]);
export type PickSlackEnvFileResult = z.infer<typeof PickSlackEnvFileResultSchema>;

export const DEFAULT_MOBILE_COMPANION_PORT = 19488;
export const DEFAULT_SEND_CLIPBOARD_SHORTCUT = 'CommandOrControl+Shift+D';
export const DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT = 'CommandOrControl+Shift+\\';

const DND_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const DndTimeStringSchema = z.union([
  z.literal(''),
  z.string().regex(DND_TIME_RE, '免打扰时间格式须为 HH:MM'),
]);

export const SlackPreferencesPatchSchema = z.object({
  slackAgyStylePrompt: z.string().max(1000).optional(),
  slackMutedChannelIds: z.array(z.string().trim().min(1).max(64)).max(200).optional(),
  slackMutedChannelNames: z.record(z.string(), z.string().max(128)).optional(),
  slackMutedBotIds: z.array(z.string().trim().min(1).max(64)).max(200).optional(),
  slackAllowedBotIds: z.array(z.string().trim().min(1).max(64)).max(200).optional(),
  slackNotifyDmOnly: z.boolean().optional(),
  slackDndStart: DndTimeStringSchema.optional(),
  slackDndEnd: DndTimeStringSchema.optional(),
});
export type SlackPreferencesPatch = z.infer<typeof SlackPreferencesPatchSchema>;

export const DEFAULT_DESKTOP_UPDATE_REPO = 'LuisTheAbysswalker/spacefold-desk';
export const DEFAULT_DESKTOP_UPDATE_FEED_URL = `https://github.com/${DEFAULT_DESKTOP_UPDATE_REPO}/releases/latest/download/latest-mac.json`;
export const DEFAULT_DESKTOP_RELEASES_PAGE_URL = `https://github.com/${DEFAULT_DESKTOP_UPDATE_REPO}/releases`;

export const DeskPreferencesSchema = z.object({
  theme: ThemeModeSchema.default('dark'),
  sshFontSize: z.number().min(10).max(24).default(13),
  peerConfigs: z.record(z.string(), PeerCustomConfigSchema).default({}),
  portPresets: z.array(PortPresetSchema).default([]),
  trayShortcut: z.string().default('CommandOrControl+Shift+S'),
  sendClipboardShortcut: z.string().max(128).default(DEFAULT_SEND_CLIPBOARD_SHORTCUT),
  vaultQuickAccessShortcut: z.string().max(128).default(DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT),
  desktopUpdateFeedUrl: z.string().max(1024).default(''),
  slackEnvPath: z.string().max(1024).default(''),
  slackSyncHours: SlackSyncHoursSchema.default(DEFAULT_SLACK_SYNC_HOURS),
  slackAgyModel: SlackAgyModelInputSchema.default(DEFAULT_SLACK_AGY_MODEL),
  slackAgyEffort: AgyEffortLevelSchema.default(DEFAULT_SLACK_AGY_EFFORT),
  slackAgyStylePrompt: z.string().max(1000).default(''),
  slackMutedChannelIds: z.array(z.string().trim().min(1).max(64)).max(200).default([]),
  slackMutedChannelNames: z.record(z.string(), z.string().max(128)).default({}),
  slackMutedBotIds: z.array(z.string().trim().min(1).max(64)).max(200).default([]),
  slackAllowedBotIds: z.array(z.string().trim().min(1).max(64)).max(200).default([]),
  slackNotifyDmOnly: z.boolean().default(false),
  slackDndStart: DndTimeStringSchema.default(''),
  slackDndEnd: DndTimeStringSchema.default(''),
  mobileCompanionEnabled: z.boolean().default(false),
  mobileCompanionPort: z.number().int().min(1024).max(65535).default(DEFAULT_MOBILE_COMPANION_PORT),
  localImEnabled: z.boolean().default(true),
  localImUrl: LocalImUrlSchema.default(DEFAULT_LOCAL_IM_URL),
  localImProjectPath: z.string().max(1024).default(''),
});
export type DeskPreferences = z.infer<typeof DeskPreferencesSchema>;

export function createDefaultDeskPreferences(): DeskPreferences {
  return {
    theme: 'dark',
    sshFontSize: 13,
    peerConfigs: {},
    portPresets: [],
    trayShortcut: 'CommandOrControl+Shift+S',
    sendClipboardShortcut: DEFAULT_SEND_CLIPBOARD_SHORTCUT,
    vaultQuickAccessShortcut: DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT,
    desktopUpdateFeedUrl: '',
    slackEnvPath: '',
    slackSyncHours: DEFAULT_SLACK_SYNC_HOURS,
    slackAgyModel: DEFAULT_SLACK_AGY_MODEL,
    slackAgyEffort: DEFAULT_SLACK_AGY_EFFORT,
    slackAgyStylePrompt: '',
    slackMutedChannelIds: [],
    slackMutedChannelNames: {},
    slackMutedBotIds: [],
    slackAllowedBotIds: [],
    slackNotifyDmOnly: false,
    slackDndStart: '',
    slackDndEnd: '',
    mobileCompanionEnabled: false,
    mobileCompanionPort: DEFAULT_MOBILE_COMPANION_PORT,
    localImEnabled: true,
    localImUrl: DEFAULT_LOCAL_IM_URL,
    localImProjectPath: '',
  };
}

export const DEFAULT_DESK_PREFERENCES: DeskPreferences = createDefaultDeskPreferences();

export const SavePeerConfigInputSchema = z.object({
  peerIp: z.string().min(1),
  alias: z.string().max(64),
  sshUser: z.string().max(64),
});
export type SavePeerConfigInput = z.infer<typeof SavePeerConfigInputSchema>;

export const UpsertPortPresetInputSchema = PortPresetSchema;
export type UpsertPortPresetInput = z.infer<typeof UpsertPortPresetInputSchema>;

// ---------------------------------------------------------------------------
// Tailscale Domain
// ---------------------------------------------------------------------------

export const TailscalePeerSchema = z.object({
  id: z.string(),
  hostName: z.string(),
  dnsName: z.string(),
  os: z.string(),
  ip: z.string(),
  allIps: z.array(z.string()),
  online: z.boolean(),
  active: z.boolean(),
  curAddr: z.string(),
  relay: z.string(),
  isSelf: z.boolean(),
});
export type TailscalePeer = z.infer<typeof TailscalePeerSchema>;

export const TailscaleEngineSchema = z.enum(['embedded-daemon', 'system', 'none']);
export type TailscaleEngine = z.infer<typeof TailscaleEngineSchema>;

export const TailscaleDaemonInfoSchema = z.object({
  activeEngine: TailscaleEngineSchema,
  binaryBuilt: z.boolean(),
  launchDaemonInstalled: z.boolean(),
  launchDaemonRunning: z.boolean(),
  systemTailscaleDetected: z.boolean(),
  socketPath: z.string().nullable(),
});
export type TailscaleDaemonInfo = z.infer<typeof TailscaleDaemonInfoSchema>;

export const TailscaleStateSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    engine: TailscaleEngineSchema,
    backendState: z.string(),
    tailnetName: z.string(),
    magicDnsSuffix: z.string(),
    self: TailscalePeerSchema.nullable(),
    peers: z.array(TailscalePeerSchema),
    updatedAt: z.number(),
  }),
  z.object({
    status: z.literal('needs_login'),
    engine: TailscaleEngineSchema,
    authUrl: z.string().nullable(),
    message: z.string(),
  }),
  z.object({
    status: z.literal('not_installed'),
    message: z.string(),
  }),
  z.object({
    status: z.literal('stopped'),
    engine: TailscaleEngineSchema,
    backendState: z.string(),
    message: z.string(),
  }),
  z.object({
    status: z.literal('error'),
    message: z.string(),
  }),
]);
export type TailscaleState = z.infer<typeof TailscaleStateSchema>;

export const TailscalePingResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    ip: z.string(),
    latencyMs: z.number(),
    direct: z.boolean(),
    endpoint: z.string(),
    derpRegion: z.string(),
  }),
  z.object({
    status: z.literal('error'),
    ip: z.string(),
    message: z.string(),
  }),
]);
export type TailscalePingResult = z.infer<typeof TailscalePingResultSchema>;

// ---------------------------------------------------------------------------
// RustDesk Domain (Dual Engine: Embedded SpacefoldHost vs System RustDesk.app)
// ---------------------------------------------------------------------------

export const RustDeskEngineSchema = z.enum(['embedded-host', 'system', 'none']);
export type RustDeskEngine = z.infer<typeof RustDeskEngineSchema>;

export const MacPrivacyPaneSchema = z.enum(['screen-recording', 'accessibility']);
export type MacPrivacyPane = z.infer<typeof MacPrivacyPaneSchema>;

export const RustDeskStatusSchema = z.object({
  engine: RustDeskEngineSchema,
  installed: z.boolean(),
  embeddedBundled: z.boolean(),
  embeddedDaemonInstalled: z.boolean(),
  systemAppDetected: z.boolean(),
  appPath: z.string().nullable(),
  serviceRunning: z.boolean(),
  port21118Listening: z.boolean(),
  screenRecordingGranted: z.boolean().nullable(),
  accessibilityGranted: z.boolean().nullable(),
  directIpHint: z.string(),
  installedHostVersion: z.string().nullable().optional(),
  bundledHostVersion: z.string().nullable().optional(),
  bundledHostBuildMismatch: z.boolean().optional(),
});
export type RustDeskStatus = z.infer<typeof RustDeskStatusSchema>;

export const RustDeskLaunchResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    target: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type RustDeskLaunchResult = z.infer<typeof RustDeskLaunchResultSchema>;

export const RustDeskAccessConfigSchema = z.object({
  directServerEnabled: z.boolean(),
  ipWhitelist: z.array(z.string()),
  configPath: z.string(),
  fileExists: z.boolean(),
});
export type RustDeskAccessConfig = z.infer<typeof RustDeskAccessConfigSchema>;

export const UpdateRustDeskAccessConfigInputSchema = z
  .object({
    directServerEnabled: z.boolean().optional(),
    ipWhitelist: z.array(z.string().max(128)).max(128).optional(),
  })
  .refine(
    (value) => value.directServerEnabled !== undefined || value.ipWhitelist !== undefined,
    '至少需要更新一项远控访问配置',
  );
export type UpdateRustDeskAccessConfigInput = z.infer<
  typeof UpdateRustDeskAccessConfigInputSchema
>;

export const UpdateRustDeskAccessConfigResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    config: RustDeskAccessConfigSchema,
    reloaded: z.boolean(),
    warning: z.string().optional(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type UpdateRustDeskAccessConfigResult = z.infer<
  typeof UpdateRustDeskAccessConfigResultSchema
>;

// ---------------------------------------------------------------------------
// Port Forwarding / Tunnels
// ---------------------------------------------------------------------------

export const ActiveTunnelSchema = z.object({
  id: z.string(),
  peerIp: z.string(),
  remotePort: z.number().int(),
  localPort: z.number().int(),
  title: z.string(),
  path: z.string().optional(),
  https: z.boolean().optional(),
  status: z.enum(['running', 'error']),
  error: z.string().optional(),
});
export type ActiveTunnel = z.infer<typeof ActiveTunnelSchema>;

export const OpenPortInputSchema = z.object({
  peerIp: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  path: z.string().default(''),
  https: z.boolean().default(false),
  viaSsh: z.boolean().default(false),
  sshUser: z.string().optional(),
  title: z.string().optional(),
});
export type OpenPortInput = z.infer<typeof OpenPortInputSchema>;

export const OpenPortResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    url: z.string(),
    tunnel: ActiveTunnelSchema.optional(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type OpenPortResult = z.infer<typeof OpenPortResultSchema>;

// ---------------------------------------------------------------------------
// Embedded SSH PTY Sessions
// ---------------------------------------------------------------------------

export const SshStartInputSchema = z.object({
  sessionId: z.string().min(1),
  peerIp: z.string().min(1),
  peerName: z.string().min(1),
  username: z.string().max(64).optional(),
  cols: z.number().int().min(20).max(500).default(100),
  rows: z.number().int().min(5).max(200).default(32),
});
export type SshStartInput = z.infer<typeof SshStartInputSchema>;

export const SshInputSchema = z.object({
  sessionId: z.string().min(1),
  data: z.string(),
});
export type SshInput = z.infer<typeof SshInputSchema>;

export const SshResizeInputSchema = z.object({
  sessionId: z.string().min(1),
  cols: z.number().int().min(20).max(500),
  rows: z.number().int().min(5).max(200),
});
export type SshResizeInput = z.infer<typeof SshResizeInputSchema>;

export const SshSessionEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('data'),
    sessionId: z.string(),
    data: z.string(),
  }),
  z.object({
    type: z.literal('exit'),
    sessionId: z.string(),
    code: z.number().nullable(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal('error'),
    sessionId: z.string(),
    message: z.string(),
  }),
]);
export type SshSessionEvent = z.infer<typeof SshSessionEventSchema>;

export const ActionResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);
export type ActionResult = z.infer<typeof ActionResultSchema>;

// ---------------------------------------------------------------------------
// Slack Todo Inbox Domain (Bridges local slack-inbox sidecar)
// ---------------------------------------------------------------------------

export const SlackTodoStatusSchema = z.enum([
  'pending',
  'snoozed',
  'replied',
  'done',
  'ignored',
]);
export type SlackTodoStatus = z.infer<typeof SlackTodoStatusSchema>;

export const SlackTodoFilterSchema = z.enum([
  'pending',
  'snoozed',
  'replied',
  'done',
  'ignored',
  'all',
]);
export type SlackTodoFilter = z.infer<typeof SlackTodoFilterSchema>;

export const SlackTodoCountsSchema = z.object({
  pending: z.number().int().nonnegative(),
  snoozed: z.number().int().nonnegative(),
  replied: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  ignored: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type SlackTodoCounts = z.infer<typeof SlackTodoCountsSchema>;

export function createEmptySlackCounts(): SlackTodoCounts {
  return {
    pending: 0,
    snoozed: 0,
    replied: 0,
    done: 0,
    ignored: 0,
    total: 0,
  };
}

export const EMPTY_SLACK_COUNTS: Readonly<SlackTodoCounts> = Object.freeze(
  createEmptySlackCounts(),
);

export const SlackFileAttachmentSchema = z.object({
  id: z.string().min(1),
  name: z.string().default('attachment'),
  mimetype: z.string().default('application/octet-stream'),
  size: z.number().int().nonnegative().default(0),
  isImage: z.boolean().default(false),
});
export type SlackFileAttachment = z.infer<typeof SlackFileAttachmentSchema>;

export const SlackMessageReactionSchema = z.object({
  emoji: z.string().min(1).max(64),
  count: z.number().int().positive(),
  reactedByMe: z.boolean().default(false),
  imageUrl: z.string().url().optional(),
});
export type SlackMessageReaction = z.infer<typeof SlackMessageReactionSchema>;

export const SlackTodoItemSchema = z.object({
  id: z.number().int(),
  source: z.string(),
  channelId: z.string(),
  channelName: z.string(),
  channelType: z.string(),
  messageTs: z.string(),
  threadTs: z.string().nullable(),
  senderId: z.string(),
  senderName: z.string(),
  senderAvatarUrl: z.string().nullable().optional(),
  botId: z.string().nullable().optional(),
  displayText: z.string(),
  permalink: z.string().nullable(),
  hasFiles: z.boolean(),
  files: z.array(SlackFileAttachmentSchema).optional(),
  reactions: z.array(SlackMessageReactionSchema).optional(),
  isDeleted: z.boolean().optional(),
  editedAt: z.number().nullable().optional(),
  status: SlackTodoStatusSchema,
  snoozedUntil: z.number().nullable(),
  replyTs: z.string().nullable(),
  replyText: z.string().nullable(),
  note: z.string().nullable(),
  messageCreatedAt: z.number(),
  updatedAt: z.number(),
});
export type SlackTodoItem = z.infer<typeof SlackTodoItemSchema>;

export const SlackListResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    counts: SlackTodoCountsSchema,
    status: SlackTodoFilterSchema,
    items: z.array(SlackTodoItemSchema),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    missingSidecar: z.boolean().optional(),
  }),
]);
export type SlackListResult = z.infer<typeof SlackListResultSchema>;

export const SlackContextMessageSchema = z.object({
  ts: z.string(),
  time: z.string(),
  senderName: z.string(),
  senderAvatarUrl: z.string().nullable().optional(),
  text: z.string(),
  isTarget: z.boolean(),
  files: z.array(SlackFileAttachmentSchema).optional(),
  reactions: z.array(SlackMessageReactionSchema).optional(),
});
export type SlackContextMessage = z.infer<typeof SlackContextMessageSchema>;

export const SlackFilePreviewInputSchema = z.object({
  todoId: z.number().int().positive(),
  fileId: z.string().trim().min(1).max(128),
});
export type SlackFilePreviewInput = z.infer<typeof SlackFilePreviewInputSchema>;

export const SlackFilePreviewResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    dataUrl: z.string().min(1),
    mimetype: z.string().min(1),
    name: z.string(),
    size: z.number().int().nonnegative(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type SlackFilePreviewResult = z.infer<typeof SlackFilePreviewResultSchema>;

export const SlackContextResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    mode: z.enum(['thread', 'channel']),
    messages: z.array(SlackContextMessageSchema),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type SlackContextResult = z.infer<typeof SlackContextResultSchema>;

export const SlackStatusUpdateInputSchema = z.object({
  todoId: z.number().int().positive(),
  status: SlackTodoStatusSchema,
  until: z.string().optional(),
  note: z.string().max(300).optional(),
});
export type SlackStatusUpdateInput = z.infer<typeof SlackStatusUpdateInputSchema>;

export const SlackBatchStatusUpdateInputSchema = z.object({
  todoIds: z.array(z.number().int().positive()).min(1).max(200),
  status: SlackTodoStatusSchema,
  until: z.string().optional(),
  note: z.string().max(300).optional(),
});
export type SlackBatchStatusUpdateInput = z.infer<typeof SlackBatchStatusUpdateInputSchema>;

export const SlackPickedMentionSchema = z.object({
  displayName: z.string().min(1).max(128),
  token: z.string().min(1).max(128),
});
export type SlackPickedMention = z.infer<typeof SlackPickedMentionSchema>;

export const SlackTodoDraftSchema = z.object({
  todoId: z.number().int().positive(),
  draftText: z.string().max(4000),
  pickedMentions: z.array(SlackPickedMentionSchema).max(64).default([]),
  updatedAt: z.number(),
});
export type SlackTodoDraft = z.infer<typeof SlackTodoDraftSchema>;

export const SlackSaveDraftInputSchema = z.object({
  todoId: z.number().int().positive(),
  draftText: z.string().max(4000),
  pickedMentions: z.array(SlackPickedMentionSchema).max(64).default([]),
});
export type SlackSaveDraftInput = z.infer<typeof SlackSaveDraftInputSchema>;

export const SlackDraftsResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    drafts: z.array(SlackTodoDraftSchema),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type SlackDraftsResult = z.infer<typeof SlackDraftsResultSchema>;

// Hard safety guard: explicit confirmation literal required at IPC boundary.
export const SlackReplyInputSchema = z.object({
  todoId: z.number().int().positive(),
  text: z.string().trim().min(1).max(4000),
  sendToMainChannel: z.boolean().default(false),
  confirmed: z.literal(true),
});
export type SlackReplyInput = z.infer<typeof SlackReplyInputSchema>;

export const SlackReactionInputSchema = z.object({
  todoId: z.number().int().positive(),
  emoji: z.string().trim().min(1).max(64),
  markDone: z.boolean().default(true),
  remove: z.boolean().default(false),
  targetTs: z.string().trim().min(1).max(64).optional(),
  confirmed: z.literal(true),
});
export type SlackReactionInput = z.infer<typeof SlackReactionInputSchema>;

export const SlackReactionOptionSchema = z.object({
  emoji: z.string().min(1).max(64),
  count: z.number().int().nonnegative(),
  imageUrl: z.string().url().optional(),
  aliasOf: z.string().max(64).optional(),
  source: z.enum(['frequent', 'preset']),
});
export type SlackReactionOption = z.infer<typeof SlackReactionOptionSchema>;

export const SlackFrequentReactionsInputSchema = z
  .object({
    forceRefresh: z.boolean().optional(),
  })
  .optional();
export type SlackFrequentReactionsInput = z.infer<typeof SlackFrequentReactionsInputSchema>;

export const SlackFrequentReactionsResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    reactions: z.array(SlackReactionOptionSchema),
    customEmojis: z.record(z.string(), z.string().url()).default({}),
    fromCache: z.boolean(),
    hasCustomEmojiImages: z.boolean(),
    scannedItems: z.number().int().nonnegative(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    reactions: z.array(SlackReactionOptionSchema),
  }),
]);
export type SlackFrequentReactionsResult = z.infer<typeof SlackFrequentReactionsResultSchema>;

export const SlackMentionCandidateKindSchema = z.enum(['user', 'usergroup']);
export type SlackMentionCandidateKind = z.infer<typeof SlackMentionCandidateKindSchema>;

export const SlackMentionCandidateSchema = z.object({
  id: z.string().min(1),
  kind: SlackMentionCandidateKindSchema,
  displayName: z.string().min(1),
  handle: z.string().nullable(),
  subtitle: z.string().nullable(),
  avatarUrl: z.string().nullable().optional(),
  isBot: z.boolean().default(false),
});
export type SlackMentionCandidate = z.infer<typeof SlackMentionCandidateSchema>;

export const SlackMentionTargetsInputSchema = z
  .object({
    forceRefresh: z.boolean().optional(),
  })
  .optional();
export type SlackMentionTargetsInput = z.infer<typeof SlackMentionTargetsInputSchema>;

export const SlackMentionTargetsResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    candidates: z.array(SlackMentionCandidateSchema),
    userCount: z.number().int().nonnegative(),
    groupCount: z.number().int().nonnegative(),
    refreshed: z.boolean(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    candidates: z.array(SlackMentionCandidateSchema),
  }),
]);
export type SlackMentionTargetsResult = z.infer<typeof SlackMentionTargetsResultSchema>;

export const SlackReplyAssistActionSchema = z.enum([
  'draft',
  'translate_en',
  'translate_zh',
  'polish',
  'summarize',
]);
export type SlackReplyAssistAction = z.infer<typeof SlackReplyAssistActionSchema>;

export const SlackReplyAssistToneSchema = z.enum([
  'default',
  'concise',
  'polite_decline',
  'ask_details',
  'pro_en',
]);
export type SlackReplyAssistTone = z.infer<typeof SlackReplyAssistToneSchema>;

export const SlackReplyAssistContextItemSchema = z
  .object({
    senderName: z.string().max(SLACK_ASSIST_CONTEXT_MAX_INPUT_SENDER_CHARS),
    text: z.string().max(SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS),
    isTarget: z.boolean().default(false),
  })
  .transform((item) => normalizeSlackAssistContextItem(item));

export const SlackReplyAssistContextMessagesSchema = z
  .array(SlackReplyAssistContextItemSchema)
  .max(SLACK_ASSIST_CONTEXT_MAX_INPUT_ITEMS)
  .transform((items) => normalizeSlackAssistContextMessages(items));

export const SlackReplyAssistInputSchema = z.object({
  todoId: z.number().int().positive(),
  action: SlackReplyAssistActionSchema,
  draftText: z.string().max(4000).default(''),
  contextMessages: SlackReplyAssistContextMessagesSchema.default([]),
  tone: SlackReplyAssistToneSchema.optional(),
  requestId: z.string().max(64).optional(),
});
export type SlackReplyAssistInput = z.infer<typeof SlackReplyAssistInputSchema>;

export const SlackReplyAssistResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    text: z.string().min(1),
    model: z.string(),
    durationMs: z.number().nonnegative(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type SlackReplyAssistResult = z.infer<typeof SlackReplyAssistResultSchema>;

export const SlackActionResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    counts: SlackTodoCountsSchema.optional(),
    todo: SlackTodoItemSchema.optional(),
    insertedCount: z.number().int().optional(),
    updatedCount: z.number().int().nonnegative().optional(),
    skippedRepliedCount: z.number().int().nonnegative().optional(),
    autoResolvedCount: z.number().int().nonnegative().optional(),
    message: z.string().optional(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type SlackActionResult = z.infer<typeof SlackActionResultSchema>;

export const SlackListenerStateSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('connected'),
    connectedSince: z.number(),
    userLabel: z.string(),
    team: z.string(),
    avatarUrl: z.string().nullable().optional(),
    lastEventAt: z.number().nullable(),
  }),
  z.object({
    status: z.literal('connecting'),
    attempt: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal('paused_external_conflict'),
    message: z.string(),
  }),
  z.object({
    status: z.literal('unconfigured'),
    message: z.string(),
  }),
  z.object({
    status: z.literal('error'),
    message: z.string(),
    nextRetryAt: z.number().nullable(),
  }),
]);
export type SlackListenerState = z.infer<typeof SlackListenerStateSchema>;

export const SlackDoctorResultSchema = z.object({
  ok: z.boolean(),
  envFilePath: z.string(),
  envFileExists: z.boolean(),
  dbOk: z.boolean(),
  userAuthOk: z.boolean(),
  socketModeOk: z.boolean(),
  externalListenerRunning: z.boolean(),
  userLabel: z.string().optional(),
  team: z.string().optional(),
  missingRequiredScopes: z.array(z.string()),
  missingRecommendedScopes: z.array(z.string()),
  error: z.string().optional(),
});
export type SlackDoctorResult = z.infer<typeof SlackDoctorResultSchema>;

export const SlackPushEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('listener_state'),
    state: SlackListenerStateSchema,
  }),
  z.object({
    type: z.literal('todos_updated'),
    counts: SlackTodoCountsSchema,
    focusTodoId: z.number().int().optional(),
    newTodos: z
      .array(
        z.object({
          id: z.number().int(),
          source: z.string(),
          channelName: z.string(),
          senderName: z.string(),
          displayText: z.string(),
        }),
      )
      .optional(),
  }),
  z.object({
    type: z.literal('assist_stream'),
    todoId: z.number().int().positive(),
    action: SlackReplyAssistActionSchema,
    requestId: z.string().max(64).optional(),
    delta: z.string(),
    fullText: z.string(),
    done: z.boolean(),
  }),
  z.object({
    type: z.literal('draft_updated'),
    todoId: z.number().int().positive(),
    draft: SlackTodoDraftSchema.nullable(),
  }),
]);
export type SlackPushEvent = z.infer<typeof SlackPushEventSchema>;

// ---------------------------------------------------------------------------
// Mobile Companion Domain (Tailnet 100.x Bridge for Spacefold Mobile)
// ---------------------------------------------------------------------------

export const MobilePairedDeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
});
export type MobilePairedDevice = z.infer<typeof MobilePairedDeviceSchema>;

export const MobilePairingSessionSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
  host: z.string().min(1),
  port: z.number().int().min(1024).max(65535),
  macName: z.string().min(1),
  uri: z.string().min(1),
  expiresAt: z.number(),
});
export type MobilePairingSession = z.infer<typeof MobilePairingSessionSchema>;

export const MobileCompanionStatusSchema = z.object({
  enabled: z.boolean(),
  running: z.boolean(),
  bindHost: z.string().nullable(),
  port: z.number().int().min(1024).max(65535),
  macName: z.string(),
  error: z.string().nullable(),
  pairedDevices: z.array(MobilePairedDeviceSchema),
  activePairing: MobilePairingSessionSchema.nullable(),
  connectedClients: z.number().int().min(0),
});
export type MobileCompanionStatus = z.infer<typeof MobileCompanionStatusSchema>;

export const MobilePairingResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    pairing: MobilePairingSessionSchema,
    status: MobileCompanionStatusSchema,
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    status: MobileCompanionStatusSchema,
  }),
]);
export type MobilePairingResult = z.infer<typeof MobilePairingResultSchema>;

// ---------------------------------------------------------------------------
// Mobile Bridge Domain (Clipboard Sync, Mac Window Control, Bidirectional Drop)
// ---------------------------------------------------------------------------

export const MobileClipboardKindSchema = z.enum(['text', 'image', 'empty']);
export type MobileClipboardKind = z.infer<typeof MobileClipboardKindSchema>;

export const MobileClipboardSourceSchema = z.enum(['mac', 'mobile']);
export type MobileClipboardSource = z.infer<typeof MobileClipboardSourceSchema>;

export const MobileClipboardStateSchema = z.object({
  kind: MobileClipboardKindSchema,
  rev: z.number().int().nonnegative(),
  updatedAt: z.number(),
  text: z.string().optional(),
  textLength: z.number().int().nonnegative().optional(),
  imageMime: z.string().optional(),
  imageBytes: z.number().int().nonnegative().optional(),
});
export type MobileClipboardState = z.infer<typeof MobileClipboardStateSchema>;

export const MacWindowLayoutSchema = z.enum(['none', 'mobile-compact', 'maximize']);
export type MacWindowLayout = z.infer<typeof MacWindowLayoutSchema>;

export const MacWindowAppItemSchema = z.object({
  pid: z.number().int().positive(),
  bundleId: z.string(),
  appName: z.string(),
  windowTitle: z.string(),
  isActive: z.boolean(),
  isHidden: z.boolean(),
});
export type MacWindowAppItem = z.infer<typeof MacWindowAppItemSchema>;

export const MacWindowsListResultSchema = z.object({
  apps: z.array(MacWindowAppItemSchema),
  accessibilityGranted: z.boolean(),
});
export type MacWindowsListResult = z.infer<typeof MacWindowsListResultSchema>;

export const MacWindowFocusInputSchema = z
  .object({
    bundleId: z.string().trim().min(1).max(256).optional(),
    pid: z.number().int().positive().optional(),
    appName: z.string().trim().min(1).max(256).optional(),
    windowTitle: z.string().max(512).optional(),
    layout: MacWindowLayoutSchema.default('none'),
  })
  .refine(
    (v) => v.bundleId !== undefined || v.pid !== undefined || v.appName !== undefined,
    '必须提供 bundleId、pid 或 appName 之一',
  );
export type MacWindowFocusInput = z.infer<typeof MacWindowFocusInputSchema>;

export const MacWindowFocusResultSchema = z.object({
  ok: z.boolean(),
  focused: z.boolean(),
  layoutApplied: z.boolean(),
  accessibilityRequired: z.boolean(),
  message: z.string().optional(),
});
export type MacWindowFocusResult = z.infer<typeof MacWindowFocusResultSchema>;

export const MobileDropDirectionSchema = z.enum(['mac_to_mobile', 'mobile_to_mac']);
export type MobileDropDirection = z.infer<typeof MobileDropDirectionSchema>;

export const MobileDropKindSchema = z.enum(['text', 'url', 'image', 'file']);
export type MobileDropKind = z.infer<typeof MobileDropKindSchema>;

export const MobileDropTextActionSchema = z.enum(['clipboard', 'open_url', 'inbox']);
export type MobileDropTextAction = z.infer<typeof MobileDropTextActionSchema>;

export const MobileDropFileActionSchema = z.enum(['save', 'clipboard']);
export type MobileDropFileAction = z.infer<typeof MobileDropFileActionSchema>;

export const MobileDropItemSchema = z.object({
  id: z.string().min(1),
  direction: MobileDropDirectionSchema,
  kind: MobileDropKindSchema,
  title: z.string(),
  text: z.string().optional(),
  fileName: z.string().optional(),
  mime: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
  savedPath: z.string().optional(),
  createdAt: z.number(),
});
export type MobileDropItem = z.infer<typeof MobileDropItemSchema>;

export const MobileDropListResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    items: z.array(MobileDropItemSchema),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type MobileDropListResult = z.infer<typeof MobileDropListResultSchema>;

export const MobileDropSendTextInputSchema = z.object({
  text: z.string().trim().min(1, '发送内容不能为空').max(256 * 1024, '文本内容超过 256 KB 上限'),
  kind: z.enum(['text', 'url']).optional(),
  title: z.string().trim().max(200).optional(),
});
export type MobileDropSendTextInput = z.infer<typeof MobileDropSendTextInputSchema>;

export const MobileDropSendFilesInputSchema = z.object({
  filePaths: z.array(z.string().trim().min(1).max(2048)).min(1).max(20),
});
export type MobileDropSendFilesInput = z.infer<typeof MobileDropSendFilesInputSchema>;

export const MobileDropActionResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    item: MobileDropItemSchema,
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type MobileDropActionResult = z.infer<typeof MobileDropActionResultSchema>;

export const MobileDropBatchSendResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    items: z.array(MobileDropItemSchema),
    failed: z
      .array(
        z.object({
          filePath: z.string(),
          message: z.string(),
        }),
      )
      .default([]),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    canceled: z.boolean().optional(),
  }),
]);
export type MobileDropBatchSendResult = z.infer<typeof MobileDropBatchSendResultSchema>;

export const MobileBridgePushEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('clipboard_changed'),
    kind: MobileClipboardKindSchema,
    rev: z.number().int().nonnegative(),
    updatedAt: z.number(),
    source: MobileClipboardSourceSchema,
    text: z.string().optional(),
    textLength: z.number().int().nonnegative().optional(),
    imageBytes: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('drop_created'),
    item: MobileDropItemSchema,
  }),
  z.object({
    type: z.literal('drop_deleted'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('companion_status_changed'),
    connectedClients: z.number().int().min(0),
    running: z.boolean(),
  }),
  z.object({
    type: z.literal('preferences_updated'),
  }),
  z.object({
    type: z.literal('tunnels_updated'),
  }),
]);
export type MobileBridgePushEvent = z.infer<typeof MobileBridgePushEventSchema>;

// ---------------------------------------------------------------------------
// Antigravity Remote Domain (ACP Interactive Sessions & Desktop History)
// ---------------------------------------------------------------------------

export const MAX_AGY_PROMPT_IMAGES = 4;
export const MAX_AGY_PROMPT_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB decoded per image
export const MAX_AGY_PROMPT_BODY_BYTES = 16 * 1024 * 1024; // 16 MB JSON body cap (prompt route only)
export const MAX_AGY_FORK_CONTEXT_CHARS = 6_000;

export const AgyWorkspaceSourceSchema = z.enum(['desktop', 'session', 'home']);
export type AgyWorkspaceSource = z.infer<typeof AgyWorkspaceSourceSchema>;

export const AgyWorkspaceOptionSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  source: AgyWorkspaceSourceSchema,
});
export type AgyWorkspaceOption = z.infer<typeof AgyWorkspaceOptionSchema>;

export const AgyDirectoryEntrySchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  isGitRepo: z.boolean().default(false),
  updatedAt: z.number().int().nonnegative().default(0),
});
export type AgyDirectoryEntry = z.infer<typeof AgyDirectoryEntrySchema>;

export const AgyDirectoryListingSchema = z.object({
  currentPath: z.string().min(1),
  parentPath: z.string().nullable(),
  homePath: z.string().min(1),
  quickRoots: z.array(AgyWorkspaceOptionSchema),
  entries: z.array(AgyDirectoryEntrySchema),
});
export type AgyDirectoryListing = z.infer<typeof AgyDirectoryListingSchema>;

export const AgyFilePreviewSchema = z.object({
  path: z.string().min(1),
  fileName: z.string().min(1),
  content: z.string(),
  language: z.string().default('text'),
  sizeBytes: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  truncated: z.boolean().default(false),
  startLine: z.number().int().positive().nullable().default(null),
  endLine: z.number().int().positive().nullable().default(null),
  artifactSummary: z.string().nullable().default(null),
});
export type AgyFilePreview = z.infer<typeof AgyFilePreviewSchema>;

export const AgyModelOptionSchema = z.object({
  modelId: z.string().min(1),
  name: z.string().min(1),
});
export type AgyModelOption = z.infer<typeof AgyModelOptionSchema>;

export const AgyModeOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
});
export type AgyModeOption = z.infer<typeof AgyModeOptionSchema>;

export const AgySessionStatusSchema = z.enum([
  'idle',
  'running',
  'waiting_permission',
  'error',
]);
export type AgySessionStatus = z.infer<typeof AgySessionStatusSchema>;

export const AgyUsageSchema = z.object({
  usedTokens: z.number().int().nonnegative().nullable().default(null),
  maxTokens: z.number().int().nonnegative().nullable().default(null),
  inputTokens: z.number().int().nonnegative().nullable().default(null),
  outputTokens: z.number().int().nonnegative().nullable().default(null),
  cachedReadTokens: z.number().int().nonnegative().nullable().default(null),
  costUsd: z.number().nonnegative().nullable().default(null),
});
export type AgyUsage = z.infer<typeof AgyUsageSchema>;

export const AgyToolCallStatusSchema = z.enum([
  'pending',
  'in_progress',
  'completed',
  'failed',
]);
export type AgyToolCallStatus = z.infer<typeof AgyToolCallStatusSchema>;

export const AgyToolCallItemSchema = z.object({
  toolCallId: z.string().min(1),
  name: z.string(),
  title: z.string(),
  kind: z.string(),
  status: AgyToolCallStatusSchema,
  inputPreview: z.string().default(''),
  outputPreview: z.string().default(''),
  updatedAt: z.number(),
});
export type AgyToolCallItem = z.infer<typeof AgyToolCallItemSchema>;

export const AgyPermissionOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string(),
  kind: z.string(),
});
export type AgyPermissionOption = z.infer<typeof AgyPermissionOptionSchema>;

export const AgyPermissionDecisionSchema = z.enum([
  'allow_once',
  'allow_session',
  'switch_auto',
  'deny',
]);
export type AgyPermissionDecision = z.infer<typeof AgyPermissionDecisionSchema>;

export const AgyPermissionResolutionSchema = z.enum([
  'allow_once',
  'allow_session',
  'switch_auto',
  'deny',
  'cancelled',
]);
export type AgyPermissionResolution = z.infer<typeof AgyPermissionResolutionSchema>;

export const AgyPendingPermissionSchema = z.object({
  permissionId: z.string().min(1),
  sessionId: z.string().min(1),
  toolCallId: z.string(),
  toolName: z.string(),
  toolKind: z.string(),
  title: z.string(),
  commandPreview: z.string(),
  options: z.array(AgyPermissionOptionSchema),
  createdAt: z.number(),
});
export type AgyPendingPermission = z.infer<typeof AgyPendingPermissionSchema>;

export const AgyMessageRoleSchema = z.enum(['user', 'assistant', 'system']);
export type AgyMessageRole = z.infer<typeof AgyMessageRoleSchema>;

export const AgyChatMessageSchema = z.object({
  id: z.string().min(1),
  role: AgyMessageRoleSchema,
  text: z.string(),
  thinking: z.string().default(''),
  toolCalls: z.array(AgyToolCallItemSchema).default([]),
  imageCount: z.number().int().nonnegative().default(0),
  error: z.string().nullable().default(null),
  createdAt: z.number(),
  streaming: z.boolean().default(false),
});
export type AgyChatMessage = z.infer<typeof AgyChatMessageSchema>;

export const AgySessionSummarySchema = z.object({
  sessionId: z.string().min(1),
  title: z.string(),
  cwd: z.string(),
  workspaceName: z.string(),
  updatedAt: z.number(),
  status: AgySessionStatusSchema,
  modelId: z.string().nullable(),
  modeId: z.string().nullable(),
  pendingPermissionCount: z.number().int().nonnegative(),
  pendingPermissions: z.array(AgyPendingPermissionSchema).optional(),
  alwaysAllowInSession: z.boolean(),
  lastError: z.string().nullable(),
});
export type AgySessionSummary = z.infer<typeof AgySessionSummarySchema>;

export const AgySessionDetailSchema = AgySessionSummarySchema.extend({
  availableModels: z.array(AgyModelOptionSchema),
  availableModes: z.array(AgyModeOptionSchema),
  usage: AgyUsageSchema.nullable(),
  messages: z.array(AgyChatMessageSchema),
  pendingPermissions: z.array(AgyPendingPermissionSchema),
});
export type AgySessionDetail = z.infer<typeof AgySessionDetailSchema>;

export const AgyDesktopSessionSummarySchema = z.object({
  conversationId: z.string().min(1),
  title: z.string(),
  preview: z.string(),
  stepCount: z.number().int().nonnegative(),
  lastModifiedAt: z.number(),
  workspacePaths: z.array(z.string()),
  workspaceName: z.string(),
  status: z.string(),
  pinned: z.boolean().default(false),
  archived: z.boolean().default(false),
  isRunning: z.boolean().default(false),
  readOnly: z.literal(true),
});
export type AgyDesktopSessionSummary = z.infer<typeof AgyDesktopSessionSummarySchema>;

export const AgyDesktopToolSummarySchema = z.object({
  name: z.string(),
  summary: z.string(),
});
export type AgyDesktopToolSummary = z.infer<typeof AgyDesktopToolSummarySchema>;

export const AgyDesktopMessageSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  role: AgyMessageRoleSchema,
  text: z.string(),
  thinking: z.string().default(''),
  toolCalls: z.array(AgyDesktopToolSummarySchema).default([]),
  error: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  createdAt: z.number().nullable().default(null),
});
export type AgyDesktopMessage = z.infer<typeof AgyDesktopMessageSchema>;

export const AgyDesktopMessagesPageSchema = z.object({
  conversationId: z.string().min(1),
  title: z.string(),
  workspacePaths: z.array(z.string()),
  workspaceName: z.string(),
  stepCount: z.number().int().nonnegative(),
  messages: z.array(AgyDesktopMessageSchema),
  hasMore: z.boolean(),
  nextBeforeStep: z.number().int().nonnegative().nullable(),
});
export type AgyDesktopMessagesPage = z.infer<typeof AgyDesktopMessagesPageSchema>;

export const AgyStatusSchema = z.object({
  available: z.boolean(),
  version: z.string().nullable(),
  activeCount: z.number().int().nonnegative(),
  waitingPermissionCount: z.number().int().nonnegative(),
  workspaces: z.array(AgyWorkspaceOptionSchema),
  availableModels: z.array(AgyModelOptionSchema),
  availableModes: z.array(AgyModeOptionSchema),
});
export type AgyStatus = z.infer<typeof AgyStatusSchema>;

export const AgyPromptImageMimeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp']);
export type AgyPromptImageMime = z.infer<typeof AgyPromptImageMimeSchema>;

export const AgyPromptImageInputSchema = z.object({
  dataBase64: z.string().min(1),
  mimeType: AgyPromptImageMimeSchema,
});
export type AgyPromptImageInput = z.infer<typeof AgyPromptImageInputSchema>;

export const AgyCreateSessionInputSchema = z.object({
  cwd: z
    .string()
    .trim()
    .min(1, '工作区目录不能为空')
    .max(2048)
    .refine((v) => !/[\0\r\n]/.test(v), '工作区目录包含非法控制字符'),
  modelId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .nullish()
    .transform((v) => v ?? undefined),
  modeId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .nullish()
    .transform((v) => v ?? undefined),
});
export type AgyCreateSessionInput = z.infer<typeof AgyCreateSessionInputSchema>;

export const AgyPromptInputSchema = z
  .object({
    text: z
      .string()
      .max(200_000)
      .nullish()
      .transform((v) => v ?? ''),
    images: z
      .array(AgyPromptImageInputSchema)
      .max(MAX_AGY_PROMPT_IMAGES, `单次最多上传 ${MAX_AGY_PROMPT_IMAGES} 张图片`)
      .nullish()
      .transform((v) => v ?? []),
  })
  .refine(
    (v) => v.text.trim().length > 0 || v.images.length > 0,
    '消息文本和图片不能同时为空',
  );
export type AgyPromptInput = z.infer<typeof AgyPromptInputSchema>;

export const AgySessionConfigInputSchema = z
  .object({
    modeId: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .nullish()
      .transform((v) => v ?? undefined),
    modelId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .nullish()
      .transform((v) => v ?? undefined),
    alwaysAllowInSession: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.modeId !== undefined ||
      v.modelId !== undefined ||
      v.alwaysAllowInSession !== undefined,
    '至少需要提供一项配置变更',
  );
export type AgySessionConfigInput = z.infer<typeof AgySessionConfigInputSchema>;

export const AgyPermissionRespondInputSchema = z.object({
  decision: AgyPermissionDecisionSchema,
});
export type AgyPermissionRespondInput = z.infer<typeof AgyPermissionRespondInputSchema>;

export const AgyRespondPermissionIpcInputSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  permissionId: z.string().trim().min(1).max(128),
  decision: AgyPermissionDecisionSchema,
});
export type AgyRespondPermissionIpcInput = z.infer<typeof AgyRespondPermissionIpcInputSchema>;

export const AgyForkDesktopInputSchema = z.object({
  prompt: z
    .string()
    .max(40_000)
    .nullish()
    .transform((v) => {
      const trimmed = v?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : undefined;
    }),
  modelId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .nullish()
    .transform((v) => v ?? undefined),
  modeId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .nullish()
    .transform((v) => v ?? undefined),
});
export type AgyForkDesktopInput = z.infer<typeof AgyForkDesktopInputSchema>;

export const AgyPushEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('agy_session_updated'),
    session: AgySessionSummarySchema,
    usage: AgyUsageSchema.nullable().optional(),
    activeCount: z.number().int().nonnegative(),
    waitingPermissionCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('agy_message_delta'),
    sessionId: z.string().min(1),
    messageId: z.string().min(1),
    role: AgyMessageRoleSchema,
    channel: z.enum(['text', 'thinking']),
    delta: z.string(),
    updatedAt: z.number(),
  }),
  z.object({
    type: z.literal('agy_tool_call'),
    sessionId: z.string().min(1),
    messageId: z.string().min(1),
    toolCall: AgyToolCallItemSchema,
  }),
  z.object({
    type: z.literal('agy_permission_requested'),
    sessionId: z.string().min(1),
    sessionTitle: z.string(),
    permission: AgyPendingPermissionSchema,
    waitingPermissionCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('agy_permission_resolved'),
    sessionId: z.string().min(1),
    permissionId: z.string().min(1),
    decision: AgyPermissionResolutionSchema,
    waitingPermissionCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('agy_turn_finished'),
    sessionId: z.string().min(1),
    sessionTitle: z.string(),
    messageId: z.string().nullable(),
    stopReason: z.string(),
    error: z.string().nullable(),
    previewText: z.string(),
    usage: AgyUsageSchema.nullable(),
    activeCount: z.number().int().nonnegative(),
    waitingPermissionCount: z.number().int().nonnegative(),
    finishedAt: z.number(),
  }),
]);
export type AgyPushEvent = z.infer<typeof AgyPushEventSchema>;

export const MobileCompanionSseEventSchema = z.union([
  MobileBridgePushEventSchema,
  AgyPushEventSchema,
  LocalImPushEventSchema,
  MaintenancePushEventSchema,
]);
export type MobileCompanionSseEvent = z.infer<typeof MobileCompanionSseEventSchema>;

// ---------------------------------------------------------------------------
// Mac Power & System Control Domain (Battery, Keep-Awake, Wake Display)
// ---------------------------------------------------------------------------

export const DEFAULT_KEEP_AWAKE_MINUTES = 120;
export const MAX_KEEP_AWAKE_MINUTES = 720;

export const MacBatteryPowerSourceSchema = z.enum(['ac', 'battery', 'unknown']);
export type MacBatteryPowerSource = z.infer<typeof MacBatteryPowerSourceSchema>;

export const MacBatteryStatusSchema = z.object({
  hasBattery: z.boolean(),
  percent: z.number().int().min(0).max(100).nullable(),
  charging: z.boolean(),
  pluggedIn: z.boolean(),
  powerSource: MacBatteryPowerSourceSchema,
  remainingMinutes: z.number().int().nonnegative().nullable(),
});
export type MacBatteryStatus = z.infer<typeof MacBatteryStatusSchema>;

export const MacKeepAwakeStateSchema = z.object({
  active: z.boolean(),
  expiresAt: z.number().nullable(),
  remainingSec: z.number().int().nonnegative(),
  durationMinutes: z.number().int().nonnegative().nullable(),
});
export type MacKeepAwakeState = z.infer<typeof MacKeepAwakeStateSchema>;

export const MacSystemStatusSchema = z.object({
  macName: z.string(),
  battery: MacBatteryStatusSchema,
  keepAwake: MacKeepAwakeStateSchema,
  updatedAt: z.number(),
});
export type MacSystemStatus = z.infer<typeof MacSystemStatusSchema>;

export const MacKeepAwakeInputSchema = z.object({
  enabled: z.boolean(),
  durationMinutes: z.number().int().min(1).max(MAX_KEEP_AWAKE_MINUTES).optional(),
});
export type MacKeepAwakeInput = z.infer<typeof MacKeepAwakeInputSchema>;

export const MacSystemStatusResultSchema = z.discriminatedUnion('ok', [
  MacSystemStatusSchema.extend({
    ok: z.literal(true),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type MacSystemStatusResult = z.infer<typeof MacSystemStatusResultSchema>;

// ---------------------------------------------------------------------------
// Preload Bridge Contract (window.spacefoldDesk)
// ---------------------------------------------------------------------------

// ── Desktop Self-Updater (GitHub Releases + Incremental App Patch) ────────────

export const DesktopUpdatePackageSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  sha256: z.string().trim().regex(/^[0-9a-fA-F]{64}$/, '无效的 SHA-256 摘要'),
  size: z.number().int().positive(),
  fileName: z.string().trim().min(1).max(256),
});
export type DesktopUpdatePackage = z.infer<typeof DesktopUpdatePackageSchema>;

export const DesktopUpdateManifestSchema = z.object({
  version: z.string().trim().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, '无效的语义版本号'),
  publishedAt: z.string().trim().max(128).optional().default(''),
  releaseNotes: z.string().max(8192).optional().default(''),
  runtimeFingerprint: z.string().trim().max(128).optional().default(''),
  releasesUrl: z.string().trim().max(2048).optional().default(''),
  fullPackage: DesktopUpdatePackageSchema,
  appPatch: DesktopUpdatePackageSchema.optional(),
});
export type DesktopUpdateManifest = z.infer<typeof DesktopUpdateManifestSchema>;

export const DesktopUpdateModeSchema = z.enum(['app_patch', 'full_bundle']);
export type DesktopUpdateMode = z.infer<typeof DesktopUpdateModeSchema>;

export const DesktopUpdatePhaseSchema = z.enum([
  'idle',
  'checking',
  'up_to_date',
  'available',
  'downloading',
  'verifying',
  'installing',
  'error',
]);
export type DesktopUpdatePhase = z.infer<typeof DesktopUpdatePhaseSchema>;

export const DesktopUpdateStatusSchema = z.object({
  currentVersion: z.string(),
  currentRuntimeFingerprint: z.string().nullable(),
  isPackagedApp: z.boolean(),
  appBundlePath: z.string().nullable(),
  feedUrl: z.string(),
  customFeedUrl: z.string(),
  phase: DesktopUpdatePhaseSchema,
  updateAvailable: z.boolean(),
  selectedMode: DesktopUpdateModeSchema.nullable(),
  latestVersion: z.string().nullable(),
  publishedAt: z.string().nullable(),
  releaseNotes: z.string(),
  downloadSizeBytes: z.number().int().nonnegative().nullable(),
  downloadedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative().nullable(),
  percent: z.number().min(0).max(100).nullable(),
  checkedAt: z.number().int().nonnegative().nullable(),
  message: z.string().nullable(),
  error: z.string().nullable(),
  releasesPageUrl: z.string(),
});
export type DesktopUpdateStatus = z.infer<typeof DesktopUpdateStatusSchema>;

export const DesktopUpdatePushEventSchema = z.object({
  type: z.literal('status_changed'),
  status: DesktopUpdateStatusSchema,
});
export type DesktopUpdatePushEvent = z.infer<typeof DesktopUpdatePushEventSchema>;

export const DesktopUpdateFeedUrlInputSchema = z
  .string()
  .max(1024, '更新源 URL 过长')
  .refine((v) => !/[\0\r\n]/.test(v), '更新源 URL 包含非法控制字符');

export interface SpacefoldDeskApi {
  readonly platform: string;

  // Tailscale & Managed utun Daemon
  getTailscaleStatus: () => Promise<TailscaleState>;
  getTailscaleDaemonInfo: () => Promise<TailscaleDaemonInfo>;
  pingTailscalePeer: (ip: string) => Promise<TailscalePingResult>;
  installEmbeddedTailscaleDaemon: () => Promise<ActionResult>;
  uninstallEmbeddedTailscaleDaemon: () => Promise<ActionResult>;
  startTailscaleLogin: () => Promise<{ ok: true; authUrl?: string } | { ok: false; message: string }>;
  setTailscaleConnected: (connected: boolean) => Promise<ActionResult>;

  // RustDesk & Managed Embedded Host
  getRustDeskStatus: () => Promise<RustDeskStatus>;
  getRustDeskAccessConfig: () => Promise<RustDeskAccessConfig>;
  updateRustDeskAccessConfig: (
    input: UpdateRustDeskAccessConfigInput,
  ) => Promise<UpdateRustDeskAccessConfigResult>;
  launchRustDesk: (ip: string) => Promise<RustDeskLaunchResult>;
  installEmbeddedRustDeskHost: () => Promise<ActionResult>;
  uninstallEmbeddedRustDeskHost: () => Promise<ActionResult>;
  restartRustDeskHost: () => Promise<ActionResult>;
  openMacPrivacySettings: (pane: MacPrivacyPane) => Promise<ActionResult>;
  revealRustDeskHostInFinder: () => Promise<ActionResult>;
  openExternalUrl: (url: string) => Promise<ActionResult>;
  copyToClipboard: (text: string) => Promise<ActionResult>;

  // Port forwards & tunnels
  listActiveTunnels: () => Promise<ActiveTunnel[]>;
  openPortOrTunnel: (input: OpenPortInput) => Promise<OpenPortResult>;
  closeTunnel: (tunnelId: string) => Promise<ActionResult>;

  // Embedded SSH PTY
  startSshSession: (input: SshStartInput) => Promise<ActionResult>;
  writeSshInput: (input: SshInput) => Promise<ActionResult>;
  resizeSshSession: (input: SshResizeInput) => Promise<ActionResult>;
  closeSshSession: (sessionId: string) => Promise<ActionResult>;
  onSshEvent: (listener: (event: SshSessionEvent) => void) => () => void;

  // Slack Todo Inbox (Native main-process Socket Mode + SQLite WAL)
  getSlackListenerState: () => Promise<SlackListenerState>;
  restartSlackListener: () => Promise<ActionResult>;
  listSlackTodos: (filter: SlackTodoFilter) => Promise<SlackListResult>;
  getSlackTodoContext: (todoId: number) => Promise<SlackContextResult>;
  fetchSlackFilePreview: (input: SlackFilePreviewInput) => Promise<SlackFilePreviewResult>;
  updateSlackTodoStatus: (input: SlackStatusUpdateInput) => Promise<SlackActionResult>;
  batchUpdateSlackTodoStatus: (input: SlackBatchStatusUpdateInput) => Promise<SlackActionResult>;
  listSlackDrafts: () => Promise<SlackDraftsResult>;
  saveSlackDraft: (input: SlackSaveDraftInput) => Promise<ActionResult>;
  syncSlackTodos: (hours?: number) => Promise<SlackActionResult>;
  replySlackTodo: (input: SlackReplyInput) => Promise<SlackActionResult>;
  reactSlackTodo: (input: SlackReactionInput) => Promise<SlackActionResult>;
  getSlackFrequentReactions: (
    input?: SlackFrequentReactionsInput,
  ) => Promise<SlackFrequentReactionsResult>;
  listSlackMentionTargets: (
    input?: SlackMentionTargetsInput,
  ) => Promise<SlackMentionTargetsResult>;
  assistSlackReply: (input: SlackReplyAssistInput) => Promise<SlackReplyAssistResult>;
  cancelSlackReplyAssist: () => Promise<ActionResult>;
  doctorSlackInbox: () => Promise<SlackDoctorResult>;
  pickSlackEnvFile: () => Promise<PickSlackEnvFileResult>;
  onSlackEvent: (listener: (event: SlackPushEvent) => void) => () => void;

  // Mobile Companion (Tailnet-only bridge for Spacefold Mobile)
  getMobileCompanionStatus: () => Promise<MobileCompanionStatus>;
  setMobileCompanionEnabled: (enabled: boolean) => Promise<MobileCompanionStatus>;
  createMobilePairingSession: () => Promise<MobilePairingResult>;
  revokeMobileDevice: (deviceId: string) => Promise<MobileCompanionStatus>;
  revokeAllMobileDevices: () => Promise<MobileCompanionStatus>;

  // Mobile Bridge (Bidirectional Drop & Realtime Events)
  listMobileDrops: () => Promise<MobileDropListResult>;
  sendMobileDropText: (input: MobileDropSendTextInput) => Promise<MobileDropActionResult>;
  sendMobileDropClipboard: () => Promise<MobileDropActionResult>;
  sendMobileDropFiles: (input: MobileDropSendFilesInput) => Promise<MobileDropBatchSendResult>;
  pickAndSendMobileDropFiles: () => Promise<MobileDropBatchSendResult>;
  deleteMobileDrop: (dropId: string) => Promise<ActionResult>;
  revealMobileDropFile: (dropId: string) => Promise<ActionResult>;
  getMacSystemStatus: () => Promise<MacSystemStatusResult>;
  setMacKeepAwake: (input: MacKeepAwakeInput) => Promise<MacSystemStatusResult>;
  wakeMacDisplay: () => Promise<ActionResult>;
  getPathForDroppedFile: (file: File) => string | null;
  onMobileBridgeEvent: (listener: (event: MobileBridgePushEvent) => void) => () => void;

  // Antigravity Remote (Desktop monitoring & permission approval)
  getAgyStatus: () => Promise<AgyStatus>;
  listAgySessions: () => Promise<AgySessionSummary[]>;
  cancelAgySession: (sessionId: string) => Promise<ActionResult>;
  respondAgyPermission: (input: AgyRespondPermissionIpcInput) => Promise<ActionResult>;
  onAgyEvent: (listener: (event: AgyPushEvent) => void) => () => void;

  // Desktop Self-Updater
  getDesktopUpdateStatus: () => Promise<DesktopUpdateStatus>;
  checkDesktopUpdates: () => Promise<DesktopUpdateStatus>;
  installDesktopUpdate: () => Promise<ActionResult>;
  cancelDesktopUpdate: () => Promise<ActionResult>;
  setDesktopUpdateFeedUrl: (feedUrl: string) => Promise<DesktopUpdateStatus>;
  onDesktopUpdateEvent: (listener: (event: DesktopUpdatePushEvent) => void) => () => void;

  // Local Agent IM Bridge (local-im-agent)
  readonly im: SpacefoldDeskImApi;

  // Universal Maintenance Board (Multi-Repo Backlog, Today & Standup)
  readonly maintenance: SpacefoldDeskMaintenanceApi;

  // Unified E2EE Password Vault
  readonly vault: SpacefoldDeskVaultApi;

  // Preferences & window
  getPreferences: () => Promise<DeskPreferences>;
  setTheme: (theme: ThemeMode) => Promise<DeskPreferences>;
  setSshFontSize: (fontSize: number) => Promise<DeskPreferences>;
  setVaultQuickAccessShortcut: (shortcut: string) => Promise<DeskPreferences>;
  setSlackEnvPath: (envPath: string) => Promise<DeskPreferences>;
  setSlackSyncHours: (hours: z.infer<typeof SlackSyncHoursSchema>) => Promise<DeskPreferences>;
  setSlackAgyConfig: (input: SlackAgyConfigInput) => Promise<DeskPreferences>;
  updateSlackSettings: (patch: SlackPreferencesPatch) => Promise<DeskPreferences>;
  savePeerConfig: (input: SavePeerConfigInput) => Promise<DeskPreferences>;
  upsertPortPreset: (preset: UpsertPortPresetInput) => Promise<DeskPreferences>;
  deletePortPreset: (presetId: string) => Promise<DeskPreferences>;
}
