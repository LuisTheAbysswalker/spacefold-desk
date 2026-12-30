import { z } from 'zod';
import {
  SLACK_ASSIST_CONTEXT_MAX_INPUT_ITEMS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_SENDER_CHARS,
  SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS,
  SLACK_ASSIST_DRAFT_MAX_INPUT_CHARS,
  normalizeSlackAssistContextItem,
  normalizeSlackAssistContextMessages,
  normalizeSlackAssistDraftText,
  sliceSafeUtf16,
} from '../constants';

// ---------------------------------------------------------------------------
// Constants & Loopback URL Guard
// ---------------------------------------------------------------------------

export const DEFAULT_LOCAL_IM_URL = 'http://127.0.0.1:3890';
export const LOCAL_IM_MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024; // 16 MiB

const STRICT_LOOPBACK_HTTP_URL_RE =
  /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):([1-9]\d{0,4})\/?$/i;

export type LocalImUrlValidationResult =
  | { readonly ok: true; readonly normalizedUrl: string }
  | { readonly ok: false; readonly message: string };

/**
 * Strictly validates that a `localImUrl` is an explicit loopback HTTP origin:
 * `http://127.0.0.1:<port>`, `http://[::1]:<port>`, or `http://localhost:<port>`.
 * Rejects non-http schemes, credentials, paths, query strings, hashes, and non-loopback hosts.
 */
export function validateLocalImUrl(rawUrl: string): LocalImUrlValidationResult {
  if (typeof rawUrl !== 'string') {
    return { ok: false, message: 'Agent IM 地址必须是字符串' };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'Agent IM 地址不能为空' };
  }
  if (trimmed.length > 256 || /[\0\r\n\s]/.test(trimmed)) {
    return { ok: false, message: 'Agent IM 地址包含非法字符或过长' };
  }
  const match = STRICT_LOOPBACK_HTTP_URL_RE.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      message:
        '仅允许本机回环 HTTP 地址（http://127.0.0.1:<端口>、http://[::1]:<端口> 或 http://localhost:<端口>）',
    };
  }
  const hostRaw = match[1];
  const portRaw = match[2];
  if (!hostRaw || !portRaw) {
    return { ok: false, message: 'Agent IM 地址格式无效' };
  }
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, message: 'Agent IM 端口必须在 1–65535 之间' };
  }
  const normalizedUrl = `http://${hostRaw.toLowerCase()}:${port}`;
  try {
    const parsed = new URL(normalizedUrl);
    if (
      parsed.protocol !== 'http:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return { ok: false, message: 'Agent IM 地址不能包含凭据、路径或查询参数' };
    }
  } catch {
    return { ok: false, message: 'Agent IM 地址无法解析' };
  }
  return { ok: true, normalizedUrl };
}

export const LocalImUrlSchema = z
  .string()
  .trim()
  .superRefine((val, ctx) => {
    const result = validateLocalImUrl(val);
    if (!result.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: result.message,
      });
    }
  })
  .transform((val) => {
    const result = validateLocalImUrl(val);
    return result.ok ? result.normalizedUrl : val;
  });

export const LocalImIdSchema = z
  .string()
  .trim()
  .min(1, 'ID 不能为空')
  .max(128, 'ID 过长')
  .refine((v) => !/[\0\r\n/\\]/.test(v) && v !== '.' && v !== '..', 'ID 包含非法字符');

// ---------------------------------------------------------------------------
// Core Domain Enums
// ---------------------------------------------------------------------------

export const LocalImFolderSchema = z.enum(['all', 'chats', 'topics', 'channels']);
export type LocalImFolder = z.infer<typeof LocalImFolderSchema>;

export const LocalImChatFolderSchema = z.enum(['chats', 'topics', 'channels']);
export type LocalImChatFolder = z.infer<typeof LocalImChatFolderSchema>;

export const LocalImChatKindSchema = z.enum(['dm', 'forum', 'channel']);
export type LocalImChatKind = z.infer<typeof LocalImChatKindSchema>;

export const LocalImMessageKindSchema = z.enum([
  'text',
  'stream',
  'approval',
  'picker',
  'file',
  'alert',
  'system',
]);
export type LocalImMessageKind = z.infer<typeof LocalImMessageKindSchema>;

export const LocalImReactionStateSchema = z
  .enum(['working', 'queued', 'done', 'error'])
  .nullable();
export type LocalImReactionState = z.infer<typeof LocalImReactionStateSchema>;

export const LocalImMessageStatusSchema = z.enum([
  'sending',
  'sent',
  'streaming',
  'final',
  'failed',
  'aborted',
]);
export type LocalImMessageStatus = z.infer<typeof LocalImMessageStatusSchema>;

export const LocalImBackendSchema = z.enum(['antigravity', 'codex']);
export type LocalImBackend = z.infer<typeof LocalImBackendSchema>;

export const LocalImEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export type LocalImEffort = z.infer<typeof LocalImEffortSchema>;

export const LocalImTopicSourceKindSchema = z.enum([
  'manual',
  'engineering_pr',
  'post_deploy',
  'flow',
  'goal',
  'digest',
  'system',
]);
export type LocalImTopicSourceKind = z.infer<typeof LocalImTopicSourceKindSchema>;

export const LocalImTopicBadgeStateSchema = z.enum([
  'active',
  'running',
  'awaiting_approval',
  'watching',
  'warning',
  'merged',
  'completed',
  'failed',
  'paused',
]);
export type LocalImTopicBadgeState = z.infer<typeof LocalImTopicBadgeStateSchema>;

export const LocalImTopicLinkSchema = z.object({
  label: z.string(),
  url: z.string(),
});
export type LocalImTopicLink = z.infer<typeof LocalImTopicLinkSchema>;

export const LocalImTopicMetaSchema = z.object({
  subtitle: z.string().optional(),
  repoId: z.string().optional(),
  repoName: z.string().optional(),
  githubRepo: z.string().optional(),
  prNumber: z.number().int().optional(),
  prUrl: z.string().optional(),
  branchName: z.string().optional(),
  runId: z.string().optional(),
  watchId: z.string().optional(),
  flowId: z.string().optional(),
  flowName: z.string().optional(),
  goalId: z.string().optional(),
  workspacePath: z.string().optional(),
  links: z.array(LocalImTopicLinkSchema).optional(),
});
export type LocalImTopicMeta = z.infer<typeof LocalImTopicMetaSchema>;

export const LocalImUnifiedApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'executing',
  'executed',
  'saved_draft',
  'denied',
  'expired',
  'superseded_manual',
  'failed',
]);
export type LocalImUnifiedApprovalStatus = z.infer<typeof LocalImUnifiedApprovalStatusSchema>;

export const LocalImUnifiedApprovalCardSchema = z.object({
  approvalId: z.string().min(1),
  shortId: z.string(),
  sourceKind: z.string(),
  sourceLabel: z.string(),
  title: z.string(),
  status: LocalImUnifiedApprovalStatusSchema,
  originPlatform: z.string(),
  originChatLabel: z.string(),
  originUrl: z.string().optional(),
  originSenderLabel: z.string().optional(),
  triggerPreview: z.string().optional(),
  proposedText: z.string(),
  readOnlySummary: z.string().optional(),
  needsAttention: z.boolean().optional(),
  attentionReason: z.string().optional(),
  allowSaveDraft: z.boolean().optional(),
  approveLabel: z.string().optional(),
  saveDraftLabel: z.string().optional(),
  denyLabel: z.string().optional(),
  expiresAt: z.string().optional(),
  resolutionNote: z.string().optional(),
  decidedAt: z.string().optional(),
  decidedBy: z.string().optional(),
});
export type LocalImUnifiedApprovalCard = z.infer<typeof LocalImUnifiedApprovalCardSchema>;

export const LocalImAutomationCardSchema = z.object({
  sourceKind: LocalImTopicSourceKindSchema,
  sourceLabel: z.string(),
  headline: z.string(),
  badgeText: z.string().optional(),
  tone: z.enum(['neutral', 'info', 'success', 'warn', 'error']).optional(),
  details: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  links: z.array(LocalImTopicLinkSchema).optional(),
  collapsible: z.boolean().optional(),
});
export type LocalImAutomationCard = z.infer<typeof LocalImAutomationCardSchema>;

// ---------------------------------------------------------------------------
// Core Entities (Matches /api/im/v1/* wire protocol)
// ---------------------------------------------------------------------------

export const LocalImChatSchema = z.object({
  id: z.string().min(1),
  kind: LocalImChatKindSchema,
  title: z.string(),
  subtitle: z.string().nullish(),
  avatarGlyph: z.string().nullish(),
  folder: LocalImChatFolderSchema,
  pinnedRank: z.number().int(),
  mutedUntil: z.number().nullable(),
  defaultBackend: LocalImBackendSchema.nullish(),
  defaultModel: z.string().nullish(),
  defaultEffort: LocalImEffortSchema.nullish(),
  workspacePath: z.string().nullish(),
  personaKey: z.string().nullish(),
  sessionKey: z.string().nullish(),
  unreadCount: z.number().int().nonnegative(),
  readSeq: z.number().int().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
  lastMessagePreview: z.string().nullish(),
  lastMessageAt: z.string().nullish(),
  draftText: z.string().nullish(),
  draftReplyToId: z.string().nullish(),
  isRunning: z.boolean(),
  hasPendingApproval: z.boolean(),
  topicCount: z.number().int().nonnegative().optional(),
  openTopicCount: z.number().int().nonnegative().optional(),
  pendingApprovalCount: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LocalImChat = z.infer<typeof LocalImChatSchema>;

export const LocalImTopicSchema = z.object({
  id: z.string().min(1),
  chatId: z.string().min(1),
  title: z.string(),
  iconGlyph: z.string().nullish(),
  status: z.enum(['open', 'closed']),
  pinnedRank: z.number().int(),
  sessionKey: z.string().min(1),
  externalKey: z.string().nullish(),
  sourceKind: LocalImTopicSourceKindSchema.optional(),
  badgeState: LocalImTopicBadgeStateSchema.nullish(),
  meta: LocalImTopicMetaSchema.nullish(),
  unreadCount: z.number().int().nonnegative(),
  readSeq: z.number().int().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
  lastMessagePreview: z.string().nullish(),
  lastMessageAt: z.string().nullish(),
  draftText: z.string().nullish(),
  draftReplyToId: z.string().nullish(),
  isRunning: z.boolean(),
  hasPendingApproval: z.boolean(),
  pendingApprovalCount: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LocalImTopic = z.infer<typeof LocalImTopicSchema>;

export const LocalImAttachmentSchema = z.object({
  id: z.string().min(1),
  messageId: z.string().nullish(),
  kind: z.enum(['image', 'file', 'audio', 'video']),
  name: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().nullish(),
  width: z.number().int().nonnegative().nullish(),
  height: z.number().int().nonnegative().nullish(),
  url: z.string(),
  thumbUrl: z.string().nullish(),
});
export type LocalImAttachment = z.infer<typeof LocalImAttachmentSchema>;

export const LocalImQuotedMessageSchema = z.object({
  id: z.string().min(1),
  senderRole: z.enum(['user', 'assistant', 'system']),
  senderName: z.string().nullish(),
  preview: z.string(),
});
export type LocalImQuotedMessage = z.infer<typeof LocalImQuotedMessageSchema>;

export const LocalImTraceStepSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['in_progress', 'complete', 'error']),
  durationSeconds: z.number().nonnegative().optional(),
});
export type LocalImTraceStep = z.infer<typeof LocalImTraceStepSchema>;

export const LocalImApprovalCardSchema = z.object({
  sessionKey: z.string(),
  status: z.enum(['pending', 'approved', 'rejected']),
  decidedAt: z.string().nullish(),
  decidedBy: z.string().nullish(),
});
export type LocalImApprovalCard = z.infer<typeof LocalImApprovalCardSchema>;

export const LocalImPickerChoiceSchema = z.object({
  backend: LocalImBackendSchema,
  slug: z.string(),
  label: z.string(),
  active: z.boolean(),
});
export type LocalImPickerChoice = z.infer<typeof LocalImPickerChoiceSchema>;

export const LocalImPickerCardSchema = z.object({
  kind: z.enum(['model', 'effort']),
  sessionKey: z.string(),
  activeBackend: LocalImBackendSchema,
  activeEffort: z.string().nullish(),
  choices: z.array(LocalImPickerChoiceSchema).optional(),
  efforts: z.array(z.string()),
});
export type LocalImPickerCard = z.infer<typeof LocalImPickerCardSchema>;

export const LocalImCardDataSchema = z.object({
  traceSteps: z.array(LocalImTraceStepSchema).optional(),
  footerText: z.string().nullish(),
  retryKey: z.string().nullish(),
  approval: LocalImApprovalCardSchema.nullish(),
  unifiedApproval: LocalImUnifiedApprovalCardSchema.nullish(),
  automationEvent: LocalImAutomationCardSchema.nullish(),
  picker: LocalImPickerCardSchema.nullish(),
  showStopButton: z.boolean().optional(),
});
export type LocalImCardData = z.infer<typeof LocalImCardDataSchema>;

export const LocalImMessageSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  chatId: z.string().min(1),
  topicId: z.string().nullish(),
  clientMsgId: z.string().nullish(),
  senderRole: z.enum(['user', 'assistant', 'system']),
  senderName: z.string().nullish(),
  msgKind: LocalImMessageKindSchema,
  textMd: z.string(),
  card: LocalImCardDataSchema.nullish(),
  replyToId: z.string().nullish(),
  replyTo: LocalImQuotedMessageSchema.nullish(),
  attachments: z.array(LocalImAttachmentSchema).default([]),
  reactionState: LocalImReactionStateSchema,
  status: LocalImMessageStatusSchema,
  createdAt: z.string(),
  editedAt: z.string().nullish(),
});
export type LocalImMessage = z.infer<typeof LocalImMessageSchema>;

export const LocalImModelOptionSchema = z.object({
  slug: z.string(),
  label: z.string(),
  shortLabel: z.string().optional(),
});
export type LocalImModelOption = z.infer<typeof LocalImModelOptionSchema>;

export const LocalImSessionRuntimeSchema = z.object({
  sessionKey: z.string(),
  backend: LocalImBackendSchema,
  model: z.string().nullish(),
  effort: LocalImEffortSchema.nullish(),
  workspacePath: z.string(),
  personaKey: z.string().nullish(),
  status: z.enum(['idle', 'running', 'awaiting_approval', 'completed', 'failed']),
  approvalState: z.enum(['none', 'awaiting_approval', 'approved']),
  availableBackends: z.array(LocalImBackendSchema),
  availableModels: z.record(LocalImBackendSchema, z.array(LocalImModelOptionSchema)),
  availableEfforts: z.record(LocalImBackendSchema, z.array(LocalImEffortSchema)),
  cdAllowedRoots: z.array(z.string()),
});
export type LocalImSessionRuntime = z.infer<typeof LocalImSessionRuntimeSchema>;

export const LocalImReactionEmojiOverrideSchema = z.object({
  emoji: z.string().min(1).max(64),
  imageUrl: z.string().url().optional(),
});
export type LocalImReactionEmojiOverride = z.infer<typeof LocalImReactionEmojiOverrideSchema>;

export const LocalImReactionEmojiMapSchema = z.object({
  queued: LocalImReactionEmojiOverrideSchema.optional(),
  working: LocalImReactionEmojiOverrideSchema.optional(),
  done: LocalImReactionEmojiOverrideSchema.optional(),
  error: LocalImReactionEmojiOverrideSchema.optional(),
});
export type LocalImReactionEmojiMap = z.infer<typeof LocalImReactionEmojiMapSchema>;

export const LocalImStatusSchema = z.object({
  connected: z.boolean(),
  enabled: z.boolean().default(true),
  url: z.string(),
  hasToken: z.boolean(),
  version: z.string().nullish(),
  latestPts: z.number().int().nonnegative(),
  unreadTotal: z.number().int().nonnegative(),
  activeRunsCount: z.number().int().nonnegative(),
  reactionEmojis: LocalImReactionEmojiMapSchema.optional(),
  error: z.string().nullish(),
  errorCode: z.string().nullish(),
  defaultBackend: LocalImBackendSchema.nullish(),
  defaultModel: z.string().nullish(),
  defaultEffort: LocalImEffortSchema.nullish(),
});
export type LocalImStatus = z.infer<typeof LocalImStatusSchema>;

export const LocalImUpstreamStatusSchema = LocalImStatusSchema.pick({
  version: true,
  latestPts: true,
  unreadTotal: true,
  activeRunsCount: true,
  reactionEmojis: true,
  defaultBackend: true,
  defaultModel: true,
  defaultEffort: true,
}).partial();
export type LocalImUpstreamStatus = z.infer<typeof LocalImUpstreamStatusSchema>;

// ---------------------------------------------------------------------------
// SSE, Sync & Search Schemas
// ---------------------------------------------------------------------------

export const LocalImPtsEventTypeSchema = z.enum([
  'chat_upserted',
  'chat_deleted',
  'topic_upserted',
  'message_created',
  'message_updated',
  'message_reaction',
  'read_updated',
  'draft_updated',
]);
export type LocalImPtsEventType = z.infer<typeof LocalImPtsEventTypeSchema>;

export const LocalImPtsEventSchema = z.object({
  pts: z.number().int().nonnegative(),
  eventType: LocalImPtsEventTypeSchema,
  chatId: z.string(),
  topicId: z.string().nullish(),
  payload: z.unknown(),
});
export type LocalImPtsEvent = z.infer<typeof LocalImPtsEventSchema>;

export const LocalImTraceStepOpSchema = z.object({
  op: z.literal('upsert'),
  step: LocalImTraceStepSchema,
});
export type LocalImTraceStepOp = z.infer<typeof LocalImTraceStepOpSchema>;

export const LocalImStreamFrameSchema = z.object({
  chatId: z.string().min(1),
  topicId: z.string().nullish(),
  messageId: z.string().min(1),
  seq: z.number().int().nonnegative().optional(),
  mode: z.enum(['snapshot', 'delta']).optional(),
  textMd: z.string().optional(),
  textDelta: z.string().optional(),
  traceSteps: z.array(LocalImTraceStepSchema).optional(),
  traceStepOp: LocalImTraceStepOpSchema.optional(),
  status: z.string(),
  activeTool: z.string().nullish(),
});
export type LocalImStreamFrame = z.infer<typeof LocalImStreamFrameSchema>;

export const LocalImSyncResponseSchema = z.object({
  latestPts: z.number().int().nonnegative(),
  fullResyncRequired: z.boolean(),
  events: z.array(LocalImPtsEventSchema),
  snapshot: z
    .object({
      chats: z.array(LocalImChatSchema),
      topics: z.array(LocalImTopicSchema),
    })
    .optional(),
});
export type LocalImSyncResponse = z.infer<typeof LocalImSyncResponseSchema>;

export const LocalImSearchResultItemSchema = z.object({
  message: LocalImMessageSchema,
  chatId: z.string(),
  chatTitle: z.string(),
  topicId: z.string().nullish(),
  topicTitle: z.string().nullish(),
  snippet: z.string(),
});
export type LocalImSearchResultItem = z.infer<typeof LocalImSearchResultItemSchema>;

// ---------------------------------------------------------------------------
// Unified Slack <-> Agent IM Bridge Schemas (/api/im/v1/slack/*)
// ---------------------------------------------------------------------------

export const LocalImSlackAssistActionSchema = z.enum([
  'draft',
  'translate_en',
  'translate_zh',
  'polish',
  'summarize',
]);
export type LocalImSlackAssistAction = z.infer<typeof LocalImSlackAssistActionSchema>;

export const LocalImSlackAssistToneSchema = z.enum([
  'default',
  'concise',
  'polite_decline',
  'ask_details',
  'pro_en',
]);
export type LocalImSlackAssistTone = z.infer<typeof LocalImSlackAssistToneSchema>;

export const LocalImSlackAssistContextItemSchema = z
  .object({
    senderName: z.string().max(SLACK_ASSIST_CONTEXT_MAX_INPUT_SENDER_CHARS),
    text: z.string().max(SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS),
    isTarget: z.boolean().default(false),
  })
  .transform((item) => normalizeSlackAssistContextItem(item));

export const LocalImSlackAssistInputSchema = z.object({
  action: LocalImSlackAssistActionSchema,
  todo: z.object({
    channelId: z.string().max(128).optional(),
    channelName: z.string().max(256),
    channelType: z.string().max(32),
    source: z.string().max(32),
    senderName: z.string().max(SLACK_ASSIST_CONTEXT_MAX_INPUT_SENDER_CHARS),
    displayText: z
      .string()
      .max(SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS)
      .transform((value) => sliceSafeUtf16(value, 8000)),
    messageTs: z.string().max(64).optional(),
    threadTs: z.string().max(64).nullish(),
    permalink: z.string().max(2048).nullish(),
  }),
  draftText: z
    .string()
    .max(SLACK_ASSIST_DRAFT_MAX_INPUT_CHARS)
    .default('')
    .transform((value) => normalizeSlackAssistDraftText(value)),
  contextMessages: z
    .array(LocalImSlackAssistContextItemSchema)
    .max(SLACK_ASSIST_CONTEXT_MAX_INPUT_ITEMS)
    .default([])
    .transform((items) => normalizeSlackAssistContextMessages(items)),
  model: z.string().trim().min(1).max(96).optional(),
  effort: LocalImEffortSchema.optional(),
  tone: LocalImSlackAssistToneSchema.optional(),
  stylePrompt: z.string().max(2000).optional(),
  stream: z.boolean().optional(),
});
export type LocalImSlackAssistInput = z.input<typeof LocalImSlackAssistInputSchema>;
export type NormalizedLocalImSlackAssistInput = z.infer<typeof LocalImSlackAssistInputSchema>;

export const LocalImSlackAssistResultSchema = z.discriminatedUnion('ok', [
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
export type LocalImSlackAssistResult = z.infer<typeof LocalImSlackAssistResultSchema>;

export const LocalImSlackHandoffTargetSchema = z.enum(['assistant', 'engineering', 'automation']);
export type LocalImSlackHandoffTarget = z.infer<typeof LocalImSlackHandoffTargetSchema>;

export const LocalImSlackHandoffInputSchema = z.object({
  target: LocalImSlackHandoffTargetSchema,
  channelId: z.string().trim().min(1, 'Slack 频道 ID 不能为空').max(128),
  channelName: z.string().trim().min(1, 'Slack 频道名称不能为空').max(256),
  channelType: z.string().trim().max(32).optional(),
  threadTs: z.string().trim().max(64).nullish(),
  messageTs: z.string().trim().min(1, 'Slack 消息时间戳不能为空').max(64),
  permalink: z.string().trim().max(2048).nullish(),
  senderName: z.string().trim().min(1, '发送人名称不能为空').max(256),
  text: z
    .string()
    .max(SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS)
    .transform((value) => sliceSafeUtf16(value, 8000)),
  contextMessages: z
    .array(LocalImSlackAssistContextItemSchema)
    .max(SLACK_ASSIST_CONTEXT_MAX_INPUT_ITEMS)
    .optional()
    .transform((items) => (items ? normalizeSlackAssistContextMessages(items) : undefined)),
  note: z.string().max(4000).optional(),
  autoRun: z.boolean().optional(),
  clientMsgId: z.string().trim().min(1).max(128).optional(),
});
export type LocalImSlackHandoffInput = z.input<typeof LocalImSlackHandoffInputSchema>;
export type NormalizedLocalImSlackHandoffInput = z.infer<typeof LocalImSlackHandoffInputSchema>;

export const LocalImSlackHandoffDataSchema = z.object({
  ok: z.literal(true).default(true),
  chatId: z.string().min(1),
  topicId: z
    .string()
    .nullish()
    .transform((value) => value ?? null),
  messageId: z.string().min(1),
  createdTopic: z.boolean().default(false),
});
export type LocalImSlackHandoffData = z.infer<typeof LocalImSlackHandoffDataSchema>;

export const LocalImManagedSlackChannelSchema = z
  .object({
    channelId: z.string().min(1),
    reason: z.string().min(1),
    sourceId: z.string().default(''),
    sourceName: z.string().optional(),
    label: z.string().optional(),
    suppressInboxNotifications: z.boolean().default(false),
  })
  .transform((entry) => ({
    channelId: entry.channelId,
    reason: entry.reason,
    sourceId: entry.sourceId,
    sourceName: (entry.sourceName ?? entry.label ?? '').trim(),
    suppressInboxNotifications: entry.suppressInboxNotifications,
  }));
export type LocalImManagedSlackChannel = z.infer<typeof LocalImManagedSlackChannelSchema>;

export const LocalImManagedSlackChannelsDataSchema = z.object({
  channels: z.array(LocalImManagedSlackChannelSchema).default([]),
  updatedAt: z.string().nullish(),
});
export type LocalImManagedSlackChannelsData = z.infer<typeof LocalImManagedSlackChannelsDataSchema>;

export const LocalImSlackBridgeEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('slack_reply_executed'),
    approvalId: z.string().min(1),
    source: z.string().min(1),
    channelId: z.string().min(1),
    threadTs: z.string().nullish(),
    messageTs: z.string().nullish(),
    sentLink: z.string().nullish(),
    summary: z.string().nullish(),
    executedAt: z.string().min(1),
  }),
  z.object({
    type: z.literal('managed_channels_changed'),
    updatedAt: z.string().min(1),
  }),
]);
export type LocalImSlackBridgeEvent = z.infer<typeof LocalImSlackBridgeEventSchema>;
