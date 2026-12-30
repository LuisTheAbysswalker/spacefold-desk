import { z } from 'zod';
import {
  DEFAULT_LOCAL_IM_URL,
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  LocalImActionInputSchema,
  LocalImActionResponseDataSchema,
  LocalImChannelActionResponseDataSchema,
  LocalImChannelFeedSchema,
  LocalImCreateChatDataSchema,
  LocalImCreateChatInputSchema,
  LocalImCreateTopicDataSchema,
  LocalImCreateTopicInputSchema,
  LocalImDeleteChatDataSchema,
  LocalImFolderSchema,
  LocalImGetChannelFeedInputSchema,
  LocalImGetMessagesDataSchema,
  LocalImGetMessagesInputSchema,
  LocalImGetSessionDataSchema,
  LocalImGetSessionInputSchema,
  LocalImIdSchema,
  LocalImListChatsDataSchema,
  LocalImListTopicsDataSchema,
  LocalImManagedSlackChannelsDataSchema,
  LocalImMarkAllReadDataSchema,
  LocalImMarkAllReadInputSchema,
  LocalImMarkReadDataSchema,
  LocalImMarkReadInputSchema,
  LocalImPatchChatDataSchema,
  LocalImPatchChatInputSchema,
  LocalImPatchTopicDataSchema,
  LocalImPatchTopicInputSchema,
  LocalImPtsEventSchema,
  LocalImRunChannelActionInputSchema,
  LocalImSaveDraftDataSchema,
  LocalImSaveDraftInputSchema,
  LocalImSearchDataSchema,
  LocalImSearchInputSchema,
  LocalImSendMessageDataSchema,
  LocalImSendMessageInputSchema,
  LocalImSlackAssistInputSchema,
  LocalImSlackBridgeEventSchema,
  LocalImSlackHandoffDataSchema,
  LocalImSlackHandoffInputSchema,
  LocalImStreamFrameSchema,
  LocalImSyncResponseSchema,
  LocalImUploadAttachmentInputSchema,
  LocalImUpstreamStatusSchema,
  validateLocalImUrl,
  type LocalImActionInput,
  type LocalImActionResponseData,
  type LocalImChannelActionResponseData,
  type LocalImChannelFeed,
  type LocalImCreateChatData,
  type LocalImCreateChatInput,
  type LocalImCreateTopicData,
  type LocalImCreateTopicInput,
  type LocalImDeleteChatData,
  type LocalImFolder,
  type LocalImGetChannelFeedInput,
  type LocalImGetMessagesData,
  type LocalImGetMessagesInput,
  type LocalImGetSessionData,
  type LocalImGetSessionInput,
  type LocalImListChatsData,
  type LocalImListTopicsData,
  type LocalImManagedSlackChannelsData,
  type LocalImMarkAllReadData,
  type LocalImMarkAllReadInput,
  type LocalImMarkReadData,
  type LocalImMarkReadInput,
  type LocalImPatchChatData,
  type LocalImPatchChatInput,
  type LocalImPatchTopicData,
  type LocalImPatchTopicInput,
  type LocalImPushEvent,
  type LocalImResult,
  type LocalImRunChannelActionInput,
  type LocalImSaveDraftData,
  type LocalImSaveDraftInput,
  type LocalImSearchData,
  type LocalImSearchInput,
  type LocalImSendMessageData,
  type LocalImSendMessageInput,
  type LocalImSlackAssistInput,
  type LocalImSlackAssistResult,
  type LocalImSlackBridgeEvent,
  type LocalImSlackHandoffData,
  type LocalImSlackHandoffInput,
  type LocalImStatus,
  type LocalImSyncResponse,
  type LocalImUploadAttachmentData,
  type LocalImUploadAttachmentInput,
} from '../../shared/local-im-types';
import { redactSlackTokens } from '../utils/slack-redaction';
import {
  DEFAULT_CHANNEL_ACTION_TIMEOUT_MS,
  LocalImHttpTransport,
  isUnsafeInlineAttachmentMime,
  type HttpMethod,
  type LocalImAttachmentDownloadResult,
  type LocalImAttachmentStreamResult,
} from './local-im/http-transport';
import {
  LOCAL_IM_MEDIA_PROTOCOL_SCHEME,
  createLocalImMediaProtocolHandler,
} from './local-im/media-protocol';
import {
  LocalImNotificationFilter,
  type LocalImNotificationPayload,
} from './local-im/notification-filter';
import { LocalImSseClient } from './local-im/sse-client';

export {
  LOCAL_IM_MEDIA_PROTOCOL_SCHEME,
  createLocalImMediaProtocolHandler,
  isUnsafeInlineAttachmentMime,
  type LocalImAttachmentDownloadResult,
  type LocalImAttachmentStreamResult,
  type LocalImNotificationPayload,
};

const DEFAULT_STATUS_REFRESH_DEBOUNCE_MS = 300;
const DEFAULT_SLACK_ASSIST_TIMEOUT_MS = 90_000;
const DEFAULT_SLACK_HANDOFF_TIMEOUT_MS = 30_000;

const SlackAssistStreamFrameSchema = z.object({
  type: z.string().optional(),
  ok: z.boolean().optional(),
  delta: z.string().optional(),
  textDelta: z.string().optional(),
  fullText: z.string().optional(),
  text: z.string().optional(),
  model: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  message: z.string().optional(),
  error: z.string().optional(),
  result: z
    .object({
      ok: z.boolean().optional(),
      text: z.string().optional(),
      model: z.string().optional(),
      durationMs: z.number().nonnegative().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

export interface LocalImBridgeServiceOptions {
  readonly enabled?: boolean;
  readonly url?: string;
  readonly loadToken: () => Promise<string | null>;
  readonly onEvent?: (event: LocalImPushEvent) => void;
  readonly onNotification?: (payload: LocalImNotificationPayload) => void;
  readonly onSlackBridgeEvent?: (event: LocalImSlackBridgeEvent) => void;
  readonly onSlackInboxEvent?: (event: unknown) => void;
  readonly requestTimeoutMs?: number;
  readonly uploadTimeoutMs?: number;
  readonly sseConnectTimeoutMs?: number;
  readonly sseInactivityTimeoutMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly jitterRatio?: number;
  readonly statusRefreshDebounceMs?: number;
  readonly now?: () => number;
  readonly random?: () => number;
}

/**
 * Main-process loopback bridge facade for `local-im-agent`.
 * Delegates HTTP transport, resilient SSE framing/reconnect, and notification filtering
 * to focused helpers under `./local-im/`.
 */
export class LocalImBridgeService {
  private readonly loadTokenFn: () => Promise<string | null>;
  private readonly onEvent?: (event: LocalImPushEvent) => void;
  private readonly onNotification?: (payload: LocalImNotificationPayload) => void;
  private readonly onSlackBridgeEvent?: (event: LocalImSlackBridgeEvent) => void;
  private readonly onSlackInboxEvent?: (event: unknown) => void;
  private readonly now: () => number;
  private readonly statusRefreshDebounceMs: number;
  private readonly transport: LocalImHttpTransport;
  private readonly sse: LocalImSseClient;
  private readonly notifications: LocalImNotificationFilter;

  private enabled: boolean;
  private url: string;
  private cachedToken: string | null = null;
  private tokenLoaded = false;
  private tokenReloadQueue: Promise<void> = Promise.resolve();
  private disposed = false;
  private started = false;
  private generation = 0;

  private refreshInFlight: {
    readonly generation: number;
    readonly promise: Promise<LocalImStatus>;
  } | null = null;
  private statusRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private status: LocalImStatus;

  constructor(options: LocalImBridgeServiceOptions) {
    this.loadTokenFn = options.loadToken;
    this.onEvent = options.onEvent;
    this.onNotification = options.onNotification;
    this.onSlackBridgeEvent = options.onSlackBridgeEvent;
    this.onSlackInboxEvent = options.onSlackInboxEvent;
    this.now = options.now ?? (() => Date.now());
    this.statusRefreshDebounceMs =
      options.statusRefreshDebounceMs ?? DEFAULT_STATUS_REFRESH_DEBOUNCE_MS;

    this.enabled = options.enabled ?? true;
    const urlCheck = validateLocalImUrl(options.url ?? DEFAULT_LOCAL_IM_URL);
    this.url = urlCheck.ok ? urlCheck.normalizedUrl : DEFAULT_LOCAL_IM_URL;

    this.status = {
      connected: false,
      enabled: this.enabled,
      url: this.url,
      hasToken: false,
      version: null,
      latestPts: 0,
      unreadTotal: 0,
      activeRunsCount: 0,
      error: urlCheck.ok ? null : urlCheck.message,
      errorCode: null,
      defaultBackend: null,
      defaultModel: null,
      defaultEffort: null,
    };

    const getContext = () => ({
      enabled: this.enabled,
      url: this.url,
      token: this.cachedToken,
    });

    this.transport = new LocalImHttpTransport({
      getContext,
      ensureTokenLoaded: async () => {
        if (!this.tokenLoaded) {
          await this.reloadToken();
        }
      },
      requestTimeoutMs: options.requestTimeoutMs,
      uploadTimeoutMs: options.uploadTimeoutMs,
    });

    this.notifications = new LocalImNotificationFilter(options.now);

    this.sse = new LocalImSseClient({
      getContext,
      isActive: () => !this.disposed && this.started && this.enabled,
      onInvalidUrl: (message) => {
        this.updateStatus({ connected: false, error: message, errorCode: null });
      },
      onConnected: () => {
        this.updateStatus({ connected: true, enabled: true, error: null, errorCode: null });
      },
      onDisconnected: (errorMessage, errorCode) => {
        this.updateStatus({
          connected: false,
          enabled: true,
          error: errorMessage,
          errorCode,
        });
      },
      onFrame: (eventName, dataText) => this.handleSseFrame(eventName, dataText),
      onReconnectAttempt: () => {
        void this.refreshStatus().catch(() => undefined);
      },
      connectTimeoutMs: options.sseConnectTimeoutMs,
      inactivityTimeoutMs: options.sseInactivityTimeoutMs,
      reconnectBaseMs: options.reconnectBaseMs,
      reconnectMaxMs: options.reconnectMaxMs,
      jitterRatio: options.jitterRatio,
      random: options.random,
    });
  }

  getStatus(): LocalImStatus {
    return { ...this.status };
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    this.started = true;
    await this.reloadToken();
    if (!this.enabled) {
      this.updateStatus({ connected: false, enabled: false, error: null, errorCode: null });
      return;
    }
    this.sse.resetBackoff();
    this.sse.connect();
    void this.refreshStatus().catch(() => undefined);
  }

  stop(): void {
    this.started = false;
    this.generation += 1;
    this.refreshInFlight = null;
    this.clearStatusRefreshTimer();
    this.sse.disconnect();
    this.transport.abortAll();
    this.updateStatus({ connected: false, enabled: this.enabled });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.generation += 1;
    this.refreshInFlight = null;
    this.clearStatusRefreshTimer();
    this.sse.disconnect();
    this.transport.abortAll();
    this.notifications.clearAll();
    this.cachedToken = null;
  }

  async reconnect(): Promise<LocalImStatus> {
    if (this.disposed) return this.getStatus();
    this.started = true;
    this.generation += 1;
    this.refreshInFlight = null;
    this.clearStatusRefreshTimer();
    this.sse.disconnect();
    await this.reloadToken();
    if (!this.enabled) {
      this.updateStatus({ connected: false, enabled: false, error: null, errorCode: null });
      return this.getStatus();
    }
    this.sse.resetBackoff();
    this.sse.connect();
    return this.refreshStatus();
  }

  handleSystemResume(): void {
    if (this.disposed || !this.started || !this.enabled) return;
    this.generation += 1;
    this.refreshInFlight = null;
    this.clearStatusRefreshTimer();
    this.sse.disconnect();
    this.sse.resetBackoff();
    this.sse.connect();
    void this.refreshStatus().catch(() => undefined);
  }

  async applyConfig(config: {
    readonly enabled?: boolean;
    readonly url?: string;
    readonly reloadToken?: boolean;
  }): Promise<LocalImResult<{ readonly status: LocalImStatus }>> {
    const prevUrl = this.url;
    if (config.url !== undefined) {
      const checked = validateLocalImUrl(config.url);
      if (!checked.ok) {
        return { ok: false, message: checked.message, statusCode: 400 };
      }
      this.url = checked.normalizedUrl;
    }
    const urlChanged = this.url !== prevUrl;
    if (config.enabled !== undefined) {
      this.enabled = config.enabled;
    }
    if (config.reloadToken) {
      await this.reloadToken();
    }

    this.generation += 1;
    this.refreshInFlight = null;
    this.clearStatusRefreshTimer();
    this.sse.disconnect();
    if (!this.enabled || urlChanged) {
      this.transport.abortAll();
    }
    this.notifications.clearChatMeta();

    this.updateStatus({
      connected: false,
      enabled: this.enabled,
      url: this.url,
      hasToken: this.cachedToken !== null,
      error: null,
      errorCode: null,
    });

    if (this.enabled && !this.disposed && this.started) {
      this.sse.resetBackoff();
      this.sse.connect();
      await this.refreshStatus();
    }
    return { ok: true, status: this.getStatus() };
  }

  async refreshStatus(): Promise<LocalImStatus> {
    const gen = this.generation;
    if (this.refreshInFlight && this.refreshInFlight.generation === gen) {
      return this.refreshInFlight.promise;
    }

    const run = (async (): Promise<LocalImStatus> => {
      if (!this.tokenLoaded) {
        await this.reloadToken();
      }
      if (gen !== this.generation || this.disposed) {
        return this.getStatus();
      }
      if (!this.enabled) {
        this.updateStatus({
          connected: false,
          enabled: false,
          url: this.url,
          hasToken: this.cachedToken !== null,
          error: null,
          errorCode: null,
        });
        return this.getStatus();
      }

      const res = await this.transport.requestJson(
        'GET',
        '/api/im/v1/status',
        LocalImUpstreamStatusSchema,
      );
      if (gen !== this.generation || this.disposed || !this.enabled) {
        return this.getStatus();
      }
      if (!res.ok) {
        // Never overwrite an active live SSE stream's connected state with a transient status-poll failure.
        if (this.sse.isLive()) {
          return this.getStatus();
        }
        this.updateStatus({
          connected: false,
          enabled: true,
          url: this.url,
          hasToken: this.cachedToken !== null,
          error: res.message,
          errorCode: res.errorCode ?? null,
        });
        return this.getStatus();
      }

      const raw = res.data;
      this.updateStatus({
        connected: true,
        enabled: true,
        url: this.url,
        hasToken: this.cachedToken !== null,
        version: raw.version !== undefined ? raw.version : this.status.version,
        latestPts: raw.latestPts ?? this.status.latestPts,
        unreadTotal: raw.unreadTotal ?? this.status.unreadTotal,
        activeRunsCount: raw.activeRunsCount ?? this.status.activeRunsCount,
        reactionEmojis:
          raw.reactionEmojis !== undefined ? raw.reactionEmojis : this.status.reactionEmojis,
        error: null,
        errorCode: null,
        defaultBackend:
          raw.defaultBackend !== undefined ? raw.defaultBackend : this.status.defaultBackend,
        defaultModel:
          raw.defaultModel !== undefined ? raw.defaultModel : this.status.defaultModel,
        defaultEffort:
          raw.defaultEffort !== undefined ? raw.defaultEffort : this.status.defaultEffort,
      });

      return this.getStatus();
    })();

    const entry = { generation: gen, promise: run };
    this.refreshInFlight = entry;
    try {
      return await run;
    } finally {
      if (this.refreshInFlight === entry) {
        this.refreshInFlight = null;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Typed HTTP Client Methods (/api/im/v1/*)
  // -------------------------------------------------------------------------

  async sync(
    sincePts: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImSyncResponse>> {
    const safePts = Number.isInteger(sincePts) && sincePts >= 0 ? sincePts : 0;
    const res = await this.transport.requestJson(
      'GET',
      `/api/im/v1/sync?sincePts=${safePts}`,
      LocalImSyncResponseSchema,
      undefined,
      undefined,
      options?.signal,
    );
    if (!res.ok) return res;
    if (res.data.latestPts !== this.status.latestPts) {
      this.status = { ...this.status, latestPts: res.data.latestPts };
    }
    if (res.data.snapshot?.chats) {
      this.notifications.ingestChatList(res.data.snapshot.chats);
    }
    if (res.data.snapshot?.topics) {
      this.notifications.ingestTopicList(res.data.snapshot.topics);
    }
    return { ok: true, ...res.data };
  }

  listChats(
    folder: LocalImFolder = 'all',
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImListChatsData>> {
    return this.callEndpoint({
      method: 'GET',
      input: folder,
      inputSchema: LocalImFolderSchema,
      invalidInputMessage: '会话分组参数无效',
      buildRequest: (f) => ({ path: `/api/im/v1/chats?folder=${encodeURIComponent(f)}` }),
      responseSchema: LocalImListChatsDataSchema,
      onSuccess: (data) => this.notifications.ingestChatList(data.chats),
      signal: options?.signal,
    });
  }

  createChat(input: LocalImCreateChatInput): Promise<LocalImResult<LocalImCreateChatData>> {
    return this.callEndpoint({
      method: 'POST',
      input,
      inputSchema: LocalImCreateChatInputSchema,
      invalidInputMessage: '创建会话参数无效',
      buildRequest: (body) => ({ path: '/api/im/v1/chats', body }),
      responseSchema: LocalImCreateChatDataSchema,
      onSuccess: (data) => this.notifications.ingestChat(data.chat),
    });
  }

  patchChat(input: LocalImPatchChatInput): Promise<LocalImResult<LocalImPatchChatData>> {
    return this.callEndpoint({
      method: 'PATCH',
      input,
      inputSchema: LocalImPatchChatInputSchema,
      invalidInputMessage: '更新会话参数无效',
      buildRequest: ({ chatId, ...body }) => ({
        path: `/api/im/v1/chats/${encodeURIComponent(chatId)}`,
        body,
      }),
      responseSchema: LocalImPatchChatDataSchema,
      onSuccess: (data) => this.notifications.ingestChat(data.chat),
    });
  }

  deleteChat(chatId: string): Promise<LocalImResult<LocalImDeleteChatData>> {
    return this.callEndpoint({
      method: 'DELETE',
      input: chatId,
      inputSchema: LocalImIdSchema,
      invalidInputMessage: '会话 ID 无效',
      buildRequest: (id) => ({ path: `/api/im/v1/chats/${encodeURIComponent(id)}` }),
      responseSchema: LocalImDeleteChatDataSchema,
      onSuccess: (_data, id) => this.notifications.deleteChat(id),
    });
  }

  listTopics(chatId: string): Promise<LocalImResult<LocalImListTopicsData>> {
    return this.callEndpoint({
      method: 'GET',
      input: chatId,
      inputSchema: LocalImIdSchema,
      invalidInputMessage: '会话 ID 无效',
      buildRequest: (id) => ({ path: `/api/im/v1/chats/${encodeURIComponent(id)}/topics` }),
      responseSchema: LocalImListTopicsDataSchema,
      onSuccess: (data) => this.notifications.ingestTopicList(data.topics),
    });
  }

  createTopic(input: LocalImCreateTopicInput): Promise<LocalImResult<LocalImCreateTopicData>> {
    return this.callEndpoint({
      method: 'POST',
      input,
      inputSchema: LocalImCreateTopicInputSchema,
      invalidInputMessage: '创建专题参数无效',
      buildRequest: ({ chatId, ...body }) => ({
        path: `/api/im/v1/chats/${encodeURIComponent(chatId)}/topics`,
        body,
      }),
      responseSchema: LocalImCreateTopicDataSchema,
      onSuccess: (data) => this.notifications.ingestTopic(data.topic),
    });
  }

  patchTopic(input: LocalImPatchTopicInput): Promise<LocalImResult<LocalImPatchTopicData>> {
    return this.callEndpoint({
      method: 'PATCH',
      input,
      inputSchema: LocalImPatchTopicInputSchema,
      invalidInputMessage: '更新专题参数无效',
      buildRequest: ({ chatId, topicId, ...body }) => ({
        path: `/api/im/v1/chats/${encodeURIComponent(chatId)}/topics/${encodeURIComponent(topicId)}`,
        body,
      }),
      responseSchema: LocalImPatchTopicDataSchema,
      onSuccess: (data) => this.notifications.ingestTopic(data.topic),
    });
  }

  getSession(input: LocalImGetSessionInput): Promise<LocalImResult<LocalImGetSessionData>> {
    return this.callEndpoint({
      method: 'GET',
      input,
      inputSchema: LocalImGetSessionInputSchema,
      invalidInputMessage: '查询会话状态参数无效',
      buildRequest: ({ chatId, topicId }) => {
        const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : '';
        return { path: `/api/im/v1/chats/${encodeURIComponent(chatId)}/session${qs}` };
      },
      responseSchema: LocalImGetSessionDataSchema,
    });
  }

  getMessages(
    input: LocalImGetMessagesInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImGetMessagesData>> {
    return this.callEndpoint({
      method: 'GET',
      input,
      inputSchema: LocalImGetMessagesInputSchema,
      invalidInputMessage: '加载消息参数无效',
      buildRequest: ({ chatId, topicId, beforeSeq, limit }) => {
        const params = new URLSearchParams();
        if (topicId) params.set('topicId', topicId);
        if (beforeSeq !== undefined) params.set('beforeSeq', String(beforeSeq));
        if (limit !== undefined) params.set('limit', String(limit));
        const qs = params.toString();
        return {
          path: `/api/im/v1/chats/${encodeURIComponent(chatId)}/messages${qs ? `?${qs}` : ''}`,
        };
      },
      responseSchema: LocalImGetMessagesDataSchema,
      signal: options?.signal,
    });
  }

  sendMessage(
    input: LocalImSendMessageInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImSendMessageData>> {
    return this.callEndpoint({
      method: 'POST',
      input,
      inputSchema: LocalImSendMessageInputSchema,
      invalidInputMessage: '发送消息参数无效',
      buildRequest: ({ chatId, ...body }) => ({
        path: `/api/im/v1/chats/${encodeURIComponent(chatId)}/messages`,
        body,
      }),
      responseSchema: LocalImSendMessageDataSchema,
      signal: options?.signal,
    });
  }

  sendAction(
    input: LocalImActionInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImActionResponseData>> {
    return this.callEndpoint({
      method: 'POST',
      input,
      inputSchema: LocalImActionInputSchema,
      invalidInputMessage: '交互动作参数无效',
      buildRequest: ({ chatId, action }) => ({
        path: `/api/im/v1/chats/${encodeURIComponent(chatId)}/actions`,
        body: action,
      }),
      responseSchema: LocalImActionResponseDataSchema,
      signal: options?.signal,
    });
  }

  markRead(input: LocalImMarkReadInput): Promise<LocalImResult<LocalImMarkReadData>> {
    return this.callEndpoint({
      method: 'PUT',
      input,
      inputSchema: LocalImMarkReadInputSchema,
      invalidInputMessage: '已读水位参数无效',
      buildRequest: ({ chatId, ...body }) => ({
        path: `/api/im/v1/chats/${encodeURIComponent(chatId)}/read`,
        body,
      }),
      responseSchema: LocalImMarkReadDataSchema,
    });
  }

  markAllRead(
    input: LocalImMarkAllReadInput = {},
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImMarkAllReadData>> {
    return this.callEndpoint({
      method: 'POST',
      input: input ?? {},
      inputSchema: LocalImMarkAllReadInputSchema,
      invalidInputMessage: '全部已读参数无效',
      buildRequest: (body) => ({
        path: '/api/im/v1/read-all',
        body,
      }),
      responseSchema: LocalImMarkAllReadDataSchema,
      onSuccess: (data) => {
        if (data.unreadTotal !== this.status.unreadTotal) {
          this.updateStatus({ unreadTotal: data.unreadTotal });
        }
      },
      signal: options?.signal,
    });
  }

  saveDraft(input: LocalImSaveDraftInput): Promise<LocalImResult<LocalImSaveDraftData>> {
    return this.callEndpoint({
      method: 'PUT',
      input,
      inputSchema: LocalImSaveDraftInputSchema,
      invalidInputMessage: '草稿参数无效',
      buildRequest: ({ chatId, ...body }) => ({
        path: `/api/im/v1/chats/${encodeURIComponent(chatId)}/draft`,
        body,
      }),
      responseSchema: LocalImSaveDraftDataSchema,
    });
  }

  async uploadAttachment(
    input: LocalImUploadAttachmentInput,
  ): Promise<LocalImResult<LocalImUploadAttachmentData>> {
    const parsed = LocalImUploadAttachmentInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '附件参数无效',
        statusCode: 400,
      };
    }
    const decodedBytes = Buffer.from(parsed.data.dataBase64, 'base64');
    if (decodedBytes.length === 0) {
      return { ok: false, message: '附件内容不能为空', statusCode: 400 };
    }
    if (decodedBytes.length > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
      return { ok: false, message: '附件大小超过 16 MiB 上限', statusCode: 413 };
    }
    return this.transport.uploadAttachmentBuffer({
      name: parsed.data.name,
      mimeType: parsed.data.mimeType,
      buffer: decodedBytes,
    });
  }

  uploadAttachmentBuffer(input: {
    readonly name: string;
    readonly mimeType: string;
    readonly buffer: Buffer;
    readonly signal?: AbortSignal;
  }): Promise<LocalImResult<LocalImUploadAttachmentData>> {
    return this.transport.uploadAttachmentBuffer(input);
  }

  downloadAttachment(attachmentId: string): Promise<LocalImAttachmentDownloadResult> {
    return this.transport.downloadAttachment(attachmentId);
  }

  openAttachmentStream(
    attachmentId: string,
    options?: { readonly thumb?: boolean; readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult> {
    return this.transport.openAttachmentStream(attachmentId, options);
  }

  openIntelCoverStream(
    topicId: string,
    itemHash: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult> {
    return this.transport.openIntelCoverStream(topicId, itemHash, options);
  }

  search(
    input: LocalImSearchInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImSearchData>> {
    return this.callEndpoint({
      method: 'GET',
      input,
      inputSchema: LocalImSearchInputSchema,
      invalidInputMessage: '搜索参数无效',
      buildRequest: ({ q, chatId, limit }) => {
        const params = new URLSearchParams();
        params.set('q', q);
        if (chatId) params.set('chatId', chatId);
        if (limit !== undefined) params.set('limit', String(limit));
        return { path: `/api/im/v1/search?${params.toString()}` };
      },
      responseSchema: LocalImSearchDataSchema,
      signal: options?.signal,
    });
  }

  getChannelFeed(
    input: LocalImGetChannelFeedInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<{ readonly feed: LocalImChannelFeed }>> {
    return this.callEndpoint({
      method: 'GET',
      input,
      inputSchema: LocalImGetChannelFeedInputSchema,
      invalidInputMessage: '频道参数无效',
      buildRequest: ({ channelId, topicId }) => {
        const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : '';
        return { path: `/api/im/v1/channels/${encodeURIComponent(channelId)}/feed${qs}` };
      },
      responseSchema: LocalImChannelFeedSchema,
      mapData: (feed) => ({ feed }),
      signal: options?.signal,
    });
  }

  runChannelAction(
    input: LocalImRunChannelActionInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImChannelActionResponseData>> {
    return this.callEndpoint({
      method: 'POST',
      input,
      inputSchema: LocalImRunChannelActionInputSchema,
      invalidInputMessage: '频道操作参数无效',
      buildRequest: ({ channelId, action }) => ({
        path: `/api/im/v1/channels/${encodeURIComponent(channelId)}/action`,
        body: action,
        timeoutMs: DEFAULT_CHANNEL_ACTION_TIMEOUT_MS,
      }),
      responseSchema: LocalImChannelActionResponseDataSchema,
      signal: options?.signal,
    });
  }

  /**
   * Streams read-only Slack reply/summary assistance from `local-im-agent`
   * (`POST /api/im/v1/slack/assist` with `stream: true`), forwarding NDJSON `delta` frames
   * to `onStreamDelta` and returning the final validated result.
   */
  async assistSlackReply(
    input: LocalImSlackAssistInput,
    options?: {
      readonly signal?: AbortSignal;
      readonly onStreamDelta?: (delta: string, fullText: string) => void;
    },
  ): Promise<LocalImSlackAssistResult> {
    const parsed = LocalImSlackAssistInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: `AI 助手参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }

    const data = parsed.data;
    const baseModel = data.model?.replace(/-(low|medium|high|xhigh|max|ultra)$/i, '');
    const fallbackModel =
      baseModel && data.effort
        ? `${baseModel}-${data.effort}`
        : (data.model ?? this.status.defaultModel ?? 'local-im-agent');
    const startedAt = this.now();

    let accumulatedText = '';
    let finalResult: LocalImSlackAssistResult | null = null;

    const payload = {
      action: data.action,
      todo: data.todo,
      ...(data.todo.channelId ? { channelId: data.todo.channelId } : {}),
      channelName: data.todo.channelName,
      channelType: data.todo.channelType,
      source: data.todo.source,
      senderName: data.todo.senderName,
      text: data.todo.displayText,
      displayText: data.todo.displayText,
      ...(data.todo.messageTs ? { messageTs: data.todo.messageTs } : {}),
      ...(data.todo.threadTs ? { threadTs: data.todo.threadTs } : {}),
      ...(data.todo.permalink ? { permalink: data.todo.permalink } : {}),
      draftText: data.draftText,
      contextMessages: data.contextMessages,
      ...(data.model ? { model: data.model } : {}),
      ...(data.effort ? { effort: data.effort } : {}),
      ...(data.tone ? { tone: data.tone } : {}),
      ...(data.stylePrompt ? { stylePrompt: data.stylePrompt } : {}),
      stream: data.stream ?? true,
    };

    const streamRes = await this.transport.requestNdjsonStream({
      path: '/api/im/v1/slack/assist',
      body: payload,
      timeoutMs: DEFAULT_SLACK_ASSIST_TIMEOUT_MS,
      signal: options?.signal,
      onLine: (rawJson) => {
        const frameRes = SlackAssistStreamFrameSchema.safeParse(rawJson);
        if (!frameRes.success) {
          return;
        }
        const frame = frameRes.data;

        if (frame.type === 'delta') {
          const rawDelta = frame.delta ?? frame.textDelta ?? '';
          if (rawDelta.length > 0 || (frame.fullText && frame.fullText.length > accumulatedText.length)) {
            accumulatedText =
              frame.fullText !== undefined ? frame.fullText : `${accumulatedText}${rawDelta}`;
            const safeDelta = redactSlackTokens(rawDelta);
            const safeFull = redactSlackTokens(accumulatedText);
            try {
              options?.onStreamDelta?.(safeDelta, safeFull);
            } catch {
              // Isolate consumer stream errors
            }
          }
          return;
        }

        if (frame.type === 'error' || frame.ok === false || frame.result?.ok === false) {
          const rawMsg =
            frame.message ??
            frame.error ??
            frame.result?.message ??
            'AI 助手生成失败';
          finalResult = {
            ok: false,
            message: redactSlackTokens(rawMsg),
          };
          return;
        }

        if (frame.type === 'done' || frame.ok === true) {
          const src = frame.result ?? frame;
          const candidateText = redactSlackTokens((src.text ?? accumulatedText).trim());
          if (candidateText.length === 0) {
            finalResult = { ok: false, message: 'AI 助手生成内容为空' };
            return;
          }
          finalResult = {
            ok: true,
            text: candidateText,
            model: src.model?.trim() || fallbackModel,
            durationMs:
              typeof src.durationMs === 'number' && Number.isFinite(src.durationMs)
                ? src.durationMs
                : Math.max(0, this.now() - startedAt),
          };
        }
      },
    });

    if (!streamRes.ok) {
      if (options?.signal?.aborted || streamRes.statusCode === 499) {
        return { ok: false, message: '已取消 AI 生成' };
      }
      return { ok: false, message: redactSlackTokens(streamRes.message) };
    }

    if (finalResult !== null) {
      return finalResult;
    }

    const fallbackText = redactSlackTokens(accumulatedText.trim());
    if (fallbackText.length > 0) {
      return {
        ok: true,
        text: fallbackText,
        model: fallbackModel,
        durationMs: Math.max(0, this.now() - startedAt),
      };
    }

    return { ok: false, message: 'AI 助手未返回有效内容' };
  }

  handoffSlackTodo(
    input: LocalImSlackHandoffInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImSlackHandoffData>> {
    return this.callEndpoint({
      method: 'POST',
      input,
      inputSchema: LocalImSlackHandoffInputSchema,
      invalidInputMessage: '转交 Agent IM 参数无效',
      buildRequest: (body) => ({
        path: '/api/im/v1/slack/handoff',
        body,
        timeoutMs: DEFAULT_SLACK_HANDOFF_TIMEOUT_MS,
      }),
      responseSchema: LocalImSlackHandoffDataSchema,
      signal: options?.signal,
    });
  }

  async getManagedSlackChannels(
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImManagedSlackChannelsData>> {
    const res = await this.transport.requestJson(
      'GET',
      '/api/im/v1/slack/managed-channels',
      LocalImManagedSlackChannelsDataSchema,
      undefined,
      undefined,
      options?.signal,
    );
    if (!res.ok) {
      return res;
    }
    return { ok: true, ...res.data };
  }

  /**
   * Proxies a typed JSON request to `/api/im/v1/slack/*` on `local-im-agent`, reusing
   * loopback validation, Bearer auth, timeout, and secret redaction.
   */
  requestSlackJson<T>(
    method: HttpMethod,
    path: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    body?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; data: T }
    | { ok: false; message: string; statusCode?: number; errorCode?: string }
  > {
    if (!path.startsWith('/api/im/v1/slack/')) {
      return Promise.resolve({
        ok: false,
        message: '非法的 Slack 插件请求路径',
        statusCode: 400,
      });
    }
    return this.transport.requestJson(method, path, schema, body, timeoutMs, signal);
  }

  downloadSlackFilePreview(
    todoId: number,
    fileId: string,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; bytes: Buffer; mimetype: string; name: string; size: number }
    | { ok: false; message: string; statusCode?: number }
  > {
    return this.transport.downloadSlackFilePreview(todoId, fileId, signal);
  }

  // -------------------------------------------------------------------------
  // Internal Endpoint, SSE Frame & Status Coordination
  // -------------------------------------------------------------------------

  private async callEndpoint<TInput, TRaw, TOut = TRaw>(options: {
    readonly method: HttpMethod;
    readonly input: unknown;
    readonly inputSchema: z.ZodType<TInput, z.ZodTypeDef, unknown>;
    readonly invalidInputMessage: string;
    readonly buildRequest: (parsed: TInput) => {
      readonly path: string;
      readonly body?: unknown;
      readonly timeoutMs?: number;
    };
    readonly responseSchema: z.ZodType<TRaw, z.ZodTypeDef, unknown>;
    readonly onSuccess?: (data: TRaw, parsedInput: TInput) => void;
    readonly mapData?: (data: TRaw) => TOut;
    readonly signal?: AbortSignal;
  }): Promise<LocalImResult<TOut>> {
    const parsed = options.inputSchema.safeParse(options.input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? options.invalidInputMessage,
        statusCode: 400,
      };
    }
    const req = options.buildRequest(parsed.data);
    const res = await this.transport.requestJson(
      options.method,
      req.path,
      options.responseSchema,
      req.body,
      req.timeoutMs,
      options.signal,
    );
    if (!res.ok) {
      return res;
    }
    options.onSuccess?.(res.data, parsed.data);
    const mapped = options.mapData ? options.mapData(res.data) : (res.data as unknown as TOut);
    return { ok: true, ...mapped };
  }

  private handleSseFrame(eventName: string, dataText: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(dataText);
    } catch {
      return;
    }

    if (eventName === 'im_ready') {
      const rec =
        typeof parsedJson === 'object' && parsedJson !== null
          ? (parsedJson as Record<string, unknown>)
          : {};
      const latestPts =
        typeof rec.latestPts === 'number' && Number.isFinite(rec.latestPts) && rec.latestPts >= 0
          ? Math.floor(rec.latestPts)
          : this.status.latestPts;
      this.sse.resetBackoff();
      this.updateStatus({
        connected: true,
        enabled: true,
        latestPts,
        error: null,
        errorCode: null,
      });
      this.emitEvent({ type: 'im_ready', latestPts });
      void this.refreshStatus().catch(() => undefined);
      if (!this.notifications.hasCachedChats()) {
        void this.listChats('all').catch(() => undefined);
      }
      return;
    }

    if (eventName === 'im_pts') {
      const parsed = LocalImPtsEventSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      const ptsEvent = parsed.data;
      if (ptsEvent.pts > this.status.latestPts) {
        this.status = { ...this.status, latestPts: ptsEvent.pts };
      }
      this.notifications.updateFromPtsEvent(ptsEvent);
      this.emitEvent({ type: 'im_pts', event: ptsEvent });
      if (this.onNotification) {
        const notice = this.notifications.evaluatePtsEvent(ptsEvent);
        if (notice) {
          try {
            this.onNotification(notice);
          } catch {
            // Isolate notification listener failures
          }
        }
      }
      if (
        ptsEvent.eventType === 'message_created' ||
        ptsEvent.eventType === 'read_updated' ||
        ptsEvent.eventType === 'chat_deleted'
      ) {
        this.scheduleStatusRefresh();
      }
      return;
    }

    if (eventName === 'im_stream') {
      const parsed = LocalImStreamFrameSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      this.emitEvent({ type: 'im_stream', frame: parsed.data });
      return;
    }

    if (eventName === 'im_slack_bridge') {
      const parsed = LocalImSlackBridgeEventSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      this.emitEvent({ type: 'im_slack_bridge', event: parsed.data });
      if (this.onSlackBridgeEvent) {
        try {
          this.onSlackBridgeEvent(parsed.data);
        } catch {
          // Isolate Slack bridge listener failures
        }
      }
      return;
    }

    if (eventName === 'im_slack_inbox') {
      if (this.onSlackInboxEvent) {
        try {
          this.onSlackInboxEvent(parsedJson);
        } catch {
          // Isolate Slack inbox SSE listener failures
        }
      }
    }
  }

  private clearStatusRefreshTimer(): void {
    if (this.statusRefreshTimer !== null) {
      clearTimeout(this.statusRefreshTimer);
      this.statusRefreshTimer = null;
    }
  }

  private scheduleStatusRefresh(): void {
    if (this.disposed || !this.enabled || this.statusRefreshTimer !== null) {
      return;
    }
    const gen = this.generation;
    this.statusRefreshTimer = setTimeout(() => {
      this.statusRefreshTimer = null;
      if (gen !== this.generation || this.disposed || !this.enabled) {
        return;
      }
      void this.refreshStatus().catch(() => undefined);
    }, this.statusRefreshDebounceMs);
    this.statusRefreshTimer.unref();
  }

  private reloadToken(): Promise<void> {
    const task = async (): Promise<void> => {
      if (this.disposed) {
        return;
      }
      try {
        const loaded = await this.loadTokenFn();
        if (this.disposed) {
          return;
        }
        this.cachedToken = loaded && loaded.trim().length > 0 ? loaded.trim() : null;
      } catch {
        if (this.disposed) {
          return;
        }
        this.cachedToken = null;
      }
      this.tokenLoaded = true;
      this.status = {
        ...this.status,
        hasToken: this.cachedToken !== null,
      };
    };
    const next = this.tokenReloadQueue.then(task, task);
    this.tokenReloadQueue = next.catch(() => undefined);
    return next;
  }

  private emitEvent(event: LocalImPushEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Isolate listener errors
    }
  }

  private updateStatus(patch: Partial<LocalImStatus>): void {
    const prev = this.status;
    const next: LocalImStatus = { ...prev, ...patch };
    const changed =
      prev.connected !== next.connected ||
      prev.enabled !== next.enabled ||
      prev.url !== next.url ||
      prev.hasToken !== next.hasToken ||
      prev.version !== next.version ||
      prev.latestPts !== next.latestPts ||
      prev.unreadTotal !== next.unreadTotal ||
      prev.activeRunsCount !== next.activeRunsCount ||
      prev.error !== next.error ||
      prev.errorCode !== next.errorCode ||
      prev.defaultBackend !== next.defaultBackend ||
      prev.defaultModel !== next.defaultModel ||
      prev.defaultEffort !== next.defaultEffort ||
      JSON.stringify(prev.reactionEmojis ?? null) !== JSON.stringify(next.reactionEmojis ?? null);

    this.status = next;
    if (changed) {
      this.emitEvent({ type: 'im_status', status: { ...next } });
    }
  }
}
