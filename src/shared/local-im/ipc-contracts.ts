import { z } from 'zod';
import {
  type LocalImChannelActionResponseData,
  type LocalImChannelFeed,
  type LocalImGetChannelFeedInput,
  type LocalImRunChannelActionInput,
} from './channel-feeds';
import {
  LocalImAttachmentSchema,
  LocalImBackendSchema,
  LocalImChatSchema,
  LocalImEffortSchema,
  LocalImFolderSchema,
  LocalImIdSchema,
  LocalImMessageSchema,
  LocalImPtsEventSchema,
  LocalImSearchResultItemSchema,
  LocalImSessionRuntimeSchema,
  LocalImSlackBridgeEventSchema,
  LocalImStatusSchema,
  LocalImStreamFrameSchema,
  LocalImTopicBadgeStateSchema,
  LocalImTopicSchema,
  LocalImUrlSchema,
  type LocalImAttachment,
  type LocalImFolder,
  type LocalImManagedSlackChannelsData,
  type LocalImSlackHandoffData,
  type LocalImSlackHandoffInput,
  type LocalImStatus,
  type LocalImSyncResponse,
} from './protocol-core';

// ---------------------------------------------------------------------------
// Launcher & Push Event Schemas
// ---------------------------------------------------------------------------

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
  z.object({
    type: z.literal('im_slack_bridge'),
    event: LocalImSlackBridgeEventSchema,
  }),
]);
export type LocalImPushEvent = z.infer<typeof LocalImPushEventSchema>;

// ---------------------------------------------------------------------------
// Request Input Schemas (IPC & MobileCompanion Proxy Validation)
// ---------------------------------------------------------------------------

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
  badgeState: LocalImTopicBadgeStateSchema.nullable().optional(),
});
export type LocalImPatchTopicBody = z.infer<typeof LocalImPatchTopicBodySchema>;

export const LocalImPatchTopicInputSchema = LocalImPatchTopicBodySchema.extend({
  chatId: LocalImIdSchema,
  topicId: LocalImIdSchema,
});
export type LocalImPatchTopicInput = z.infer<typeof LocalImPatchTopicInputSchema>;

export const LocalImGetSessionInputSchema = z.object({
  chatId: LocalImIdSchema,
  topicId: LocalImIdSchema.nullable().optional(),
});
export type LocalImGetSessionInput = z.infer<typeof LocalImGetSessionInputSchema>;

export const LocalImGetMessagesInputSchema = z.object({
  chatId: LocalImIdSchema,
  topicId: LocalImIdSchema.nullable().optional(),
  beforeSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type LocalImGetMessagesInput = z.infer<typeof LocalImGetMessagesInputSchema>;

export const LocalImSendMessageBodySchema = z.object({
  text: z.string().max(64 * 1024),
  topicId: LocalImIdSchema.nullable().optional(),
  clientMsgId: z.string().trim().min(1).max(128),
  replyToId: LocalImIdSchema.nullable().optional(),
  attachmentIds: z.array(LocalImIdSchema).max(20).optional(),
});
export type LocalImSendMessageBody = z.infer<typeof LocalImSendMessageBodySchema>;

export const LocalImSendMessageInputSchema = LocalImSendMessageBodySchema.extend({
  chatId: LocalImIdSchema,
});
export type LocalImSendMessageInput = z.infer<typeof LocalImSendMessageInputSchema>;

export const LocalImUnifiedApprovalDecisionSchema = z.enum(['approve', 'save_draft', 'deny']);
export type LocalImUnifiedApprovalDecision = z.infer<
  typeof LocalImUnifiedApprovalDecisionSchema
>;

export const LocalImActionPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('approval'),
    approved: z.boolean(),
    messageId: LocalImIdSchema.nullable().optional(),
    topicId: LocalImIdSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('unified_approval'),
    approvalId: z.string().trim().min(1).max(128),
    decision: LocalImUnifiedApprovalDecisionSchema,
    messageId: LocalImIdSchema.nullable().optional(),
    topicId: LocalImIdSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('model_select'),
    backend: LocalImBackendSchema,
    model: z.string().trim().min(1).max(128).optional(),
    switchBackend: z.boolean().optional(),
    messageId: LocalImIdSchema.nullable().optional(),
    topicId: LocalImIdSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('effort_select'),
    backend: LocalImBackendSchema,
    effort: LocalImEffortSchema.optional(),
    messageId: LocalImIdSchema.nullable().optional(),
    fromModelPanel: z.boolean().optional(),
    topicId: LocalImIdSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('stop'),
    topicId: LocalImIdSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('retry'),
    retryKey: z.string().trim().min(1).max(128),
    topicId: LocalImIdSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('workspace_set'),
    workspacePath: z.string().trim().min(1).max(1024),
    topicId: LocalImIdSchema.nullable().optional(),
  }),
]);
export type LocalImActionPayload = z.infer<typeof LocalImActionPayloadSchema>;

export const LocalImActionInputSchema = z.object({
  chatId: LocalImIdSchema,
  action: LocalImActionPayloadSchema,
});
export type LocalImActionInput = z.infer<typeof LocalImActionInputSchema>;

export const LocalImMarkReadBodySchema = z.object({
  topicId: LocalImIdSchema.nullable().optional(),
  readSeq: z.number().int().nonnegative(),
});
export type LocalImMarkReadBody = z.infer<typeof LocalImMarkReadBodySchema>;

export const LocalImMarkReadInputSchema = LocalImMarkReadBodySchema.extend({
  chatId: LocalImIdSchema,
});
export type LocalImMarkReadInput = z.infer<typeof LocalImMarkReadInputSchema>;

export const LocalImMarkAllReadInputSchema = z.object({
  folder: LocalImFolderSchema.optional(),
  chatId: LocalImIdSchema.optional(),
});
export type LocalImMarkAllReadInput = z.infer<typeof LocalImMarkAllReadInputSchema>;

export const LocalImSaveDraftBodySchema = z.object({
  topicId: LocalImIdSchema.nullable().optional(),
  text: z.string().max(16 * 1024),
  replyToId: LocalImIdSchema.nullable().optional(),
  baseSeq: z.number().int().nonnegative().optional(),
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
  chatId: LocalImIdSchema.nullable().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type LocalImSearchInput = z.infer<typeof LocalImSearchInputSchema>;

// ---------------------------------------------------------------------------
// IPC Result Envelopes, Media/File/Launcher Contracts & Preload API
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

export const LocalImMarkAllReadDataSchema = z.object({
  markedCount: z.number().int().nonnegative(),
  unreadTotal: z.number().int().nonnegative(),
  pts: z.number().int().nonnegative(),
});
export type LocalImMarkAllReadData = z.infer<typeof LocalImMarkAllReadDataSchema>;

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
  markAllRead: (
    input?: LocalImMarkAllReadInput,
  ) => Promise<LocalImResult<LocalImMarkAllReadData>>;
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
  handoffSlackTodo: (
    input: LocalImSlackHandoffInput,
  ) => Promise<LocalImResult<LocalImSlackHandoffData>>;
  getManagedSlackChannels: () => Promise<LocalImResult<LocalImManagedSlackChannelsData>>;
  onEvent: (listener: (event: LocalImPushEvent) => void) => () => void;
}
