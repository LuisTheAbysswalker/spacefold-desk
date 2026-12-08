import { z } from 'zod';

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
  unreadCount: z.number().int().nonnegative(),
  readSeq: z.number().int().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
  lastMessagePreview: z.string().nullish(),
  lastMessageAt: z.string().nullish(),
  draftText: z.string().nullish(),
  draftReplyToId: z.string().nullish(),
  isRunning: z.boolean(),
  hasPendingApproval: z.boolean(),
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

export const LocalImStatusSchema = z.object({
  connected: z.boolean(),
  enabled: z.boolean().default(true),
  url: z.string(),
  hasToken: z.boolean(),
  version: z.string().nullish(),
  latestPts: z.number().int().nonnegative(),
  unreadTotal: z.number().int().nonnegative(),
  activeRunsCount: z.number().int().nonnegative(),
  error: z.string().nullish(),
  errorCode: z.string().nullish(),
  defaultBackend: LocalImBackendSchema.nullish(),
  defaultModel: z.string().nullish(),
  defaultEffort: LocalImEffortSchema.nullish(),
});
export type LocalImStatus = z.infer<typeof LocalImStatusSchema>;

// ---------------------------------------------------------------------------
// SSE, Sync & Push Event Schemas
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

export const LocalImProjectPathSchema = z
  .string()
  .max(1024, '项目路径过长')
  .refine((v) => !/[\0\r\n]/.test(v), '项目路径包含非法控制字符');

export const LocalImServiceStateSchema = z.enum([
  'idle',
  'starting',
  'running',
  'stopping',
  'error',
]);
export type LocalImServiceState = z.infer<typeof LocalImServiceStateSchema>;

export const LocalImServiceStatusSchema = z.object({
  projectPath: z.string(),
  projectValid: z.boolean(),
  projectError: z.string().nullish(),
  state: LocalImServiceStateSchema,
  managedByDesk: z.boolean(),
  externalRunning: z.boolean(),
  pid: z.number().int().positive().nullable(),
  startedAt: z.number().int().nonnegative().nullable(),
  nodePath: z.string().nullish(),
  hasDistBuild: z.boolean(),
  logPath: z.string().nullish(),
  lastError: z.string().nullish(),
});
export type LocalImServiceStatus = z.infer<typeof LocalImServiceStatusSchema>;

export const LocalImPushEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('im_status'),
    status: LocalImStatusSchema,
  }),
  z.object({
    type: z.literal('im_service'),
    service: LocalImServiceStatusSchema,
  }),
  z.object({
    type: z.literal('im_ready'),
    latestPts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('im_pts'),
    event: LocalImPtsEventSchema,
  }),
  z.object({
    type: z.literal('im_stream'),
    frame: LocalImStreamFrameSchema,
  }),
  z.object({
    type: z.literal('im_navigate'),
    chatId: z.string().min(1),
    topicId: z.string().nullish(),
    messageId: z.string().nullish(),
  }),
]);
export type LocalImPushEvent = z.infer<typeof LocalImPushEventSchema>;

// ---------------------------------------------------------------------------
// Request & Response Schemas (IPC & MobileCompanion Proxy Validation)
// ---------------------------------------------------------------------------

export const LocalImIdSchema = z
  .string()
  .trim()
  .min(1, 'ID 不能为空')
  .max(128, 'ID 过长')
  .refine((v) => !/[\0\r\n/\\]/.test(v) && v !== '.' && v !== '..', 'ID 包含非法字符');

export const LocalImConfigUpdateInputSchema = z.object({
  enabled: z.boolean().optional(),
  url: LocalImUrlSchema.optional(),
  token: z
    .string()
    .max(512, 'Token 过长')
    .refine((v) => !/[\0\r\n]/.test(v), 'Token 包含非法控制字符')
    .nullable()
    .optional(),
});
export type LocalImConfigUpdateInput = z.infer<typeof LocalImConfigUpdateInputSchema>;

export const LocalImCreateChatInputSchema = z.object({
  kind: z.enum(['dm', 'forum']),
  title: z.string().trim().min(1, '标题不能为空').max(120, '标题过长'),
  subtitle: z.string().max(240).optional(),
  avatarGlyph: z.string().max(32).optional(),
  defaultBackend: LocalImBackendSchema.optional(),
  defaultModel: z.string().trim().min(1).max(128).optional(),
  defaultEffort: LocalImEffortSchema.optional(),
  workspacePath: z.string().max(1024).optional(),
  personaKey: z.string().max(128).optional(),
});
export type LocalImCreateChatInput = z.infer<typeof LocalImCreateChatInputSchema>;

export const LocalImPatchChatBodySchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  subtitle: z.string().max(240).nullable().optional(),
  pinnedRank: z.number().int().min(0).max(10000).optional(),
  mutedUntil: z.number().int().nonnegative().nullable().optional(),
  defaultBackend: LocalImBackendSchema.nullable().optional(),
  defaultModel: z.string().trim().min(1).max(128).nullable().optional(),
  defaultEffort: LocalImEffortSchema.nullable().optional(),
  workspacePath: z.string().max(1024).nullable().optional(),
  personaKey: z.string().max(128).nullable().optional(),
});
export type LocalImPatchChatBody = z.infer<typeof LocalImPatchChatBodySchema>;

export const LocalImPatchChatInputSchema = LocalImPatchChatBodySchema.extend({
  chatId: LocalImIdSchema,
});
export type LocalImPatchChatInput = z.infer<typeof LocalImPatchChatInputSchema>;

export const LocalImCreateTopicBodySchema = z.object({
  title: z.string().trim().min(1, '专题名称不能为空').max(120, '专题名称过长'),
  iconGlyph: z.string().max(32).optional(),
});
export type LocalImCreateTopicBody = z.infer<typeof LocalImCreateTopicBodySchema>;

export const LocalImCreateTopicInputSchema = LocalImCreateTopicBodySchema.extend({
  chatId: LocalImIdSchema,
});
export type LocalImCreateTopicInput = z.infer<typeof LocalImCreateTopicInputSchema>;

export const LocalImPatchTopicBodySchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  status: z.enum(['open', 'closed']).optional(),
  pinnedRank: z.number().int().min(0).max(10000).optional(),
});
export type LocalImPatchTopicBody = z.infer<typeof LocalImPatchTopicBodySchema>;

export const LocalImPatchTopicInputSchema = LocalImPatchTopicBodySchema.extend({
  chatId: LocalImIdSchema,
  topicId: LocalImIdSchema,
});
export type LocalImPatchTopicInput = z.infer<typeof LocalImPatchTopicInputSchema>;

export const LocalImGetSessionInputSchema = z.object({
  chatId: LocalImIdSchema,
  topicId: LocalImIdSchema.optional(),
});
export type LocalImGetSessionInput = z.infer<typeof LocalImGetSessionInputSchema>;

export const LocalImGetMessagesInputSchema = z.object({
  chatId: LocalImIdSchema,
  topicId: LocalImIdSchema.optional(),
  beforeSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type LocalImGetMessagesInput = z.infer<typeof LocalImGetMessagesInputSchema>;

export const LocalImSendMessageBodySchema = z.object({
  text: z.string().max(64 * 1024),
  topicId: LocalImIdSchema.optional(),
  clientMsgId: z.string().trim().min(1).max(128),
  replyToId: LocalImIdSchema.optional(),
  attachmentIds: z.array(LocalImIdSchema).max(20).optional(),
});
export type LocalImSendMessageBody = z.infer<typeof LocalImSendMessageBodySchema>;

export const LocalImSendMessageInputSchema = LocalImSendMessageBodySchema.extend({
  chatId: LocalImIdSchema,
});
export type LocalImSendMessageInput = z.infer<typeof LocalImSendMessageInputSchema>;

export const LocalImActionPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('approval'),
    approved: z.boolean(),
    messageId: LocalImIdSchema.optional(),
    topicId: LocalImIdSchema.optional(),
  }),
  z.object({
    type: z.literal('model_select'),
    backend: LocalImBackendSchema,
    model: z.string().trim().min(1).max(128).optional(),
    switchBackend: z.boolean().optional(),
    messageId: LocalImIdSchema.optional(),
    topicId: LocalImIdSchema.optional(),
  }),
  z.object({
    type: z.literal('effort_select'),
    backend: LocalImBackendSchema,
    effort: LocalImEffortSchema.optional(),
    messageId: LocalImIdSchema.optional(),
    fromModelPanel: z.boolean().optional(),
    topicId: LocalImIdSchema.optional(),
  }),
  z.object({
    type: z.literal('stop'),
    topicId: LocalImIdSchema.optional(),
  }),
  z.object({
    type: z.literal('retry'),
    retryKey: z.string().trim().min(1).max(128),
    topicId: LocalImIdSchema.optional(),
  }),
  z.object({
    type: z.literal('workspace_set'),
    workspacePath: z.string().trim().min(1).max(1024),
    topicId: LocalImIdSchema.optional(),
  }),
]);
export type LocalImActionPayload = z.infer<typeof LocalImActionPayloadSchema>;

export const LocalImActionInputSchema = z.object({
  chatId: LocalImIdSchema,
  action: LocalImActionPayloadSchema,
});
export type LocalImActionInput = z.infer<typeof LocalImActionInputSchema>;

export const LocalImMarkReadBodySchema = z.object({
  topicId: LocalImIdSchema.optional(),
  readSeq: z.number().int().nonnegative(),
});
export type LocalImMarkReadBody = z.infer<typeof LocalImMarkReadBodySchema>;

export const LocalImMarkReadInputSchema = LocalImMarkReadBodySchema.extend({
  chatId: LocalImIdSchema,
});
export type LocalImMarkReadInput = z.infer<typeof LocalImMarkReadInputSchema>;

export const LocalImSaveDraftBodySchema = z.object({
  topicId: LocalImIdSchema.optional(),
  text: z.string().max(16 * 1024),
  replyToId: LocalImIdSchema.nullable().optional(),
});
export type LocalImSaveDraftBody = z.infer<typeof LocalImSaveDraftBodySchema>;

export const LocalImSaveDraftInputSchema = LocalImSaveDraftBodySchema.extend({
  chatId: LocalImIdSchema,
});
export type LocalImSaveDraftInput = z.infer<typeof LocalImSaveDraftInputSchema>;

export const LocalImUploadAttachmentInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '文件名不能为空')
    .max(256, '文件名过长')
    .refine((v) => !/[\0\r\n/\\]/.test(v), '文件名包含非法字符'),
  mimeType: z.string().trim().min(1).max(128),
  dataBase64: z.string().min(1),
});
export type LocalImUploadAttachmentInput = z.infer<typeof LocalImUploadAttachmentInputSchema>;

export const LocalImSearchInputSchema = z.object({
  q: z.string().trim().min(1, '搜索关键词不能为空').max(256),
  chatId: LocalImIdSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type LocalImSearchInput = z.infer<typeof LocalImSearchInputSchema>;

// ---------------------------------------------------------------------------
// IPC Result Envelopes & Preload Namespace Interface
// ---------------------------------------------------------------------------

export type LocalImResult<T> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false;
      readonly message: string;
      readonly statusCode?: number;
      readonly errorCode?: string;
    };

export const LocalImListChatsDataSchema = z.object({
  latestPts: z.number().int().nonnegative(),
  chats: z.array(LocalImChatSchema),
});
export type LocalImListChatsData = z.infer<typeof LocalImListChatsDataSchema>;

export const LocalImCreateChatDataSchema = z.object({
  chat: LocalImChatSchema,
  pts: z.number().int().nonnegative(),
});
export type LocalImCreateChatData = z.infer<typeof LocalImCreateChatDataSchema>;

export const LocalImPatchChatDataSchema = z.object({
  chat: LocalImChatSchema,
  pts: z.number().int().nonnegative(),
});
export type LocalImPatchChatData = z.infer<typeof LocalImPatchChatDataSchema>;

export const LocalImDeleteChatDataSchema = z.object({
  pts: z.number().int().nonnegative(),
});
export type LocalImDeleteChatData = z.infer<typeof LocalImDeleteChatDataSchema>;

export const LocalImListTopicsDataSchema = z.object({
  topics: z.array(LocalImTopicSchema),
});
export type LocalImListTopicsData = z.infer<typeof LocalImListTopicsDataSchema>;

export const LocalImCreateTopicDataSchema = z.object({
  topic: LocalImTopicSchema,
  pts: z.number().int().nonnegative(),
});
export type LocalImCreateTopicData = z.infer<typeof LocalImCreateTopicDataSchema>;

export const LocalImPatchTopicDataSchema = z.object({
  topic: LocalImTopicSchema,
  pts: z.number().int().nonnegative(),
});
export type LocalImPatchTopicData = z.infer<typeof LocalImPatchTopicDataSchema>;

export const LocalImGetSessionDataSchema = z.object({
  session: LocalImSessionRuntimeSchema,
});
export type LocalImGetSessionData = z.infer<typeof LocalImGetSessionDataSchema>;

export const LocalImGetMessagesDataSchema = z.object({
  messages: z.array(LocalImMessageSchema),
  hasMore: z.boolean(),
  latestPts: z.number().int().nonnegative(),
  session: LocalImSessionRuntimeSchema,
});
export type LocalImGetMessagesData = z.infer<typeof LocalImGetMessagesDataSchema>;

export const LocalImSendMessageDataSchema = z.object({
  message: LocalImMessageSchema,
  deduplicated: z.boolean(),
  pts: z.number().int().nonnegative(),
});
export type LocalImSendMessageData = z.infer<typeof LocalImSendMessageDataSchema>;

export const LocalImActionResponseDataSchema = z.object({
  message: z.string().optional(),
  pts: z.number().int().nonnegative().optional(),
  session: LocalImSessionRuntimeSchema.optional(),
  updatedMessage: LocalImMessageSchema.optional(),
});
export type LocalImActionResponseData = z.infer<typeof LocalImActionResponseDataSchema>;

export const LocalImMarkReadDataSchema = z.object({
  unreadCount: z.number().int().nonnegative(),
  pts: z.number().int().nonnegative(),
});
export type LocalImMarkReadData = z.infer<typeof LocalImMarkReadDataSchema>;

export const LocalImSaveDraftDataSchema = z.object({
  pts: z.number().int().nonnegative(),
});
export type LocalImSaveDraftData = z.infer<typeof LocalImSaveDraftDataSchema>;

export const LocalImUploadAttachmentDataSchema = z.object({
  attachment: LocalImAttachmentSchema,
});
export type LocalImUploadAttachmentData = z.infer<typeof LocalImUploadAttachmentDataSchema>;

export const LocalImSearchDataSchema = z.object({
  results: z.array(LocalImSearchResultItemSchema),
});
export type LocalImSearchData = z.infer<typeof LocalImSearchDataSchema>;

// ---------------------------------------------------------------------------
// Managed Push Channel Feed & Control Schemas
// ---------------------------------------------------------------------------

export const LocalImManagedChannelIdSchema = z.enum([
  'channel:alerts',
  'channel:briefing',
  'channel:cron',
  'channel:intel',
]);
export type LocalImManagedChannelId = z.infer<typeof LocalImManagedChannelIdSchema>;

export const LocalImAlertRuleSchema = z.object({
  ruleKey: z.string(),
  title: z.string(),
  description: z.string(),
  severity: z.enum(['info', 'warn', 'error']),
  enabled: z.boolean(),
  threshold: z.number().nullable(),
  thresholdUnit: z.string().nullish(),
  cooldownSec: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type LocalImAlertRule = z.infer<typeof LocalImAlertRuleSchema>;

export const LocalImAlertEventSchema = z.object({
  id: z.number().int().positive(),
  ruleKey: z.string(),
  scopeKey: z.string(),
  severity: z.enum(['info', 'warn', 'error']),
  title: z.string(),
  message: z.string(),
  metricValue: z.number().nullish(),
  threshold: z.number().nullish(),
  delivered: z.boolean(),
  deliveryTarget: z.string().nullish(),
  deliveryError: z.string().nullish(),
  acknowledgedAt: z.string().nullish(),
  createdAt: z.string(),
  createdAtMs: z.number(),
});
export type LocalImAlertEvent = z.infer<typeof LocalImAlertEventSchema>;

export const LocalImBriefingProfileSchema = z.object({
  id: z.string(),
  ownerKey: z.string(),
  label: z.string().optional().default(''),
  enabled: z.boolean(),
  cronExpr: z.string(),
  cronDescription: z.string().optional(),
  weatherCities: z.array(z.string()).optional().default([]),
  intelTopicIds: z.array(z.string()).optional().default([]),
  nextRunAt: z.string().nullish(),
  lastSentAt: z.string().nullish(),
  lastError: z.string().nullish(),
});
export type LocalImBriefingProfile = z.infer<typeof LocalImBriefingProfileSchema>;

export const LocalImTodoItemSchema = z.object({
  id: z.string(),
  ownerKey: z.string(),
  title: z.string(),
  status: z.enum(['open', 'done']),
  priority: z.enum(['low', 'normal', 'high']),
  dueAt: z.string().nullish(),
  tags: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullish(),
});
export type LocalImTodoItem = z.infer<typeof LocalImTodoItemSchema>;

export const LocalImCalendarEventSchema = z.object({
  uid: z.string(),
  feedId: z.string(),
  feedName: z.string(),
  ownerKey: z.string(),
  title: z.string(),
  startAt: z.string(),
  endAt: z.string().nullish(),
  allDay: z.boolean(),
  location: z.string().nullish(),
  description: z.string().nullish(),
});
export type LocalImCalendarEvent = z.infer<typeof LocalImCalendarEventSchema>;

export const LocalImCronJobSchema = z.object({
  id: z.string(),
  name: z.string(),
  cronExpr: z.string(),
  cronDescription: z.string(),
  enabled: z.boolean(),
  oneShot: z.boolean(),
  targetPlatform: z.string(),
  targetChatId: z.string(),
  targetSessionKey: z.string(),
  prompt: z.string(),
  lastRunAt: z.string().nullish(),
  nextRunAt: z.string().nullish(),
  lastStatus: z.enum(['ok', 'failed', 'running']).nullish(),
  lastError: z.string().nullish(),
  runCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LocalImCronJob = z.infer<typeof LocalImCronJobSchema>;

export const LocalImCronRunSchema = z.object({
  id: z.number().int().positive(),
  jobId: z.string(),
  jobName: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().nonnegative(),
  status: z.enum(['ok', 'failed']),
  summary: z.string(),
  error: z.string().nullish(),
});
export type LocalImCronRun = z.infer<typeof LocalImCronRunSchema>;

export const LocalImIntelDigestSchema = z.object({
  id: z.number().int().nonnegative(),
  topicId: z.string(),
  bucketKey: z.string(),
  summaryMode: z.enum(['template', 'llm']),
  title: z.string(),
  content: z.string(),
  itemCount: z.number().int().nonnegative(),
  modelUsed: z.string().nullish(),
  durationMs: z.number().nonnegative(),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type LocalImIntelDigest = z.infer<typeof LocalImIntelDigestSchema>;

export const LocalImIntelTopicSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  refreshCron: z.string(),
  refreshCronDescription: z.string(),
  summaryMode: z.enum(['template', 'llm']),
  lastFetchedAt: z.string().nullish(),
  lastDigestAt: z.string().nullish(),
  lastStatus: z.enum(['ok', 'failed', 'running']).nullish(),
  lastError: z.string().nullish(),
  nextRunAt: z.string().nullish(),
  fetchCount: z.number().int().nonnegative(),
  cacheHits: z.number().int().nonnegative(),
  latestDigest: LocalImIntelDigestSchema.nullish(),
});
export type LocalImIntelTopic = z.infer<typeof LocalImIntelTopicSchema>;

export const LocalImIntelRawItemSchema = z.object({
  itemHash: z.string(),
  topicId: z.string(),
  sourceId: z.string(),
  sourceLabel: z.string(),
  sourceType: z.string(),
  title: z.string(),
  url: z.string(),
  summary: z.string(),
  author: z.string().nullish(),
  category: z.string().nullish(),
  publishedAt: z.string().nullish(),
  fetchedAt: z.string(),
});
export type LocalImIntelRawItem = z.infer<typeof LocalImIntelRawItemSchema>;

export const LocalImIntelFeedStatsSchema = z.object({
  topicCount: z.number().int().nonnegative(),
  enabledTopicCount: z.number().int().nonnegative(),
  subscriptionCount: z.number().int().nonnegative(),
  enabledSubscriptionCount: z.number().int().nonnegative(),
  totalRawItems: z.number().int().nonnegative(),
  totalDigests: z.number().int().nonnegative(),
  totalFetches: z.number().int().nonnegative(),
  totalCacheHits: z.number().int().nonnegative(),
  estimatedTokensSaved: z.number().int().nonnegative(),
});
export type LocalImIntelFeedStats = z.infer<typeof LocalImIntelFeedStatsSchema>;

export const LocalImChannelFeedSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('alerts'),
    channelId: z.literal('channel:alerts'),
    available: z.boolean(),
    unackedCount: z.number().int().nonnegative(),
    alerts: z.array(LocalImAlertEventSchema),
    rules: z.array(LocalImAlertRuleSchema),
  }),
  z.object({
    kind: z.literal('briefing'),
    channelId: z.literal('channel:briefing'),
    available: z.boolean(),
    profiles: z.array(LocalImBriefingProfileSchema),
    briefings: z.array(LocalImMessageSchema),
    todayTodos: z.array(LocalImTodoItemSchema),
    todayEvents: z.array(LocalImCalendarEventSchema),
  }),
  z.object({
    kind: z.literal('cron'),
    channelId: z.literal('channel:cron'),
    available: z.boolean(),
    jobs: z.array(LocalImCronJobSchema),
    runs: z.array(LocalImCronRunSchema),
  }),
  z.object({
    kind: z.literal('intel'),
    channelId: z.literal('channel:intel'),
    available: z.boolean(),
    topics: z.array(LocalImIntelTopicSchema),
    items: z.array(LocalImIntelRawItemSchema),
    stats: LocalImIntelFeedStatsSchema.nullable(),
  }),
]);
export type LocalImChannelFeed = z.infer<typeof LocalImChannelFeedSchema>;

export const LocalImGetChannelFeedInputSchema = z.object({
  channelId: LocalImManagedChannelIdSchema,
  topicId: LocalImIdSchema.optional(),
});
export type LocalImGetChannelFeedInput = z.infer<typeof LocalImGetChannelFeedInputSchema>;

export const LocalImChannelActionPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ack_alert'),
    alertId: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('ack_all_alerts'),
  }),
  z.object({
    type: z.literal('toggle_alert_rule'),
    ruleKey: z.string().trim().min(1).max(120),
    enabled: z.boolean(),
  }),
  z.object({
    type: z.literal('test_alert'),
    message: z.string().trim().max(500).optional(),
  }),
  z.object({
    type: z.literal('generate_briefing'),
    ownerKey: z.string().trim().max(200).optional(),
  }),
  z.object({
    type: z.literal('generate_weekly'),
    ownerKey: z.string().trim().max(200).optional(),
  }),
  z.object({
    type: z.literal('complete_todo'),
    todoId: z.string().trim().min(1).max(120),
  }),
  z.object({
    type: z.literal('add_todo'),
    title: z.string().trim().min(1).max(300),
    priority: z.enum(['low', 'normal', 'high']).optional(),
    dueAt: z.string().trim().max(64).optional(),
  }),
  z.object({
    type: z.literal('run_cron'),
    jobId: z.string().trim().min(1).max(120),
  }),
  z.object({
    type: z.literal('toggle_cron'),
    jobId: z.string().trim().min(1).max(120),
    enabled: z.boolean(),
  }),
  z.object({
    type: z.literal('create_cron'),
    name: z.string().trim().min(1).max(120),
    cronExpr: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(4000),
    oneShot: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('delete_cron'),
    jobId: z.string().trim().min(1).max(120),
  }),
  z.object({
    type: z.literal('refresh_intel'),
    topicId: z.string().trim().min(1).max(120),
    filterTopicId: z.string().trim().max(120).optional(),
  }),
  z.object({
    type: z.literal('refresh_all_intel'),
  }),
  z.object({
    type: z.literal('toggle_intel_topic'),
    topicId: z.string().trim().min(1).max(120),
    enabled: z.boolean(),
    filterTopicId: z.string().trim().max(120).optional(),
  }),
]);
export type LocalImChannelActionPayload = z.infer<typeof LocalImChannelActionPayloadSchema>;

export const LocalImRunChannelActionInputSchema = z.object({
  channelId: LocalImManagedChannelIdSchema,
  action: LocalImChannelActionPayloadSchema,
});
export type LocalImRunChannelActionInput = z.infer<typeof LocalImRunChannelActionInputSchema>;

export const LocalImChannelActionResponseDataSchema = z.object({
  message: z.string(),
  feed: LocalImChannelFeedSchema,
});
export type LocalImChannelActionResponseData = z.infer<
  typeof LocalImChannelActionResponseDataSchema
>;

export type LocalImAttachmentDataResult =
  | {
      readonly ok: true;
      readonly dataUrl: string;
      readonly mimeType: string;
      readonly name: string;
      readonly sizeBytes: number;
    }
  | { readonly ok: false; readonly message: string; readonly statusCode?: number };

export type LocalImPickAttachmentsResult =
  | { readonly canceled: true }
  | {
      readonly canceled: false;
      readonly attachments: LocalImAttachment[];
      readonly errors?: string[];
    };

export type LocalImFilePreviewResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly name: string;
      readonly language: string;
      readonly content: string;
      readonly truncated: boolean;
      readonly sizeBytes: number;
    }
  | { readonly ok: false; readonly message: string };

export type LocalImPickProjectDirResult =
  | { readonly canceled: true }
  | {
      readonly canceled: false;
      readonly service: LocalImServiceStatus;
    };

export type LocalImServiceActionResult =
  | {
      readonly ok: true;
      readonly service: LocalImServiceStatus;
      readonly status?: LocalImStatus;
      readonly message?: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly service?: LocalImServiceStatus;
    };

export type LocalImServiceLogsResult =
  | {
      readonly ok: true;
      readonly logPath: string | null;
      readonly lines: string[];
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export interface SpacefoldDeskImApi {
  getStatus: () => Promise<LocalImStatus>;
  reconnect: () => Promise<LocalImStatus>;
  updateConfig: (
    input: LocalImConfigUpdateInput,
  ) => Promise<LocalImResult<{ readonly status: LocalImStatus }>>;
  getServiceStatus: () => Promise<LocalImServiceStatus>;
  pickProjectDir: () => Promise<LocalImPickProjectDirResult>;
  setProjectDir: (projectPath: string) => Promise<LocalImServiceActionResult>;
  startService: () => Promise<LocalImServiceActionResult>;
  stopService: () => Promise<LocalImServiceActionResult>;
  restartService: () => Promise<LocalImServiceActionResult>;
  getServiceLogs: (maxLines?: number) => Promise<LocalImServiceLogsResult>;
  sync: (sincePts: number) => Promise<LocalImResult<LocalImSyncResponse>>;
  listChats: (folder?: LocalImFolder) => Promise<LocalImResult<LocalImListChatsData>>;
  createChat: (input: LocalImCreateChatInput) => Promise<LocalImResult<LocalImCreateChatData>>;
  patchChat: (input: LocalImPatchChatInput) => Promise<LocalImResult<LocalImPatchChatData>>;
  deleteChat: (chatId: string) => Promise<LocalImResult<LocalImDeleteChatData>>;
  listTopics: (chatId: string) => Promise<LocalImResult<LocalImListTopicsData>>;
  createTopic: (input: LocalImCreateTopicInput) => Promise<LocalImResult<LocalImCreateTopicData>>;
  patchTopic: (input: LocalImPatchTopicInput) => Promise<LocalImResult<LocalImPatchTopicData>>;
  getSession: (input: LocalImGetSessionInput) => Promise<LocalImResult<LocalImGetSessionData>>;
  getMessages: (input: LocalImGetMessagesInput) => Promise<LocalImResult<LocalImGetMessagesData>>;
  sendMessage: (input: LocalImSendMessageInput) => Promise<LocalImResult<LocalImSendMessageData>>;
  sendAction: (input: LocalImActionInput) => Promise<LocalImResult<LocalImActionResponseData>>;
  markRead: (input: LocalImMarkReadInput) => Promise<LocalImResult<LocalImMarkReadData>>;
  saveDraft: (input: LocalImSaveDraftInput) => Promise<LocalImResult<LocalImSaveDraftData>>;
  uploadAttachment: (
    input: LocalImUploadAttachmentInput,
  ) => Promise<LocalImResult<LocalImUploadAttachmentData>>;
  pickAndUploadAttachments: () => Promise<LocalImPickAttachmentsResult>;
  getAttachmentData: (attachmentId: string) => Promise<LocalImAttachmentDataResult>;
  search: (input: LocalImSearchInput) => Promise<LocalImResult<LocalImSearchData>>;
  getChannelFeed: (
    input: LocalImGetChannelFeedInput,
  ) => Promise<LocalImResult<{ readonly feed: LocalImChannelFeed }>>;
  runChannelAction: (
    input: LocalImRunChannelActionInput,
  ) => Promise<LocalImResult<LocalImChannelActionResponseData>>;
  readLocalFilePreview: (filePath: string) => Promise<LocalImFilePreviewResult>;
  revealLocalFile: (filePath: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  onEvent: (listener: (event: LocalImPushEvent) => void) => () => void;
}
