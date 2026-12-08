import http, { type ClientRequest, type IncomingMessage } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import {
  DEFAULT_LOCAL_IM_URL,
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  LocalImActionPayloadSchema,
  LocalImActionResponseDataSchema,
  LocalImBackendSchema,
  LocalImChannelActionPayloadSchema,
  LocalImChannelActionResponseDataSchema,
  LocalImChannelFeedSchema,
  LocalImChatSchema,
  LocalImCreateChatDataSchema,
  LocalImCreateChatInputSchema,
  LocalImCreateTopicDataSchema,
  LocalImCreateTopicInputSchema,
  LocalImDeleteChatDataSchema,
  LocalImEffortSchema,
  LocalImFolderSchema,
  LocalImGetChannelFeedInputSchema,
  LocalImGetMessagesDataSchema,
  LocalImGetMessagesInputSchema,
  LocalImGetSessionDataSchema,
  LocalImGetSessionInputSchema,
  LocalImIdSchema,
  LocalImListChatsDataSchema,
  LocalImListTopicsDataSchema,
  LocalImMarkReadDataSchema,
  LocalImMarkReadInputSchema,
  LocalImMessageSchema,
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
  LocalImStreamFrameSchema,
  LocalImSyncResponseSchema,
  LocalImUploadAttachmentDataSchema,
  LocalImUploadAttachmentInputSchema,
  validateLocalImUrl,
  type LocalImActionInput,
  type LocalImActionResponseData,
  type LocalImChannelActionResponseData,
  type LocalImChannelFeed,
  type LocalImChat,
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
  type LocalImMarkReadData,
  type LocalImMarkReadInput,
  type LocalImMessage,
  type LocalImPatchChatData,
  type LocalImPatchChatInput,
  type LocalImPatchTopicData,
  type LocalImPatchTopicInput,
  type LocalImPtsEvent,
  type LocalImPushEvent,
  type LocalImResult,
  type LocalImRunChannelActionInput,
  type LocalImSaveDraftData,
  type LocalImSaveDraftInput,
  type LocalImSearchData,
  type LocalImSearchInput,
  type LocalImSendMessageData,
  type LocalImSendMessageInput,
  type LocalImStatus,
  type LocalImSyncResponse,
  type LocalImUploadAttachmentData,
  type LocalImUploadAttachmentInput,
} from '../../shared/local-im-types';

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 30_000;
const DEFAULT_CHANNEL_ACTION_TIMEOUT_MS = 90_000;
const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_SSE_INACTIVITY_TIMEOUT_MS = 45_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_JITTER_RATIO = 0.25;
const DEFAULT_STATUS_REFRESH_DEBOUNCE_MS = 300;
const MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_SSE_BUFFER_BYTES = 3 * 1024 * 1024;
const MAX_NOTIFIED_IDS = 200;

export const LOCAL_IM_MEDIA_PROTOCOL_SCHEME = 'spacefold-im-media';

const SAFE_MEDIA_ATTACHMENT_ID_RE = /^[a-zA-Z0-9._-]+$/;

const UNSAFE_INLINE_ATTACHMENT_MIMES = new Set([
  'text/html',
  'image/svg+xml',
  'application/xhtml+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'text/xml',
  'application/xml',
]);

export function isUnsafeInlineAttachmentMime(mimeType: string): boolean {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return UNSAFE_INLINE_ATTACHMENT_MIMES.has(base);
}

function isSafeMediaProtocolImageMime(baseMime: string): boolean {
  return (
    baseMime.startsWith('image/') &&
    !UNSAFE_INLINE_ATTACHMENT_MIMES.has(baseMime) &&
    !baseMime.includes('svg') &&
    !baseMime.includes('xml') &&
    !baseMime.includes('html')
  );
}

const UpstreamStatusResponseSchema = z.object({
  version: z.string().nullish(),
  latestPts: z.number().int().nonnegative().optional(),
  unreadTotal: z.number().int().nonnegative().optional(),
  activeRunsCount: z.number().int().nonnegative().optional(),
  defaultBackend: LocalImBackendSchema.nullish(),
  defaultModel: z.string().nullish(),
  defaultEffort: LocalImEffortSchema.nullish(),
});

export interface LocalImNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly chatId: string;
  readonly topicId?: string | null;
  readonly messageId?: string | null;
}

export type LocalImAttachmentDownloadResult =
  | {
      readonly ok: true;
      readonly bytes: Buffer;
      readonly mimeType: string;
      readonly name: string;
      readonly sizeBytes: number;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly statusCode?: number;
      readonly errorCode?: string;
    };

export type LocalImAttachmentStreamResult =
  | {
      readonly ok: true;
      readonly stream: IncomingMessage;
      readonly mimeType: string;
      readonly name: string;
      readonly contentLength?: number;
      readonly abort: () => void;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly statusCode?: number;
      readonly errorCode?: string;
    };

export interface LocalImBridgeServiceOptions {
  readonly enabled?: boolean;
  readonly url?: string;
  readonly loadToken: () => Promise<string | null>;
  readonly onEvent?: (event: LocalImPushEvent) => void;
  readonly onNotification?: (payload: LocalImNotificationPayload) => void;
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

interface ChatMetaEntry {
  title: string;
  mutedUntil: number | null;
  kind?: string;
}

interface ParsedLoopbackTarget {
  readonly normalizedOrigin: string;
  readonly connectHost: string;
  readonly hostHeader: string;
  readonly port: number;
}

function parseLoopbackTarget(rawUrl: string): { ok: true; target: ParsedLoopbackTarget } | { ok: false; message: string } {
  const checked = validateLocalImUrl(rawUrl);
  if (!checked.ok) {
    return checked;
  }
  const parsed = new URL(checked.normalizedUrl);
  const rawHostname = parsed.hostname.toLowerCase();
  const port = Number(parsed.port);
  // Pin `localhost` directly to IPv4 loopback literal 127.0.0.1 to eliminate DNS/hosts lookup risk
  // while preserving the requested Host header for upstream Host allowlist matching.
  const connectHost =
    rawHostname === 'localhost' ? '127.0.0.1' : rawHostname.replace(/^\[|\]$/g, '');
  const hostHeader = `${rawHostname}:${port}`;
  return {
    ok: true,
    target: {
      normalizedOrigin: checked.normalizedUrl,
      connectHost,
      hostHeader,
      port,
    },
  };
}

function extractFilenameFromDisposition(headerValue: string | undefined): string {
  if (!headerValue) {
    return 'attachment';
  }
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(headerValue);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1]).replace(/[/\\\0\r\n]/g, '_') || 'attachment';
    } catch {
      // Fallback below
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"\r\n]+)"/i.exec(headerValue);
  if (quotedMatch?.[1]) {
    return quotedMatch[1].replace(/[/\\\0\r\n]/g, '_') || 'attachment';
  }
  const plainMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(headerValue);
  if (plainMatch?.[1]) {
    return plainMatch[1].trim().replace(/[/\\\0\r\n]/g, '_') || 'attachment';
  }
  return 'attachment';
}

function extractErrorInfo(
  bodyText: string,
  statusCode: number,
): { readonly message: string; readonly errorCode?: string } {
  let errorCode: string | undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed === 'object' && parsed !== null) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.code === 'string' && rec.code.trim().length > 0) {
        errorCode = rec.code.trim();
      }
      if (typeof rec.message === 'string' && rec.message.trim().length > 0) {
        return { message: rec.message.trim(), ...(errorCode ? { errorCode } : {}) };
      }
      if (typeof rec.error === 'string' && rec.error.trim().length > 0) {
        return { message: rec.error.trim(), ...(errorCode ? { errorCode } : {}) };
      }
    }
  } catch {
    // Non-JSON error body
  }
  if (statusCode === 401 || statusCode === 403) {
    return {
      message: 'Agent IM 认证失败，请检查设置中的访问令牌（Token）',
      ...(errorCode ? { errorCode } : {}),
    };
  }
  if (statusCode === 404) {
    return {
      message: '请求的 Agent IM 资源不存在',
      ...(errorCode ? { errorCode } : {}),
    };
  }
  if (statusCode === 413) {
    return {
      message: '上传内容超过 16 MiB 大小限制',
      ...(errorCode ? { errorCode } : {}),
    };
  }
  return {
    message: `Agent IM 请求失败 (HTTP ${statusCode})`,
    ...(errorCode ? { errorCode } : {}),
  };
}

function compactPreview(text: string, maxLen = 140): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

/**
 * Main-process loopback bridge for `local-im-agent`.
 * Enforces strict loopback-only HTTP transport, Bearer token injection (with error redaction),
 * resilient SSE subscription with exponential backoff + jitter + powerMonitor resume self-heal,
 * and native notification filtering for non-muted assistant replies, approvals, and alerts.
 */
export class LocalImBridgeService {
  private readonly loadTokenFn: () => Promise<string | null>;
  private readonly onEvent?: (event: LocalImPushEvent) => void;
  private readonly onNotification?: (payload: LocalImNotificationPayload) => void;
  private readonly requestTimeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly sseConnectTimeoutMs: number;
  private readonly sseInactivityTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly jitterRatio: number;
  private readonly statusRefreshDebounceMs: number;
  private readonly now: () => number;
  private readonly random: () => number;

  private enabled: boolean;
  private url: string;
  private cachedToken: string | null = null;
  private tokenLoaded = false;
  private disposed = false;
  private started = false;
  private generation = 0;

  private sseRequest: ClientRequest | null = null;
  private sseResponse: IncomingMessage | null = null;
  private sseConnected = false;
  private sseConnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sseWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshInFlight: {
    readonly generation: number;
    readonly promise: Promise<LocalImStatus>;
  } | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private statusRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private readonly activeRequests = new Set<ClientRequest>();

  private readonly chatMetaCache = new Map<string, ChatMetaEntry>();
  private readonly notifiedMessageIds = new Set<string>();

  private status: LocalImStatus;

  constructor(options: LocalImBridgeServiceOptions) {
    this.loadTokenFn = options.loadToken;
    this.onEvent = options.onEvent;
    this.onNotification = options.onNotification;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    this.sseConnectTimeoutMs = options.sseConnectTimeoutMs ?? DEFAULT_SSE_CONNECT_TIMEOUT_MS;
    this.sseInactivityTimeoutMs =
      options.sseInactivityTimeoutMs ?? DEFAULT_SSE_INACTIVITY_TIMEOUT_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO;
    this.statusRefreshDebounceMs =
      options.statusRefreshDebounceMs ?? DEFAULT_STATUS_REFRESH_DEBOUNCE_MS;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());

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
  }

  getStatus(): LocalImStatus {
    return { ...this.status };
  }

  async start(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.started = true;
    await this.reloadToken();
    if (!this.enabled) {
      this.updateStatus({
        connected: false,
        enabled: false,
        error: null,
        errorCode: null,
      });
      return;
    }
    this.reconnectAttempt = 0;
    this.connectSse();
    void this.refreshStatus().catch(() => undefined);
  }

  stop(): void {
    this.started = false;
    this.generation += 1;
    this.refreshInFlight = null;
    this.clearReconnectTimer();
    this.clearStatusRefreshTimer();
    this.abortSse();
    this.abortActiveRequests();
    this.updateStatus({
      connected: false,
      enabled: this.enabled,
    });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.started = false;
    this.generation += 1;
    this.refreshInFlight = null;
    this.clearReconnectTimer();
    this.clearStatusRefreshTimer();
    this.abortSse();
    this.abortActiveRequests();
    this.chatMetaCache.clear();
    this.notifiedMessageIds.clear();
    this.cachedToken = null;
  }

  async reconnect(): Promise<LocalImStatus> {
    if (this.disposed) {
      return this.getStatus();
    }
    this.started = true;
    this.generation += 1;
    this.refreshInFlight = null;
    this.clearReconnectTimer();
    this.clearStatusRefreshTimer();
    this.abortSse();
    await this.reloadToken();
    if (!this.enabled) {
      this.updateStatus({
        connected: false,
        enabled: false,
        error: null,
        errorCode: null,
      });
      return this.getStatus();
    }
    this.reconnectAttempt = 0;
    this.connectSse();
    return this.refreshStatus();
  }

  handleSystemResume(): void {
    if (this.disposed || !this.started || !this.enabled) {
      return;
    }
    this.generation += 1;
    this.refreshInFlight = null;
    this.clearReconnectTimer();
    this.clearStatusRefreshTimer();
    this.abortSse();
    this.reconnectAttempt = 0;
    this.connectSse();
    void this.refreshStatus().catch(() => undefined);
  }

  async applyConfig(config: {
    readonly enabled?: boolean;
    readonly url?: string;
    readonly reloadToken?: boolean;
  }): Promise<LocalImResult<{ readonly status: LocalImStatus }>> {
    if (config.url !== undefined) {
      const checked = validateLocalImUrl(config.url);
      if (!checked.ok) {
        return { ok: false, message: checked.message, statusCode: 400 };
      }
      this.url = checked.normalizedUrl;
    }
    if (config.enabled !== undefined) {
      this.enabled = config.enabled;
    }
    if (config.reloadToken) {
      await this.reloadToken();
    }

    this.generation += 1;
    this.refreshInFlight = null;
    this.clearReconnectTimer();
    this.clearStatusRefreshTimer();
    this.abortSse();
    this.chatMetaCache.clear();

    if (!this.enabled) {
      this.updateStatus({
        connected: false,
        enabled: false,
        url: this.url,
        hasToken: this.cachedToken !== null,
        error: null,
        errorCode: null,
      });
      return { ok: true, status: this.getStatus() };
    }

    this.updateStatus({
      connected: false,
      enabled: true,
      url: this.url,
      hasToken: this.cachedToken !== null,
      error: null,
      errorCode: null,
    });

    if (!this.disposed && this.started) {
      this.reconnectAttempt = 0;
      this.connectSse();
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

      const res = await this.requestJson(
        'GET',
        '/api/im/v1/status',
        UpstreamStatusResponseSchema,
      );
      if (gen !== this.generation || this.disposed || !this.enabled) {
        return this.getStatus();
      }
      if (!res.ok) {
        // Never overwrite an active live SSE stream's connected state with a transient status-poll failure.
        if (this.sseConnected && this.sseResponse !== null && !this.sseResponse.destroyed) {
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
      const latestPts = raw.latestPts ?? this.status.latestPts;
      const unreadTotal = raw.unreadTotal ?? this.status.unreadTotal;
      const activeRunsCount = raw.activeRunsCount ?? this.status.activeRunsCount;

      this.updateStatus({
        connected: true,
        enabled: true,
        url: this.url,
        hasToken: this.cachedToken !== null,
        version: raw.version !== undefined ? raw.version : this.status.version,
        latestPts: Math.max(this.status.latestPts, latestPts),
        unreadTotal,
        activeRunsCount,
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

  async sync(sincePts: number): Promise<LocalImResult<LocalImSyncResponse>> {
    const safePts = Number.isInteger(sincePts) && sincePts >= 0 ? sincePts : 0;
    const res = await this.requestJson(
      'GET',
      `/api/im/v1/sync?sincePts=${safePts}`,
      LocalImSyncResponseSchema,
    );
    if (!res.ok) {
      return res;
    }
    if (res.data.latestPts > this.status.latestPts) {
      this.status = { ...this.status, latestPts: res.data.latestPts };
    }
    if (res.data.snapshot?.chats) {
      this.ingestChatListMetadata(res.data.snapshot.chats);
    }
    return { ok: true, ...res.data };
  }

  async listChats(folder: LocalImFolder = 'all'): Promise<LocalImResult<LocalImListChatsData>> {
    const parsedFolder = LocalImFolderSchema.safeParse(folder);
    if (!parsedFolder.success) {
      return { ok: false, message: '会话分组参数无效', statusCode: 400 };
    }
    const res = await this.requestJson(
      'GET',
      `/api/im/v1/chats?folder=${encodeURIComponent(parsedFolder.data)}`,
      LocalImListChatsDataSchema,
    );
    if (!res.ok) {
      return res;
    }
    this.ingestChatListMetadata(res.data.chats);
    return { ok: true, ...res.data };
  }

  async createChat(input: LocalImCreateChatInput): Promise<LocalImResult<LocalImCreateChatData>> {
    const parsed = LocalImCreateChatInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '创建会话参数无效',
        statusCode: 400,
      };
    }
    const res = await this.requestJson(
      'POST',
      '/api/im/v1/chats',
      LocalImCreateChatDataSchema,
      parsed.data,
    );
    if (!res.ok) {
      return res;
    }
    this.ingestChatMetadata(res.data.chat);
    return { ok: true, ...res.data };
  }

  async patchChat(input: LocalImPatchChatInput): Promise<LocalImResult<LocalImPatchChatData>> {
    const parsed = LocalImPatchChatInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '更新会话参数无效',
        statusCode: 400,
      };
    }
    const { chatId, ...body } = parsed.data;
    const res = await this.requestJson(
      'PATCH',
      `/api/im/v1/chats/${encodeURIComponent(chatId)}`,
      LocalImPatchChatDataSchema,
      body,
    );
    if (!res.ok) {
      return res;
    }
    this.ingestChatMetadata(res.data.chat);
    return { ok: true, ...res.data };
  }

  async deleteChat(chatId: string): Promise<LocalImResult<LocalImDeleteChatData>> {
    const parsedId = LocalImIdSchema.safeParse(chatId);
    if (!parsedId.success) {
      return { ok: false, message: '会话 ID 无效', statusCode: 400 };
    }
    const res = await this.requestJson(
      'DELETE',
      `/api/im/v1/chats/${encodeURIComponent(parsedId.data)}`,
      LocalImDeleteChatDataSchema,
    );
    if (!res.ok) {
      return res;
    }
    this.chatMetaCache.delete(parsedId.data);
    return { ok: true, pts: res.data.pts };
  }

  async listTopics(chatId: string): Promise<LocalImResult<LocalImListTopicsData>> {
    const parsedId = LocalImIdSchema.safeParse(chatId);
    if (!parsedId.success) {
      return { ok: false, message: '会话 ID 无效', statusCode: 400 };
    }
    const res = await this.requestJson(
      'GET',
      `/api/im/v1/chats/${encodeURIComponent(parsedId.data)}/topics`,
      LocalImListTopicsDataSchema,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  async createTopic(input: LocalImCreateTopicInput): Promise<LocalImResult<LocalImCreateTopicData>> {
    const parsed = LocalImCreateTopicInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '创建专题参数无效',
        statusCode: 400,
      };
    }
    const { chatId, ...body } = parsed.data;
    const res = await this.requestJson(
      'POST',
      `/api/im/v1/chats/${encodeURIComponent(chatId)}/topics`,
      LocalImCreateTopicDataSchema,
      body,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  async patchTopic(input: LocalImPatchTopicInput): Promise<LocalImResult<LocalImPatchTopicData>> {
    const parsed = LocalImPatchTopicInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '更新专题参数无效',
        statusCode: 400,
      };
    }
    const { chatId, topicId, ...body } = parsed.data;
    const res = await this.requestJson(
      'PATCH',
      `/api/im/v1/chats/${encodeURIComponent(chatId)}/topics/${encodeURIComponent(topicId)}`,
      LocalImPatchTopicDataSchema,
      body,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  async getSession(input: LocalImGetSessionInput): Promise<LocalImResult<LocalImGetSessionData>> {
    const parsed = LocalImGetSessionInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '查询会话状态参数无效',
        statusCode: 400,
      };
    }
    const qs = parsed.data.topicId ? `?topicId=${encodeURIComponent(parsed.data.topicId)}` : '';
    const res = await this.requestJson(
      'GET',
      `/api/im/v1/chats/${encodeURIComponent(parsed.data.chatId)}/session${qs}`,
      LocalImGetSessionDataSchema,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  async getMessages(input: LocalImGetMessagesInput): Promise<LocalImResult<LocalImGetMessagesData>> {
    const parsed = LocalImGetMessagesInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '加载消息参数无效',
        statusCode: 400,
      };
    }
    const params = new URLSearchParams();
    if (parsed.data.topicId) params.set('topicId', parsed.data.topicId);
    if (parsed.data.beforeSeq !== undefined) params.set('beforeSeq', String(parsed.data.beforeSeq));
    if (parsed.data.limit !== undefined) params.set('limit', String(parsed.data.limit));
    const qs = params.toString();
    const res = await this.requestJson(
      'GET',
      `/api/im/v1/chats/${encodeURIComponent(parsed.data.chatId)}/messages${qs ? `?${qs}` : ''}`,
      LocalImGetMessagesDataSchema,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  async sendMessage(input: LocalImSendMessageInput): Promise<LocalImResult<LocalImSendMessageData>> {
    const parsed = LocalImSendMessageInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '发送消息参数无效',
        statusCode: 400,
      };
    }
    const { chatId, ...body } = parsed.data;
    const res = await this.requestJson(
      'POST',
      `/api/im/v1/chats/${encodeURIComponent(chatId)}/messages`,
      LocalImSendMessageDataSchema,
      body,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  async sendAction(input: LocalImActionInput): Promise<LocalImResult<LocalImActionResponseData>> {
    const parsedChatId = LocalImIdSchema.safeParse(input.chatId);
    const parsedAction = LocalImActionPayloadSchema.safeParse(input.action);
    if (!parsedChatId.success || !parsedAction.success) {
      return {
        ok: false,
        message:
          (!parsedChatId.success ? parsedChatId.error.issues[0]?.message : undefined) ??
          (!parsedAction.success ? parsedAction.error.issues[0]?.message : undefined) ??
          '交互动作参数无效',
        statusCode: 400,
      };
    }
    const res = await this.requestJson(
      'POST',
      `/api/im/v1/chats/${encodeURIComponent(parsedChatId.data)}/actions`,
      LocalImActionResponseDataSchema,
      parsedAction.data,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  async markRead(input: LocalImMarkReadInput): Promise<LocalImResult<LocalImMarkReadData>> {
    const parsed = LocalImMarkReadInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '已读水位参数无效',
        statusCode: 400,
      };
    }
    const { chatId, ...body } = parsed.data;
    const res = await this.requestJson(
      'PUT',
      `/api/im/v1/chats/${encodeURIComponent(chatId)}/read`,
      LocalImMarkReadDataSchema,
      body,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  async saveDraft(input: LocalImSaveDraftInput): Promise<LocalImResult<LocalImSaveDraftData>> {
    const parsed = LocalImSaveDraftInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '草稿参数无效',
        statusCode: 400,
      };
    }
    const { chatId, ...body } = parsed.data;
    const res = await this.requestJson(
      'PUT',
      `/api/im/v1/chats/${encodeURIComponent(chatId)}/draft`,
      LocalImSaveDraftDataSchema,
      body,
    );
    return res.ok ? { ok: true, pts: res.data.pts } : res;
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
    return this.uploadAttachmentBuffer({
      name: parsed.data.name,
      mimeType: parsed.data.mimeType,
      buffer: decodedBytes,
    });
  }

  async uploadAttachmentBuffer(input: {
    readonly name: string;
    readonly mimeType: string;
    readonly buffer: Buffer;
  }): Promise<LocalImResult<LocalImUploadAttachmentData>> {
    const cleanName = input.name.trim();
    if (cleanName.length === 0 || cleanName.length > 256 || /[\0\r\n/\\]/.test(cleanName)) {
      return { ok: false, message: '附件文件名无效', statusCode: 400 };
    }
    if (input.buffer.length === 0) {
      return { ok: false, message: '附件内容不能为空', statusCode: 400 };
    }
    if (input.buffer.length > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
      return { ok: false, message: '附件大小超过 16 MiB 上限', statusCode: 413 };
    }
    const cleanMime =
      input.mimeType.trim().replace(/[\0\r\n]/g, '') || 'application/octet-stream';

    const raw = await this.requestRaw({
      method: 'POST',
      path: '/api/im/v1/attachments',
      headers: {
        'Content-Type': cleanMime,
        'X-Filename': encodeURIComponent(cleanName),
        Accept: 'application/json',
      },
      body: input.buffer,
      timeoutMs: this.uploadTimeoutMs,
      maxResponseBytes: MAX_JSON_RESPONSE_BYTES,
    });
    if (!raw.ok) {
      return raw;
    }
    try {
      const rawJson: unknown = JSON.parse(raw.bytes.toString('utf8'));
      const validated = LocalImUploadAttachmentDataSchema.safeParse(rawJson);
      if (!validated.success) {
        return { ok: false, message: 'Agent IM 返回了无效的附件响应', statusCode: 502 };
      }
      return { ok: true, ...validated.data };
    } catch {
      return { ok: false, message: '无法解析 Agent IM 附件响应', statusCode: 502 };
    }
  }

  async downloadAttachment(attachmentId: string): Promise<LocalImAttachmentDownloadResult> {
    const parsedId = LocalImIdSchema.safeParse(attachmentId);
    if (!parsedId.success) {
      return { ok: false, message: '附件 ID 无效', statusCode: 400 };
    }
    const raw = await this.requestRaw({
      method: 'GET',
      path: `/api/im/v1/attachments/${encodeURIComponent(parsedId.data)}`,
      headers: {
        Accept: '*/*',
      },
      timeoutMs: this.uploadTimeoutMs,
      maxResponseBytes: LOCAL_IM_MAX_ATTACHMENT_BYTES,
    });
    if (!raw.ok) {
      return raw;
    }
    const contentTypeHeader = raw.headers['content-type'];
    const mimeType =
      (typeof contentTypeHeader === 'string'
        ? contentTypeHeader.split(';')[0]?.trim()
        : undefined) || 'application/octet-stream';
    const disposition =
      typeof raw.headers['content-disposition'] === 'string'
        ? raw.headers['content-disposition']
        : undefined;
    const name = extractFilenameFromDisposition(disposition);

    return {
      ok: true,
      bytes: raw.bytes,
      mimeType,
      name,
      sizeBytes: raw.bytes.length,
    };
  }

  /**
   * Opens a streaming HTTP download for an attachment (or `?thumb=1` thumbnail) without buffering
   * the full payload in RAM. Caller MUST consume or call `abort()` on the returned stream.
   */
  async openAttachmentStream(
    attachmentId: string,
    options?: { readonly thumb?: boolean; readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult> {
    const parsedId = LocalImIdSchema.safeParse(attachmentId);
    if (!parsedId.success) {
      return { ok: false, message: '附件 ID 无效', statusCode: 400 };
    }
    if (!this.tokenLoaded) {
      await this.reloadToken();
    }
    if (!this.enabled) {
      return { ok: false, message: 'Agent IM 连接已在设置中停用', statusCode: 503 };
    }
    if (options?.signal?.aborted) {
      return { ok: false, message: '附件请求已取消', statusCode: 499 };
    }
    const parsedTarget = parseLoopbackTarget(this.url);
    if (!parsedTarget.ok) {
      return { ok: false, message: parsedTarget.message, statusCode: 400 };
    }

    const qs = options?.thumb ? '?thumb=1' : '';
    const path = `/api/im/v1/attachments/${encodeURIComponent(parsedId.data)}${qs}`;
    const reqHeaders: Record<string, string> = {
      Host: parsedTarget.target.hostHeader,
      Accept: '*/*',
    };
    if (this.cachedToken) {
      reqHeaders.Authorization = `Bearer ${this.cachedToken}`;
    }

    return new Promise<LocalImAttachmentStreamResult>((resolve) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let req: ClientRequest | null = null;
      let activeRes: IncomingMessage | null = null;

      const clearHeaderTimeout = (): void => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      };

      const cleanupTracking = (): void => {
        clearHeaderTimeout();
        if (options?.signal) {
          options.signal.removeEventListener('abort', onExternalAbort);
        }
        if (req) {
          this.activeRequests.delete(req);
        }
      };

      const abortStream = (): void => {
        cleanupTracking();
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy();
        }
        if (req && !req.destroyed) {
          req.destroy();
        }
      };

      const finish = (result: LocalImAttachmentStreamResult): void => {
        if (settled) return;
        settled = true;
        clearHeaderTimeout();
        if (!result.ok) {
          cleanupTracking();
        }
        resolve(result);
      };

      const onExternalAbort = (): void => {
        abortStream();
        finish({ ok: false, message: '附件请求已取消', statusCode: 499 });
      };

      if (options?.signal) {
        if (options.signal.aborted) {
          finish({ ok: false, message: '附件请求已取消', statusCode: 499 });
          return;
        }
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      req = http.request(
        {
          protocol: 'http:',
          hostname: parsedTarget.target.connectHost,
          port: parsedTarget.target.port,
          method: 'GET',
          path,
          headers: reqHeaders,
        },
        (res) => {
          activeRes = res;
          clearHeaderTimeout();

          // Always attach persistent error listener immediately ([node/stream-error-listener])
          res.on('error', (err: Error) => {
            if (!settled) {
              finish({
                ok: false,
                message: this.redactToken(err.message || '读取附件响应失败'),
                statusCode: 502,
              });
            }
          });

          const statusCode = res.statusCode ?? 0;
          if (statusCode < 200 || statusCode >= 300) {
            const errChunks: Buffer[] = [];
            let errLen = 0;
            res.on('data', (chunk: Buffer | string) => {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
              if (errLen < 4096) {
                errChunks.push(buf);
                errLen += buf.length;
              }
            });
            const settleErrorBody = (): void => {
              const errInfo = extractErrorInfo(
                Buffer.concat(errChunks).toString('utf8'),
                statusCode,
              );
              finish({
                ok: false,
                message: this.redactToken(errInfo.message),
                statusCode: statusCode || 502,
                ...(errInfo.errorCode ? { errorCode: this.redactToken(errInfo.errorCode) } : {}),
              });
            };
            res.once('end', settleErrorBody);
            res.once('close', settleErrorBody);
            return;
          }

          const rawLengthHeader = res.headers['content-length'];
          let contentLength: number | undefined;
          if (typeof rawLengthHeader === 'string' && /^\d+$/.test(rawLengthHeader.trim())) {
            const parsedLength = Number(rawLengthHeader.trim());
            if (Number.isSafeInteger(parsedLength) && parsedLength >= 0) {
              if (parsedLength > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
                abortStream();
                finish({
                  ok: false,
                  message: '附件大小超过 16 MiB 上限',
                  statusCode: 413,
                });
                return;
              }
              contentLength = parsedLength;
            }
          }

          const contentTypeHeader = res.headers['content-type'];
          const mimeType =
            (typeof contentTypeHeader === 'string'
              ? contentTypeHeader.split(';')[0]?.trim()
              : undefined) || 'application/octet-stream';
          const disposition =
            typeof res.headers['content-disposition'] === 'string'
              ? res.headers['content-disposition']
              : undefined;
          const name = extractFilenameFromDisposition(disposition);

          // Clean up activeRequests & abort listener when stream finishes or closes
          // (neither 'end' nor 'close' switches the Readable into flowing mode).
          res.once('end', cleanupTracking);
          res.once('close', cleanupTracking);
          res.setTimeout(this.uploadTimeoutMs, () => {
            abortStream();
          });

          finish({
            ok: true,
            stream: res,
            mimeType,
            name,
            ...(contentLength !== undefined ? { contentLength } : {}),
            abort: abortStream,
          });
        },
      );

      this.activeRequests.add(req);

      // Always attach error listener immediately ([node/stream-error-listener])
      req.on('error', (err: Error) => {
        finish({
          ok: false,
          message: this.redactToken(
            err.message && err.message.length > 0
              ? `连接 Agent IM 失败: ${err.message}`
              : '连接 Agent IM 失败',
          ),
          statusCode: 503,
        });
      });

      timeoutHandle = setTimeout(() => {
        abortStream();
        finish({
          ok: false,
          message: '连接 Agent IM 超时，请确认本地服务是否运行',
          statusCode: 504,
        });
      }, this.uploadTimeoutMs);
      timeoutHandle.unref();

      req.end();
    });
  }

  async search(input: LocalImSearchInput): Promise<LocalImResult<LocalImSearchData>> {
    const parsed = LocalImSearchInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '搜索参数无效',
        statusCode: 400,
      };
    }
    const params = new URLSearchParams();
    params.set('q', parsed.data.q);
    if (parsed.data.chatId) params.set('chatId', parsed.data.chatId);
    if (parsed.data.limit !== undefined) params.set('limit', String(parsed.data.limit));
    const res = await this.requestJson(
      'GET',
      `/api/im/v1/search?${params.toString()}`,
      LocalImSearchDataSchema,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  async getChannelFeed(
    input: LocalImGetChannelFeedInput,
  ): Promise<LocalImResult<{ readonly feed: LocalImChannelFeed }>> {
    const parsed = LocalImGetChannelFeedInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '频道参数无效',
        statusCode: 400,
      };
    }
    const qs = parsed.data.topicId ? `?topicId=${encodeURIComponent(parsed.data.topicId)}` : '';
    const res = await this.requestJson(
      'GET',
      `/api/im/v1/channels/${encodeURIComponent(parsed.data.channelId)}/feed${qs}`,
      LocalImChannelFeedSchema,
    );
    return res.ok ? { ok: true, feed: res.data } : res;
  }

  async runChannelAction(
    input: LocalImRunChannelActionInput,
  ): Promise<LocalImResult<LocalImChannelActionResponseData>> {
    const parsed = LocalImRunChannelActionInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '频道操作参数无效',
        statusCode: 400,
      };
    }
    const parsedPayload = LocalImChannelActionPayloadSchema.safeParse(parsed.data.action);
    if (!parsedPayload.success) {
      return {
        ok: false,
        message: parsedPayload.error.issues[0]?.message ?? '频道操作参数无效',
        statusCode: 400,
      };
    }
    const res = await this.requestJson(
      'POST',
      `/api/im/v1/channels/${encodeURIComponent(parsed.data.channelId)}/action`,
      LocalImChannelActionResponseDataSchema,
      parsedPayload.data,
      DEFAULT_CHANNEL_ACTION_TIMEOUT_MS,
    );
    return res.ok ? { ok: true, ...res.data } : res;
  }

  // -------------------------------------------------------------------------
  // SSE Long-Connection & Auto-Reconnect
  // -------------------------------------------------------------------------

  private connectSse(): void {
    if (this.disposed || !this.started || !this.enabled) {
      return;
    }
    this.clearReconnectTimer();
    this.abortSse();

    const parsedTarget = parseLoopbackTarget(this.url);
    if (!parsedTarget.ok) {
      this.updateStatus({
        connected: false,
        error: parsedTarget.message,
        errorCode: null,
      });
      return;
    }

    const gen = this.generation;
    let connectionClosed = false;
    const disconnectOnce = (errorMessage: string, errorCode: string | null = null): void => {
      if (connectionClosed || gen !== this.generation || this.disposed) {
        return;
      }
      connectionClosed = true;
      this.abortSse();
      this.handleSseDisconnected(errorMessage, errorCode);
    };

    const headers: Record<string, string> = {
      Host: parsedTarget.target.hostHeader,
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
    };
    if (this.cachedToken) {
      headers.Authorization = `Bearer ${this.cachedToken}`;
    }

    const req = http.request(
      {
        protocol: 'http:',
        hostname: parsedTarget.target.connectHost,
        port: parsedTarget.target.port,
        method: 'GET',
        path: '/api/im/v1/events',
        headers,
      },
      (res) => {
        this.clearSseConnectTimer();
        if (connectionClosed || gen !== this.generation || this.disposed) {
          res.resume();
          res.destroy();
          return;
        }
        this.sseResponse = res;

        // Always attach persistent error listener immediately ([node/stream-error-listener])
        res.on('error', (err: Error) => {
          disconnectOnce(this.redactToken(err.message || 'SSE 连接中断'));
        });

        const statusCode = res.statusCode ?? 0;
        if (statusCode !== 200) {
          const errChunks: Buffer[] = [];
          let errLen = 0;
          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            if (errLen < 4096) {
              errChunks.push(buf);
              errLen += buf.length;
            }
          });
          const finishErrorResponse = (): void => {
            const errInfo = extractErrorInfo(Buffer.concat(errChunks).toString('utf8'), statusCode);
            const msg = this.redactToken(errInfo.message);
            const code = errInfo.errorCode ? this.redactToken(errInfo.errorCode) : null;
            disconnectOnce(msg, code);
          };
          res.once('end', finishErrorResponse);
          res.once('close', finishErrorResponse);
          return;
        }

        // SSE stream established — start read-inactivity watchdog (reset on every chunk/keepalive)
        this.sseConnected = true;
        this.reconnectAttempt = 0;
        this.resetSseWatchdog(gen, () => {
          disconnectOnce('Agent IM 实时连接心跳超时，正在重连');
        });
        this.updateStatus({
          connected: true,
          enabled: true,
          error: null,
          errorCode: null,
        });

        const decoder = new StringDecoder('utf8');
        let lineBuffer = '';
        let currentEventName = '';
        let currentDataLines: string[] = [];
        let currentDataBytes = 0;

        const dispatchFrame = (): void => {
          if (currentDataLines.length === 0) {
            currentEventName = '';
            currentDataBytes = 0;
            return;
          }
          const eventName = currentEventName.trim() || 'message';
          const dataText = currentDataLines.join('\n');
          currentEventName = '';
          currentDataLines = [];
          currentDataBytes = 0;
          this.handleSseFrame(eventName, dataText);
        };

        const processLine = (rawLine: string): void => {
          const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          if (line.length === 0) {
            dispatchFrame();
            return;
          }
          if (line.startsWith(':')) {
            // Keepalive comment (watchdog already reset on chunk receipt)
            return;
          }
          const colonIdx = line.indexOf(':');
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
          let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
          if (value.startsWith(' ')) {
            value = value.slice(1);
          }
          if (field === 'event') {
            currentEventName = value;
          } else if (field === 'data') {
            currentDataBytes += Buffer.byteLength(value, 'utf8');
            if (currentDataBytes > MAX_SSE_BUFFER_BYTES) {
              // Drop oversized malformed event safely
              currentDataLines = [];
              currentDataBytes = 0;
              return;
            }
            currentDataLines.push(value);
          }
        };

        res.on('data', (chunk: Buffer | string) => {
          if (connectionClosed || gen !== this.generation || this.disposed) {
            return;
          }
          this.resetSseWatchdog(gen, () => {
            disconnectOnce('Agent IM 实时连接心跳超时，正在重连');
          });
          const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : chunk;
          lineBuffer += text;
          if (Buffer.byteLength(lineBuffer, 'utf8') > MAX_SSE_BUFFER_BYTES) {
            lineBuffer = '';
            currentEventName = '';
            currentDataLines = [];
            currentDataBytes = 0;
            return;
          }
          let newlineIdx = lineBuffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = lineBuffer.slice(0, newlineIdx);
            lineBuffer = lineBuffer.slice(newlineIdx + 1);
            processLine(line);
            newlineIdx = lineBuffer.indexOf('\n');
          }
        });

        res.on('end', () => {
          if (connectionClosed || gen !== this.generation || this.disposed) {
            return;
          }
          const tail = decoder.end();
          if (tail.length > 0) {
            lineBuffer += tail;
          }
          if (lineBuffer.length > 0) {
            processLine(lineBuffer);
            lineBuffer = '';
          }
          dispatchFrame();
          disconnectOnce('Agent IM 实时连接已断开，正在重连');
        });

        // Half-open / abrupt TCP teardown fallback when 'end' never fires
        res.on('close', () => {
          disconnectOnce('Agent IM 实时连接已断开，正在重连');
        });
      },
    );

    // Always attach error listener immediately ([node/stream-error-listener])
    req.on('error', (err: Error) => {
      const message = this.redactToken(
        err.message && err.message.length > 0
          ? `无法连接 Agent IM (${err.message})`
          : '无法连接本地 Agent IM 服务',
      );
      disconnectOnce(message);
    });

    this.sseRequest = req;
    this.sseConnectTimer = setTimeout(() => {
      this.sseConnectTimer = null;
      disconnectOnce('Agent IM 实时连接握手超时，正在重连');
    }, this.sseConnectTimeoutMs);
    this.sseConnectTimer.unref();
    req.end();
  }

  private clearSseConnectTimer(): void {
    if (this.sseConnectTimer !== null) {
      clearTimeout(this.sseConnectTimer);
      this.sseConnectTimer = null;
    }
  }

  private clearSseWatchdogTimer(): void {
    if (this.sseWatchdogTimer !== null) {
      clearTimeout(this.sseWatchdogTimer);
      this.sseWatchdogTimer = null;
    }
  }

  private resetSseWatchdog(gen: number, onTimeout: () => void): void {
    this.clearSseWatchdogTimer();
    this.sseWatchdogTimer = setTimeout(() => {
      this.sseWatchdogTimer = null;
      if (gen !== this.generation || this.disposed || !this.sseConnected) {
        return;
      }
      onTimeout();
    }, this.sseInactivityTimeoutMs);
    this.sseWatchdogTimer.unref();
  }

  private handleSseDisconnected(errorMessage: string, errorCode: string | null = null): void {
    this.sseConnected = false;
    this.sseRequest = null;
    this.sseResponse = null;
    if (this.disposed || !this.started || !this.enabled) {
      return;
    }
    this.updateStatus({
      connected: false,
      enabled: true,
      error: errorMessage,
      errorCode,
    });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.started || !this.enabled || this.reconnectTimer !== null) {
      return;
    }
    const exp = Math.min(this.reconnectAttempt, 10);
    const baseDelay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, exp));
    const jitterSpan = baseDelay * this.jitterRatio;
    const jitterOffset = (this.random() * 2 - 1) * jitterSpan;
    const delayMs = Math.max(100, Math.round(baseDelay + jitterOffset));
    this.reconnectAttempt += 1;

    const gen = this.generation;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (gen !== this.generation || this.disposed || !this.started || !this.enabled) {
        return;
      }
      this.connectSse();
      void this.refreshStatus().catch(() => undefined);
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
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

  private abortSse(): void {
    this.clearSseConnectTimer();
    this.clearSseWatchdogTimer();
    this.sseConnected = false;
    const res = this.sseResponse;
    this.sseResponse = null;
    if (res && !res.destroyed) {
      res.destroy();
    }
    const req = this.sseRequest;
    this.sseRequest = null;
    if (req && !req.destroyed) {
      req.destroy();
    }
  }

  private abortActiveRequests(): void {
    for (const req of Array.from(this.activeRequests)) {
      if (!req.destroyed) {
        req.destroy();
      }
    }
    this.activeRequests.clear();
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
      this.reconnectAttempt = 0;
      this.updateStatus({
        connected: true,
        enabled: true,
        latestPts: Math.max(this.status.latestPts, latestPts),
        error: null,
        errorCode: null,
      });
      this.emitEvent({ type: 'im_ready', latestPts });
      void this.refreshStatus().catch(() => undefined);
      if (this.chatMetaCache.size === 0) {
        void this.listChats('all').catch(() => undefined);
      }
      return;
    }

    if (eventName === 'im_pts') {
      const parsed = LocalImPtsEventSchema.safeParse(parsedJson);
      if (!parsed.success) {
        return;
      }
      const ptsEvent = parsed.data;
      if (ptsEvent.pts > this.status.latestPts) {
        this.status = { ...this.status, latestPts: ptsEvent.pts };
      }
      this.updateChatMetaFromPtsEvent(ptsEvent);
      this.emitEvent({ type: 'im_pts', event: ptsEvent });
      this.maybeNotifyFromPtsEvent(ptsEvent);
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
      if (!parsed.success) {
        return;
      }
      this.emitEvent({ type: 'im_stream', frame: parsed.data });
    }
  }

  // -------------------------------------------------------------------------
  // Notification Candidate Evaluation
  // -------------------------------------------------------------------------

  private ingestChatListMetadata(chats: readonly LocalImChat[]): void {
    for (const chat of chats) {
      this.ingestChatMetadata(chat);
    }
  }

  private ingestChatMetadata(chat: LocalImChat): void {
    this.chatMetaCache.set(chat.id, {
      title: chat.title,
      mutedUntil: chat.mutedUntil ?? null,
      kind: chat.kind,
    });
  }

  private updateChatMetaFromPtsEvent(event: LocalImPtsEvent): void {
    if (event.eventType === 'chat_deleted') {
      this.chatMetaCache.delete(event.chatId);
      return;
    }
    if (typeof event.payload !== 'object' || event.payload === null) {
      return;
    }
    const rec = event.payload as Record<string, unknown>;
    const chatCandidate = rec.chat ?? (event.eventType === 'chat_upserted' ? rec : null);
    if (chatCandidate) {
      const parsedChat = LocalImChatSchema.safeParse(chatCandidate);
      if (parsedChat.success) {
        this.ingestChatMetadata(parsedChat.data);
      }
    }
  }

  private isChatMuted(chatId: string, payload?: unknown): boolean {
    if (typeof payload === 'object' && payload !== null) {
      const rec = payload as Record<string, unknown>;
      if (typeof rec.mutedUntil === 'number' && rec.mutedUntil > this.now()) {
        return true;
      }
      if (typeof rec.chat === 'object' && rec.chat !== null) {
        const chatRec = rec.chat as Record<string, unknown>;
        if (typeof chatRec.mutedUntil === 'number' && chatRec.mutedUntil > this.now()) {
          return true;
        }
      }
    }
    const cached = this.chatMetaCache.get(chatId);
    if (cached && cached.mutedUntil !== null && cached.mutedUntil > this.now()) {
      return true;
    }
    return false;
  }

  private maybeNotifyFromPtsEvent(event: LocalImPtsEvent): void {
    if (!this.onNotification) {
      return;
    }
    // Engine emits canonical LocalImPtsEventType values; only message creation/updates can notify.
    if (event.eventType !== 'message_created' && event.eventType !== 'message_updated') {
      return;
    }

    if (this.isChatMuted(event.chatId, event.payload)) {
      return;
    }

    const payloadRec =
      typeof event.payload === 'object' && event.payload !== null
        ? (event.payload as Record<string, unknown>)
        : null;
    const rawMsg = payloadRec?.message ?? payloadRec;
    const parsedMsg = LocalImMessageSchema.safeParse(rawMsg);
    if (!parsedMsg.success) {
      return;
    }
    const message: LocalImMessage = parsedMsg.data;

    const isApprovalEvent =
      message.msgKind === 'approval' || message.card?.approval?.status === 'pending';
    const isAlertEvent =
      message.msgKind === 'alert' ||
      (event.chatId === 'channel:alerts' && message.senderRole !== 'user');

    if (message.senderRole === 'user') {
      return;
    }
    if (
      !isApprovalEvent &&
      !isAlertEvent &&
      (message.status === 'streaming' || message.status === 'sending')
    ) {
      return;
    }
    // Don't re-notify an already resolved approval
    if (
      message.msgKind === 'approval' &&
      message.card?.approval &&
      message.card.approval.status !== 'pending'
    ) {
      return;
    }
    if (this.notifiedMessageIds.has(message.id)) {
      return;
    }
    this.rememberNotifiedId(message.id);

    const cachedMeta = this.chatMetaCache.get(event.chatId);
    const payloadChatTitle =
      payloadRec &&
      typeof payloadRec.chat === 'object' &&
      payloadRec.chat !== null &&
      typeof (payloadRec.chat as Record<string, unknown>).title === 'string'
        ? ((payloadRec.chat as Record<string, unknown>).title as string)
        : undefined;
    const chatTitle = payloadChatTitle || cachedMeta?.title || message?.senderName || 'Agent IM';

    let title: string;
    let body: string;
    const rawPreview =
      (message?.textMd ? compactPreview(message.textMd) : '') ||
      (typeof payloadRec?.preview === 'string' ? compactPreview(payloadRec.preview) : '');

    if (isApprovalEvent) {
      title = `需要审批 · ${chatTitle}`;
      body = rawPreview || 'Agent 请求执行需要审批的操作，点击查看并处理';
    } else if (isAlertEvent) {
      title = `系统告警 · ${chatTitle}`;
      body = rawPreview || '收到新的系统告警消息';
    } else {
      title = chatTitle;
      body = rawPreview || '收到新的助手回复';
    }

    try {
      this.onNotification({
        title,
        body,
        chatId: event.chatId,
        topicId: event.topicId ?? message?.topicId ?? null,
        messageId: message?.id ?? null,
      });
    } catch {
      // Isolate notification listener failures
    }
  }

  private rememberNotifiedId(messageId: string): void {
    this.notifiedMessageIds.add(messageId);
    if (this.notifiedMessageIds.size > MAX_NOTIFIED_IDS) {
      const oldest = this.notifiedMessageIds.values().next().value;
      if (oldest !== undefined) {
        this.notifiedMessageIds.delete(oldest);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Low-level Loopback HTTP Helpers
  // -------------------------------------------------------------------------

  private async reloadToken(): Promise<void> {
    try {
      const loaded = await this.loadTokenFn();
      this.cachedToken = loaded && loaded.trim().length > 0 ? loaded.trim() : null;
    } catch {
      this.cachedToken = null;
    }
    this.tokenLoaded = true;
    this.status = {
      ...this.status,
      hasToken: this.cachedToken !== null,
    };
  }

  private redactToken(text: string): string {
    if (!this.cachedToken || this.cachedToken.length < 4) {
      return text;
    }
    return text.split(this.cachedToken).join('[REDACTED]');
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
    const next: LocalImStatus = {
      ...prev,
      ...patch,
    };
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
      prev.defaultEffort !== next.defaultEffort;

    this.status = next;
    if (changed) {
      this.emitEvent({ type: 'im_status', status: { ...next } });
    }
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    body?: unknown,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<
    | { ok: true; data: T }
    | { ok: false; message: string; statusCode?: number; errorCode?: string }
  > {
    const bodyBuffer =
      body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (bodyBuffer !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    const raw = await this.requestRaw({
      method,
      path,
      headers,
      body: bodyBuffer,
      timeoutMs,
      maxResponseBytes: MAX_JSON_RESPONSE_BYTES,
    });
    if (!raw.ok) {
      return raw;
    }
    let rawJson: unknown;
    try {
      const text = raw.bytes.toString('utf8').trim();
      rawJson = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      return { ok: false, message: 'Agent IM 返回了无效的 JSON 响应', statusCode: 502 };
    }
    const parsed = schema.safeParse(rawJson);
    if (!parsed.success) {
      return {
        ok: false,
        message: 'Agent IM 响应结构校验失败，请确认服务端版本一致',
        statusCode: 502,
      };
    }
    return { ok: true, data: parsed.data };
  }

  private async requestRaw(options: {
    readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body?: Buffer;
    readonly timeoutMs: number;
    readonly maxResponseBytes: number;
  }): Promise<
    | { ok: true; bytes: Buffer; headers: http.IncomingHttpHeaders; statusCode: number }
    | { ok: false; message: string; statusCode?: number; errorCode?: string }
  > {
    if (!this.tokenLoaded) {
      await this.reloadToken();
    }
    if (!this.enabled) {
      return { ok: false, message: 'Agent IM 连接已在设置中停用', statusCode: 503 };
    }
    const parsedTarget = parseLoopbackTarget(this.url);
    if (!parsedTarget.ok) {
      return { ok: false, message: parsedTarget.message, statusCode: 400 };
    }
    if (!options.path.startsWith('/api/im/v1/')) {
      return { ok: false, message: '非法的 Agent IM 请求路径', statusCode: 400 };
    }

    const reqHeaders: Record<string, string | number> = {
      Host: parsedTarget.target.hostHeader,
      ...options.headers,
    };
    if (this.cachedToken) {
      reqHeaders.Authorization = `Bearer ${this.cachedToken}`;
    }
    if (options.body !== undefined) {
      reqHeaders['Content-Length'] = options.body.length;
    }

    return new Promise((resolve) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let req: ClientRequest | null = null;

      const finish = (
        result:
          | { ok: true; bytes: Buffer; headers: http.IncomingHttpHeaders; statusCode: number }
          | { ok: false; message: string; statusCode?: number; errorCode?: string },
      ): void => {
        if (settled) return;
        settled = true;
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (req) {
          this.activeRequests.delete(req);
        }
        resolve(result);
      };

      req = http.request(
        {
          protocol: 'http:',
          hostname: parsedTarget.target.connectHost,
          port: parsedTarget.target.port,
          method: options.method,
          path: options.path,
          headers: reqHeaders,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('error', (err: Error) => {
            finish({
              ok: false,
              message: this.redactToken(err.message || '读取 Agent IM 响应失败'),
              statusCode: 502,
            });
          });

          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            totalBytes += buf.length;
            if (totalBytes > options.maxResponseBytes) {
              res.destroy();
              finish({
                ok: false,
                message: 'Agent IM 响应体积超出上限',
                statusCode: 413,
              });
              return;
            }
            chunks.push(buf);
          });

          res.on('end', () => {
            if (req && !req.writableFinished && !req.destroyed) {
              req.destroy();
            }
            const statusCode = res.statusCode ?? 0;
            const bodyBuf = Buffer.concat(chunks);
            if (statusCode >= 200 && statusCode < 300) {
              finish({
                ok: true,
                bytes: bodyBuf,
                headers: res.headers,
                statusCode,
              });
              return;
            }
            const errInfo = extractErrorInfo(bodyBuf.toString('utf8'), statusCode);
            const errMsg = this.redactToken(errInfo.message);
            finish({
              ok: false,
              message: errMsg,
              statusCode: statusCode || 502,
              ...(errInfo.errorCode ? { errorCode: this.redactToken(errInfo.errorCode) } : {}),
            });
          });
        },
      );

      this.activeRequests.add(req);

      // Always attach error listener immediately ([node/stream-error-listener])
      req.on('error', (err: Error) => {
        finish({
          ok: false,
          message: this.redactToken(
            err.message && err.message.length > 0
              ? `连接 Agent IM 失败: ${err.message}`
              : '连接 Agent IM 失败',
          ),
          statusCode: 503,
        });
      });

      timeoutHandle = setTimeout(() => {
        if (req && !req.destroyed) {
          req.destroy();
        }
        finish({
          ok: false,
          message: '连接 Agent IM 超时，请确认本地服务是否运行',
          statusCode: 504,
        });
      }, options.timeoutMs);
      timeoutHandle.unref();

      if (options.body !== undefined && options.body.length > 0) {
        req.write(options.body);
      }
      req.end();
    });
  }
}

/**
 * Creates the Electron `protocol.handle('spacefold-im-media', ...)` handler.
 * Accepts ONLY `GET spacefold-im-media://attachment/<id>` and `...?thumb=1`,
 * streaming directly from the authenticated loopback `LocalImBridgeService` without
 * ever exposing Bearer tokens to the Renderer or buffering full images in RAM.
 */
export function createLocalImMediaProtocolHandler(
  getBridge: () => LocalImBridgeService | null,
): (request: Request) => Promise<Response> {
  const emptyErrorResponse = (status: number): Response =>
    new Response(null, {
      status,
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });

  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== 'GET') {
      return emptyErrorResponse(405);
    }

    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return emptyErrorResponse(400);
    }

    if (
      parsed.protocol !== `${LOCAL_IM_MEDIA_PROTOCOL_SCHEME}:` ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.port !== '' ||
      parsed.hash !== ''
    ) {
      return emptyErrorResponse(400);
    }

    if (parsed.hostname.toLowerCase() !== 'attachment') {
      return emptyErrorResponse(403);
    }

    const segmentMatch = /^\/([^/]+)$/.exec(parsed.pathname);
    if (!segmentMatch?.[1]) {
      return emptyErrorResponse(400);
    }

    let attachmentId: string;
    try {
      attachmentId = decodeURIComponent(segmentMatch[1]);
    } catch {
      return emptyErrorResponse(400);
    }

    if (
      attachmentId.length === 0 ||
      attachmentId.length > 128 ||
      attachmentId === '.' ||
      attachmentId === '..' ||
      attachmentId.includes('..') ||
      !SAFE_MEDIA_ATTACHMENT_ID_RE.test(attachmentId)
    ) {
      return emptyErrorResponse(400);
    }

    let thumb = false;
    for (const [key, value] of parsed.searchParams.entries()) {
      if (key === 'thumb' && (value === '1' || value === '0')) {
        thumb = value === '1';
      } else {
        return emptyErrorResponse(400);
      }
    }

    const bridge = getBridge();
    if (!bridge) {
      return emptyErrorResponse(503);
    }

    const opened = await bridge.openAttachmentStream(attachmentId, {
      thumb,
      signal: request.signal,
    });
    if (!opened.ok) {
      const status =
        opened.statusCode && opened.statusCode >= 400 && opened.statusCode <= 599
          ? opened.statusCode
          : 502;
      return emptyErrorResponse(status);
    }

    const baseMime = opened.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!isSafeMediaProtocolImageMime(baseMime)) {
      opened.abort();
      return emptyErrorResponse(415);
    }

    let closed = false;
    let totalBytes = 0;
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        opened.stream.on('data', (chunk: Buffer | string) => {
          if (closed) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          totalBytes += buf.length;
          if (totalBytes > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
            closed = true;
            opened.abort();
            try {
              controller.error(new Error('Attachment exceeded 16 MiB limit'));
            } catch {
              // Already closed/errored
            }
            return;
          }
          try {
            controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
            if ((controller.desiredSize ?? 1) <= 0) {
              opened.stream.pause();
            }
          } catch {
            closed = true;
            opened.abort();
          }
        });

        opened.stream.once('end', () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // Already closed/errored
          }
        });

        opened.stream.once('error', (err: Error) => {
          if (closed) return;
          closed = true;
          try {
            controller.error(err);
          } catch {
            // Already closed/errored
          }
        });

        opened.stream.once('close', () => {
          if (closed) return;
          closed = true;
          try {
            controller.error(new Error('Upstream attachment stream closed prematurely'));
          } catch {
            // Already closed/errored
          }
        });
      },
      pull() {
        if (!closed && opened.stream.isPaused()) {
          opened.stream.resume();
        }
      },
      cancel() {
        closed = true;
        opened.abort();
      },
    });

    const headers: Record<string, string> = {
      'Content-Type': baseMime,
      'Content-Security-Policy': 'sandbox',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    };
    if (opened.contentLength !== undefined) {
      headers['Content-Length'] = String(opened.contentLength);
    }

    return new Response(webStream, {
      status: 200,
      headers,
    });
  };
}
