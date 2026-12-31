import { z } from 'zod';
import {
  DEFAULT_DARK_BG_COLOR,
  DEFAULT_DARK_FG_COLOR,
  DEFAULT_DARK_PRESET,
  DEFAULT_SSH_FONT_SIZE,
  DEFAULT_UI_FONT_FAMILY,
  DEFAULT_UI_ZOOM_FACTOR,
  DarkThemePresetSchema,
  HexColorSchema,
  ThemeModeSchema,
  UiFontFamilySchema,
  UiZoomFactorSchema,
  type ThemeMode,
  type UiAppearancePatch,
} from './appearance';
import {
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  DEFAULT_SLACK_SYNC_HOURS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_ITEMS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_SENDER_CHARS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS,
  SLACK_ASSIST_DRAFT_MAX_INPUT_CHARS,
  normalizeSlackAssistContextItem,
  normalizeSlackAssistContextMessages,
  normalizeSlackAssistDraftText,
} from './constants';
import {
  DEFAULT_LOCAL_IM_URL,
  LocalImPushEventSchema,
  LocalImUrlSchema,
  type SpacefoldDeskImApi,
} from './local-im-types';
import { type SpacefoldDeskVaultApi } from './vault-types';

export * from './appearance';
export * from './local-im-types';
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
  'messages',
  'vault',
  'settings',
]);
export type NavTab = z.infer<typeof NavTabSchema>;

// ---------------------------------------------------------------------------
// Theme & Preferences
// ---------------------------------------------------------------------------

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
  DEFAULT_SLACK_SYNC_HOURS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_ITEMS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_SENDER_CHARS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS,
  SLACK_ASSIST_CONTEXT_MAX_ITEMS,
  SLACK_ASSIST_CONTEXT_MAX_SENDER_CHARS,
  SLACK_ASSIST_CONTEXT_MAX_TEXT_CHARS,
  SLACK_ASSIST_DRAFT_MAX_CHARS,
  SLACK_ASSIST_DRAFT_MAX_INPUT_CHARS,
  SLACK_SYNC_HOUR_OPTIONS,
  clampAgyEffortForModel,
  formatAgyModelEffortSummary,
  formatSlackSyncHoursLabel,
  getAgyModelSpec,
  normalizeSlackAssistContextItem,
  normalizeSlackAssistContextMessages,
  normalizeSlackAssistDraftText,
  sliceSafeUtf16,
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
  darkPreset: DarkThemePresetSchema.default(DEFAULT_DARK_PRESET),
  darkBgColor: HexColorSchema.default(DEFAULT_DARK_BG_COLOR),
  darkFgColor: HexColorSchema.default(DEFAULT_DARK_FG_COLOR),
  uiFontFamily: UiFontFamilySchema.default(DEFAULT_UI_FONT_FAMILY),
  uiZoomFactor: UiZoomFactorSchema.default(DEFAULT_UI_ZOOM_FACTOR),
  sshFontSize: z.number().min(10).max(24).default(DEFAULT_SSH_FONT_SIZE),
  peerConfigs: z.record(z.string(), PeerCustomConfigSchema).default({}),
  portPresets: z.array(PortPresetSchema).default([]),
  trayShortcut: z.string().default('CommandOrControl+Shift+S'),
  sendClipboardShortcut: z.string().max(128).default(DEFAULT_SEND_CLIPBOARD_SHORTCUT),
  vaultQuickAccessShortcut: z.string().max(128).default(DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT),
  desktopUpdateFeedUrl: z.string().max(1024).default(''),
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
    darkPreset: DEFAULT_DARK_PRESET,
    darkBgColor: DEFAULT_DARK_BG_COLOR,
    darkFgColor: DEFAULT_DARK_FG_COLOR,
    uiFontFamily: DEFAULT_UI_FONT_FAMILY,
    uiZoomFactor: DEFAULT_UI_ZOOM_FACTOR,
    sshFontSize: DEFAULT_SSH_FONT_SIZE,
    peerConfigs: {},
    portPresets: [],
    trayShortcut: 'CommandOrControl+Shift+S',
    sendClipboardShortcut: DEFAULT_SEND_CLIPBOARD_SHORTCUT,
    vaultQuickAccessShortcut: DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT,
    desktopUpdateFeedUrl: '',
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

export const SlackChannelTypeSchema = z.enum(['channel', 'group', 'im', 'mpim']);
export type SlackChannelType = z.infer<typeof SlackChannelTypeSchema>;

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
  conversationKey: z.string().min(1).optional(),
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

export const SlackPermalinkResolveInputSchema = z.object({
  url: z.string().trim().min(1).max(1024),
});
export type SlackPermalinkResolveInput = z.infer<typeof SlackPermalinkResolveInputSchema>;

export const SlackPermalinkPreviewSchema = z.object({
  permalink: z.string().min(1),
  channelId: z.string().min(1),
  channelName: z.string().min(1),
  channelType: SlackChannelTypeSchema,
  messageTs: z.string().min(1),
  threadTs: z.string().nullable(),
  isThreadReply: z.boolean(),
  senderName: z.string().min(1),
  senderAvatarUrl: z.string().nullable().optional(),
  text: z.string(),
  time: z.string(),
  replyCount: z.number().int().nonnegative().optional(),
  matchingTodoId: z.number().int().positive().nullable(),
  matchingTodoStatus: SlackTodoStatusSchema.nullable(),
});
export type SlackPermalinkPreview = z.infer<typeof SlackPermalinkPreviewSchema>;

export const SlackPermalinkPreviewResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    preview: SlackPermalinkPreviewSchema,
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    code: z.enum(['invalid_url', 'unconfigured', 'not_found', 'api_error']).optional(),
  }),
]);
export type SlackPermalinkPreviewResult = z.infer<typeof SlackPermalinkPreviewResultSchema>;

export const SlackLinkThreadInputSchema = z.object({
  url: z.string().trim().min(1).max(1024),
});
export type SlackLinkThreadInput = z.infer<typeof SlackLinkThreadInputSchema>;

export const SlackLinkThreadResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    permalink: z.string().min(1),
    channelId: z.string().min(1),
    channelName: z.string().min(1),
    channelType: SlackChannelTypeSchema,
    messageTs: z.string().min(1),
    threadTs: z.string().nullable(),
    mode: z.enum(['thread', 'channel']),
    messages: z.array(SlackContextMessageSchema),
    matchingTodoId: z.number().int().positive().nullable(),
    matchingTodoStatus: SlackTodoStatusSchema.nullable(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    code: z.enum(['invalid_url', 'unconfigured', 'not_found', 'api_error']).optional(),
  }),
]);
export type SlackLinkThreadResult = z.infer<typeof SlackLinkThreadResultSchema>;

export const SlackReplyByLinkInputSchema = z.object({
  channelId: z
    .string()
    .trim()
    .regex(/^[CGD][A-Z0-9]{4,20}$/, '无效的 Slack 频道 ID'),
  channelType: SlackChannelTypeSchema.optional(),
  messageTs: z
    .string()
    .trim()
    .regex(/^\d{10}\.\d{3,10}$/, '无效的 Slack 消息时间戳'),
  threadTs: z
    .string()
    .trim()
    .regex(/^\d{10}\.\d{3,10}$/, '无效的 Slack 线程时间戳')
    .nullable()
    .optional(),
  text: z.string().trim().min(1, '回复内容不能为空').max(4000, '回复内容不能超过 4000 字符'),
  sendToMainChannel: z.boolean().default(false),
  confirmed: z.literal(true),
});
export type SlackReplyByLinkInput = z.infer<typeof SlackReplyByLinkInputSchema>;

export const SlackReplyByLinkResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    ts: z.string().nullable(),
    message: z.string().optional(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
  }),
]);
export type SlackReplyByLinkResult = z.infer<typeof SlackReplyByLinkResultSchema>;

// ---------------------------------------------------------------------------
// GitHub Link Preview & In-App Quick Drawer
// ---------------------------------------------------------------------------

export const GitHubLinkKindSchema = z.enum(['pull', 'issue', 'commit', 'repo']);
export type GitHubLinkKind = z.infer<typeof GitHubLinkKindSchema>;

export const GitHubLinkStateSchema = z.enum([
  'open',
  'closed',
  'merged',
  'draft',
  'closed_not_planned',
]);
export type GitHubLinkState = z.infer<typeof GitHubLinkStateSchema>;

export const GitHubCiStatusSchema = z.enum(['success', 'failure', 'pending', 'neutral']);
export type GitHubCiStatus = z.infer<typeof GitHubCiStatusSchema>;

export const GitHubLabelSchema = z.object({
  name: z.string(),
  color: z.string().optional(),
});
export type GitHubLabel = z.infer<typeof GitHubLabelSchema>;

export const GitHubCiSummarySchema = z.object({
  status: GitHubCiStatusSchema,
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type GitHubCiSummary = z.infer<typeof GitHubCiSummarySchema>;

export const GitHubLinkResolveInputSchema = z.object({
  url: z.string().trim().min(1).max(1024),
});
export type GitHubLinkResolveInput = z.infer<typeof GitHubLinkResolveInputSchema>;

export const GitHubLinkDetailInputSchema = z.object({
  url: z.string().trim().min(1).max(1024),
  forceRefresh: z.boolean().optional(),
});
export type GitHubLinkDetailInput = z.infer<typeof GitHubLinkDetailInputSchema>;

export const GitHubLinkPreviewSchema = z.object({
  url: z.string().min(1),
  kind: GitHubLinkKindSchema,
  owner: z.string().min(1),
  repo: z.string().min(1),
  fullRepo: z.string().min(1),
  number: z.number().int().positive().optional(),
  sha: z.string().optional(),
  title: z.string(),
  subtitle: z.string().optional(),
  state: GitHubLinkStateSchema.optional(),
  authorLogin: z.string().optional(),
  authorAvatarUrl: z.string().nullable().optional(),
  updatedAt: z.string().optional(),
  headRef: z.string().optional(),
  baseRef: z.string().optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  changedFiles: z.number().int().nonnegative().optional(),
  commentsCount: z.number().int().nonnegative().optional(),
  labels: z.array(GitHubLabelSchema).optional(),
  ci: GitHubCiSummarySchema.nullable().optional(),
  language: z.string().nullable().optional(),
  stars: z.number().int().nonnegative().optional(),
  forks: z.number().int().nonnegative().optional(),
  isPrivate: z.boolean().optional(),
});
export type GitHubLinkPreview = z.infer<typeof GitHubLinkPreviewSchema>;

export const GitHubLinkPreviewResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    preview: GitHubLinkPreviewSchema,
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    code: z.enum(['invalid_url', 'auth_required', 'not_found', 'rate_limited', 'api_error']).optional(),
  }),
]);
export type GitHubLinkPreviewResult = z.infer<typeof GitHubLinkPreviewResultSchema>;

export const GitHubCheckRunItemSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  detailsUrl: z.string().nullable().optional(),
});
export type GitHubCheckRunItem = z.infer<typeof GitHubCheckRunItemSchema>;

export const GitHubReviewItemSchema = z.object({
  authorLogin: z.string(),
  authorAvatarUrl: z.string().nullable().optional(),
  state: z.string(),
  submittedAt: z.string().optional(),
});
export type GitHubReviewItem = z.infer<typeof GitHubReviewItemSchema>;

export const GitHubChangedFileItemSchema = z.object({
  filename: z.string(),
  status: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
export type GitHubChangedFileItem = z.infer<typeof GitHubChangedFileItemSchema>;

export const GitHubCommentItemSchema = z.object({
  id: z.number().int().positive(),
  authorLogin: z.string(),
  authorAvatarUrl: z.string().nullable().optional(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string().optional(),
});
export type GitHubCommentItem = z.infer<typeof GitHubCommentItemSchema>;

export const GitHubLinkDetailSchema = z.object({
  preview: GitHubLinkPreviewSchema,
  body: z.string(),
  checks: z.array(GitHubCheckRunItemSchema).optional(),
  reviews: z.array(GitHubReviewItemSchema).optional(),
  files: z.array(GitHubChangedFileItemSchema).optional(),
  comments: z.array(GitHubCommentItemSchema).optional(),
  topics: z.array(z.string()).optional(),
  defaultBranch: z.string().optional(),
  licenseName: z.string().nullable().optional(),
  openIssuesCount: z.number().int().nonnegative().optional(),
});
export type GitHubLinkDetail = z.infer<typeof GitHubLinkDetailSchema>;

export const GitHubLinkDetailResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    detail: GitHubLinkDetailSchema,
  }),
  z.object({
    ok: z.literal(false),
    message: z.string(),
    code: z.enum(['invalid_url', 'auth_required', 'not_found', 'rate_limited', 'api_error']).optional(),
  }),
]);
export type GitHubLinkDetailResult = z.infer<typeof GitHubLinkDetailResultSchema>;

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

export const SlackReplyAssistDraftTextSchema = z
  .string()
  .max(SLACK_ASSIST_DRAFT_MAX_INPUT_CHARS)
  .transform((text) => normalizeSlackAssistDraftText(text));

export const SlackReplyAssistInputSchema = z.object({
  todoId: z.number().int().positive(),
  action: SlackReplyAssistActionSchema,
  draftText: SlackReplyAssistDraftTextSchema.default(''),
  contextMessages: SlackReplyAssistContextMessagesSchema.default([]),
  tone: SlackReplyAssistToneSchema.optional(),
  requestId: z.string().max(64).optional(),
});
export type SlackReplyAssistInput = z.input<typeof SlackReplyAssistInputSchema>;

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

export const MacDisplayInfoSchema = z.object({
  index: z.number().int().nonnegative(),
  displayId: z.number().int().nonnegative().optional(),
  isPrimary: z.boolean(),
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
  scale: z.number().positive().default(1),
});
export type MacDisplayInfo = z.infer<typeof MacDisplayInfoSchema>;

export const MacWindowAppItemSchema = z.object({
  pid: z.number().int().positive(),
  bundleId: z.string(),
  appName: z.string(),
  windowTitle: z.string(),
  isActive: z.boolean(),
  isHidden: z.boolean(),
  displayIndex: z.number().int().nonnegative().optional(),
  displayOriginX: z.number().optional(),
  displayOriginY: z.number().optional(),
});
export type MacWindowAppItem = z.infer<typeof MacWindowAppItemSchema>;

export const MacActiveAppSchema = z.object({
  pid: z.number().int().positive(),
  bundleId: z.string(),
  appName: z.string(),
  windowTitle: z.string().default(''),
  updatedAt: z.number(),
  displayIndex: z.number().int().nonnegative().optional(),
  displayId: z.number().int().nonnegative().optional(),
  displayOriginX: z.number().optional(),
  displayOriginY: z.number().optional(),
  displayCount: z.number().int().positive().optional(),
});
export type MacActiveApp = z.infer<typeof MacActiveAppSchema>;

export const MacWindowsListResultSchema = z.object({
  apps: z.array(MacWindowAppItemSchema),
  displays: z.array(MacDisplayInfoSchema).optional(),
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
    targetDisplayIndex: z.number().int().min(0).max(15).optional(),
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
  movedToDisplay: z.boolean().optional(),
  displayIndex: z.number().int().nonnegative().optional(),
  displayOriginX: z.number().optional(),
  displayOriginY: z.number().optional(),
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
    type: z.literal('active_app_changed'),
    pid: z.number().int().positive(),
    bundleId: z.string(),
    appName: z.string(),
    windowTitle: z.string().default(''),
    updatedAt: z.number(),
    displayIndex: z.number().int().nonnegative().optional(),
    displayId: z.number().int().nonnegative().optional(),
    displayOriginX: z.number().optional(),
    displayOriginY: z.number().optional(),
    displayCount: z.number().int().positive().optional(),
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
// Mac FS Browser Domain (Read-Only Home-Contained Directory & File Preview)
// ---------------------------------------------------------------------------

export const MacFsQuickRootSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  source: z.literal('home'),
});
export type MacFsQuickRoot = z.infer<typeof MacFsQuickRootSchema>;

export const MacFsDirectoryEntrySchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  isGitRepo: z.boolean().default(false),
  updatedAt: z.number().int().nonnegative().default(0),
});
export type MacFsDirectoryEntry = z.infer<typeof MacFsDirectoryEntrySchema>;

export const MacFsDirectoryListingSchema = z.object({
  currentPath: z.string().min(1),
  parentPath: z.string().nullable(),
  homePath: z.string().min(1),
  quickRoots: z.array(MacFsQuickRootSchema),
  entries: z.array(MacFsDirectoryEntrySchema),
});
export type MacFsDirectoryListing = z.infer<typeof MacFsDirectoryListingSchema>;

export const MacFsFilePreviewSchema = z.object({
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
export type MacFsFilePreview = z.infer<typeof MacFsFilePreviewSchema>;

export const MobileCompanionSseEventSchema = z.union([
  MobileBridgePushEventSchema,
  LocalImPushEventSchema,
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
  accessibilityGranted: z.boolean().nullable().optional(),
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

  // GitHub Link Preview & Quick Drawer
  resolveGitHubLink: (input: GitHubLinkResolveInput) => Promise<GitHubLinkPreviewResult>;
  getGitHubLinkDetail: (input: GitHubLinkDetailInput) => Promise<GitHubLinkDetailResult>;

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

  // Slack Todo Inbox (Managed by local-im-agent Slack Service Plugin)
  getSlackListenerState: () => Promise<SlackListenerState>;
  restartSlackListener: () => Promise<ActionResult>;
  listSlackTodos: (filter: SlackTodoFilter) => Promise<SlackListResult>;
  getSlackTodoContext: (todoId: number) => Promise<SlackContextResult>;
  resolveSlackPermalink: (
    input: SlackPermalinkResolveInput,
  ) => Promise<SlackPermalinkPreviewResult>;
  getSlackThreadByLink: (input: SlackLinkThreadInput) => Promise<SlackLinkThreadResult>;
  replySlackThreadByLink: (input: SlackReplyByLinkInput) => Promise<SlackReplyByLinkResult>;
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

  // Desktop Self-Updater
  getDesktopUpdateStatus: () => Promise<DesktopUpdateStatus>;
  checkDesktopUpdates: () => Promise<DesktopUpdateStatus>;
  installDesktopUpdate: () => Promise<ActionResult>;
  cancelDesktopUpdate: () => Promise<ActionResult>;
  setDesktopUpdateFeedUrl: (feedUrl: string) => Promise<DesktopUpdateStatus>;
  onDesktopUpdateEvent: (listener: (event: DesktopUpdatePushEvent) => void) => () => void;

  // Local Agent IM Bridge (local-im-agent)
  readonly im: SpacefoldDeskImApi;

  // Unified E2EE Password Vault
  readonly vault: SpacefoldDeskVaultApi;

  // Preferences & window
  getPreferences: () => Promise<DeskPreferences>;
  setTheme: (theme: ThemeMode) => Promise<DeskPreferences>;
  updateAppearance: (patch: UiAppearancePatch) => Promise<DeskPreferences>;
  setSshFontSize: (fontSize: number) => Promise<DeskPreferences>;
  setVaultQuickAccessShortcut: (shortcut: string) => Promise<DeskPreferences>;
  setSlackSyncHours: (hours: z.infer<typeof SlackSyncHoursSchema>) => Promise<DeskPreferences>;
  setSlackAgyConfig: (input: SlackAgyConfigInput) => Promise<DeskPreferences>;
  updateSlackSettings: (patch: SlackPreferencesPatch) => Promise<DeskPreferences>;
  savePeerConfig: (input: SavePeerConfigInput) => Promise<DeskPreferences>;
  upsertPortPreset: (preset: UpsertPortPresetInput) => Promise<DeskPreferences>;
  deletePortPreset: (presetId: string) => Promise<DeskPreferences>;
}
