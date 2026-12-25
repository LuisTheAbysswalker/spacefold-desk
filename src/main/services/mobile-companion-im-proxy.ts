import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  LocalImActionPayloadSchema,
  LocalImChannelActionPayloadSchema,
  LocalImCreateChatInputSchema,
  LocalImCreateTopicBodySchema,
  LocalImFolderSchema,
  LocalImIdSchema,
  LocalImManagedChannelIdSchema,
  LocalImMarkAllReadInputSchema,
  LocalImMarkReadBodySchema,
  LocalImPatchChatBodySchema,
  LocalImPatchTopicBodySchema,
  LocalImSaveDraftBodySchema,
  LocalImSendMessageBodySchema,
  LocalImSlackHandoffInputSchema,
  LocalImUploadAttachmentInputSchema,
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
  type LocalImSlackHandoffData,
  type LocalImSlackHandoffInput,
  type LocalImStatus,
  type LocalImSyncResponse,
  type LocalImUploadAttachmentData,
  type LocalImUploadAttachmentInput,
} from '../../shared/types';
import {
  isUnsafeInlineAttachmentMime,
  type LocalImAttachmentDownloadResult,
  type LocalImAttachmentStreamResult,
} from './local-im-bridge';
import { buildContentDisposition } from './mobile-drop-store';

export interface LocalImBridgeLike {
  refreshStatus(): Promise<LocalImStatus>;
  sync(
    sincePts: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImSyncResponse>>;
  listChats(
    folder?: LocalImFolder,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImListChatsData>>;
  createChat(input: LocalImCreateChatInput): Promise<LocalImResult<LocalImCreateChatData>>;
  patchChat(input: LocalImPatchChatInput): Promise<LocalImResult<LocalImPatchChatData>>;
  deleteChat(chatId: string): Promise<LocalImResult<LocalImDeleteChatData>>;
  listTopics(chatId: string): Promise<LocalImResult<LocalImListTopicsData>>;
  createTopic(input: LocalImCreateTopicInput): Promise<LocalImResult<LocalImCreateTopicData>>;
  patchTopic(input: LocalImPatchTopicInput): Promise<LocalImResult<LocalImPatchTopicData>>;
  getSession(input: LocalImGetSessionInput): Promise<LocalImResult<LocalImGetSessionData>>;
  getMessages(
    input: LocalImGetMessagesInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImGetMessagesData>>;
  sendMessage(
    input: LocalImSendMessageInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImSendMessageData>>;
  sendAction(
    input: LocalImActionInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImActionResponseData>>;
  markRead(input: LocalImMarkReadInput): Promise<LocalImResult<LocalImMarkReadData>>;
  markAllRead?(
    input?: LocalImMarkAllReadInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImMarkAllReadData>>;
  saveDraft(input: LocalImSaveDraftInput): Promise<LocalImResult<LocalImSaveDraftData>>;
  uploadAttachment(
    input: LocalImUploadAttachmentInput,
  ): Promise<LocalImResult<LocalImUploadAttachmentData>>;
  uploadAttachmentBuffer(input: {
    readonly name: string;
    readonly mimeType: string;
    readonly buffer: Buffer;
    readonly signal?: AbortSignal;
  }): Promise<LocalImResult<LocalImUploadAttachmentData>>;
  downloadAttachment(attachmentId: string): Promise<LocalImAttachmentDownloadResult>;
  openAttachmentStream(
    attachmentId: string,
    options?: { readonly thumb?: boolean; readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult>;
  openIntelCoverStream?(
    topicId: string,
    itemHash: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult>;
  search(
    input: LocalImSearchInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImSearchData>>;
  getChannelFeed(
    input: LocalImGetChannelFeedInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<{ readonly feed: LocalImChannelFeed }>>;
  runChannelAction(
    input: LocalImRunChannelActionInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImChannelActionResponseData>>;
  handoffSlackTodo?(
    input: LocalImSlackHandoffInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImSlackHandoffData>>;
  getManagedSlackChannels?(
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImResult<LocalImManagedSlackChannelsData>>;
}

export interface MobileCompanionImProxyDeps {
  readonly getBridge: () => LocalImBridgeLike | null;
  readonly sendJson: (res: ServerResponse, statusCode: number, body: unknown) => void;
  readonly decodeRouteSegment: (raw: string) => string | null;
  readonly parseNonNegativeIntQuery: (raw: string | null) => number | null | 'invalid';
  readonly readJsonBodyOrRespond: (
    req: IncomingMessage,
    res: ServerResponse,
    allowEmpty: boolean,
    maxBytes?: number,
  ) => Promise<unknown>;
  readonly readRawBodyWithLimit: (
    req: IncomingMessage,
    maxBytes: number,
    tooLargeMessage: string,
  ) => Promise<Buffer>;
  readonly isPayloadTooLargeError: (err: unknown) => boolean;
}

const UPSTREAM_AUTH_FAILED_BODY = {
  ok: false,
  error: 'im_upstream_auth_failed',
  message: '本机 Agent IM 令牌认证失败，请在 Mac 端设置检查 Agent IM 访问令牌',
} as const;

const MAX_SLACK_BRIDGE_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB — matches local-im-agent Slack assist/handoff cap

function normalizeHeaderMime(rawHeader: string | string[] | undefined): string {
  const first = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!first) return '';
  return first.split(';')[0]?.trim().toLowerCase() ?? '';
}

function firstHeaderString(rawHeader: string | string[] | undefined): string | undefined {
  if (typeof rawHeader === 'string') return rawHeader;
  if (Array.isArray(rawHeader) && typeof rawHeader[0] === 'string') return rawHeader[0];
  return undefined;
}

/**
 * Formats allowlisted Agent IM push events (`im_pts`, `im_stream`, `im_status`) for
 * multiplexing onto `/api/v1/bridge/events` SSE clients. Returns `null` for desktop-only events.
 */
export function formatImSseEventPayload(event: LocalImPushEvent): string | null {
  if (
    event.type !== 'im_pts' &&
    event.type !== 'im_stream' &&
    event.type !== 'im_status' &&
    event.type !== 'im_slack_bridge'
  ) {
    return null;
  }
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Isolates upstream Agent IM auth errors (401/403 -> 502 `im_upstream_auth_failed`)
 * so mobile clients never misinterpret an upstream token mismatch as companion device revocation.
 * See `[companion/proxy-upstream-401-isolation]`.
 */
function sendLocalImResult<T extends object>(
  sendJson: MobileCompanionImProxyDeps['sendJson'],
  res: ServerResponse,
  result: LocalImResult<T>,
): void {
  if (result.ok) {
    sendJson(res, 200, result);
    return;
  }
  if (result.statusCode === 401 || result.statusCode === 403) {
    sendJson(res, 502, UPSTREAM_AUTH_FAILED_BODY);
    return;
  }
  const status =
    result.statusCode && result.statusCode >= 400 && result.statusCode <= 599
      ? result.statusCode
      : 502;
  sendJson(res, status, {
    ok: false,
    error: 'im_bridge_error',
    ...(result.errorCode ? { code: result.errorCode } : {}),
    message: result.message,
  });
}

function parseOptionalImIdQuery(
  raw: string | null,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
  if (raw === null || raw.trim().length === 0) {
    return { ok: true, value: undefined };
  }
  const parsed = LocalImIdSchema.safeParse(raw);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
}

/**
 * Allowlisted `/api/v1/im/*` proxy router for MobileCompanionServer.
 * Returns `true` when the request path + method was handled, or `false` to fall through to 404.
 */
export async function handleMobileCompanionImRequest(
  deps: MobileCompanionImProxyDeps,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  parsedUrl: URL,
): Promise<boolean> {
  const { sendJson } = deps;

  const requestAbort = new AbortController();
  const handleClientClose = (): void => {
    if (!res.writableFinished) {
      requestAbort.abort();
    }
  };
  res.once('close', handleClientClose);
  const { signal } = requestAbort;

  try {
    return await handleMobileCompanionImRequestInner(
      deps,
      req,
      res,
      method,
      pathname,
      parsedUrl,
      sendJson,
      signal,
    );
  } finally {
    res.off('close', handleClientClose);
  }
}

async function handleMobileCompanionImRequestInner(
  deps: MobileCompanionImProxyDeps,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  parsedUrl: URL,
  sendJson: MobileCompanionImProxyDeps['sendJson'],
  signal: AbortSignal,
): Promise<boolean> {

  const requireBridgeOr503 = (): LocalImBridgeLike | null => {
    const bridge = deps.getBridge();
    if (!bridge) {
      req.resume();
      sendJson(res, 503, {
        ok: false,
        error: 'im_unavailable',
        message: 'Agent IM 桥接服务未启用',
      });
      return null;
    }
    return bridge;
  };

  const decodeImId = (rawSegment: string): string | null => {
    const decoded = deps.decodeRouteSegment(rawSegment);
    if (!decoded) return null;
    const checked = LocalImIdSchema.safeParse(decoded);
    return checked.success ? checked.data : null;
  };

  const replyIm = <T extends object>(result: LocalImResult<T>): void => {
    sendLocalImResult(sendJson, res, result);
  };

  // GET /api/v1/im/status
  if (pathname === '/api/v1/im/status' && method === 'GET') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const status = await active.refreshStatus();
    sendJson(res, 200, { ok: true, ...status });
    return true;
  }

  // GET /api/v1/im/sync?sincePts=<n>
  if (pathname === '/api/v1/im/sync' && method === 'GET') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const parsedPts = deps.parseNonNegativeIntQuery(parsedUrl.searchParams.get('sincePts'));
    if (parsedPts === 'invalid') {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: 'sincePts 参数无效',
      });
      return true;
    }
    replyIm(await active.sync(parsedPts ?? 0, { signal }));
    return true;
  }

  // GET /api/v1/im/chats?folder=<all|chats|topics|channels>
  if (pathname === '/api/v1/im/chats' && method === 'GET') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const folderRaw = parsedUrl.searchParams.get('folder') ?? 'all';
    const parsedFolder = LocalImFolderSchema.safeParse(folderRaw);
    if (!parsedFolder.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: 'folder 参数仅支持 all、chats、topics 或 channels',
      });
      return true;
    }
    replyIm(await active.listChats(parsedFolder.data, { signal }));
    return true;
  }

  // POST /api/v1/im/read-all
  if (pathname === '/api/v1/im/read-all' && method === 'POST') {
    const active = requireBridgeOr503();
    if (!active) return true;
    if (typeof active.markAllRead !== 'function') {
      req.resume();
      sendJson(res, 501, {
        ok: false,
        error: 'im_not_supported',
        message: '当前桥接实例不支持全部已读操作',
      });
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, true);
    if (body === undefined) return true;
    const parsed = LocalImMarkAllReadInputSchema.safeParse(body ?? {});
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `全部已读参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.markAllRead(parsed.data, { signal }));
    return true;
  }

  // POST /api/v1/im/chats
  if (pathname === '/api/v1/im/chats' && method === 'POST') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = LocalImCreateChatInputSchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `创建会话参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.createChat(parsed.data));
    return true;
  }

  // PATCH|DELETE /api/v1/im/chats/:chatId
  const chatMatch = /^\/api\/v1\/im\/chats\/([^/]+)$/.exec(pathname);
  if (chatMatch && (method === 'PATCH' || method === 'DELETE')) {
    const active = requireBridgeOr503();
    if (!active) return true;
    const chatId = decodeImId(chatMatch[1] ?? '');
    if (!chatId) {
      req.resume();
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_chat_id',
        message: '会话 ID 无效',
      });
      return true;
    }
    if (method === 'DELETE') {
      req.resume();
      replyIm(await active.deleteChat(chatId));
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = LocalImPatchChatBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `更新会话参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.patchChat({ chatId, ...parsed.data }));
    return true;
  }

  // GET|POST /api/v1/im/chats/:chatId/topics
  const topicsMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/topics$/.exec(pathname);
  if (topicsMatch && (method === 'GET' || method === 'POST')) {
    const active = requireBridgeOr503();
    if (!active) return true;
    const chatId = decodeImId(topicsMatch[1] ?? '');
    if (!chatId) {
      req.resume();
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_chat_id',
        message: '会话 ID 无效',
      });
      return true;
    }
    if (method === 'GET') {
      replyIm(await active.listTopics(chatId));
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = LocalImCreateTopicBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `创建专题参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.createTopic({ chatId, ...parsed.data }));
    return true;
  }

  // PATCH /api/v1/im/chats/:chatId/topics/:topicId
  const topicPatchMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/topics\/([^/]+)$/.exec(pathname);
  if (topicPatchMatch && method === 'PATCH') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const chatId = decodeImId(topicPatchMatch[1] ?? '');
    const topicId = decodeImId(topicPatchMatch[2] ?? '');
    if (!chatId || !topicId) {
      req.resume();
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '会话或专题 ID 无效',
      });
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = LocalImPatchTopicBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `更新专题参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.patchTopic({ chatId, topicId, ...parsed.data }));
    return true;
  }

  // GET /api/v1/im/chats/:chatId/session?topicId=<id>
  const sessionMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/session$/.exec(pathname);
  if (sessionMatch && method === 'GET') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const chatId = decodeImId(sessionMatch[1] ?? '');
    if (!chatId) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_chat_id',
        message: '会话 ID 无效',
      });
      return true;
    }
    const topicParsed = parseOptionalImIdQuery(parsedUrl.searchParams.get('topicId'));
    if (!topicParsed.ok) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: 'topicId 参数无效',
      });
      return true;
    }
    replyIm(
      await active.getSession({
        chatId,
        ...(topicParsed.value !== undefined ? { topicId: topicParsed.value } : {}),
      }),
    );
    return true;
  }

  // GET|POST /api/v1/im/chats/:chatId/messages
  const messagesMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/messages$/.exec(pathname);
  if (messagesMatch && (method === 'GET' || method === 'POST')) {
    const active = requireBridgeOr503();
    if (!active) return true;
    const chatId = decodeImId(messagesMatch[1] ?? '');
    if (!chatId) {
      req.resume();
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_chat_id',
        message: '会话 ID 无效',
      });
      return true;
    }
    if (method === 'GET') {
      const topicParsed = parseOptionalImIdQuery(parsedUrl.searchParams.get('topicId'));
      if (!topicParsed.ok) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: 'topicId 参数无效',
        });
        return true;
      }
      const beforeSeq = deps.parseNonNegativeIntQuery(parsedUrl.searchParams.get('beforeSeq'));
      const limit = deps.parseNonNegativeIntQuery(parsedUrl.searchParams.get('limit'));
      if (
        beforeSeq === 'invalid' ||
        limit === 'invalid' ||
        (limit !== null && (limit < 1 || limit > 200))
      ) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '分页参数 beforeSeq / limit 无效',
        });
        return true;
      }
      replyIm(
        await active.getMessages(
          {
            chatId,
            ...(topicParsed.value !== undefined ? { topicId: topicParsed.value } : {}),
            ...(beforeSeq !== null ? { beforeSeq } : {}),
            ...(limit !== null ? { limit } : {}),
          },
          { signal },
        ),
      );
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = LocalImSendMessageBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `发送消息参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.sendMessage({ chatId, ...parsed.data }, { signal }));
    return true;
  }

  // POST /api/v1/im/chats/:chatId/actions
  const actionsMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/actions$/.exec(pathname);
  if (actionsMatch && method === 'POST') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const chatId = decodeImId(actionsMatch[1] ?? '');
    if (!chatId) {
      req.resume();
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_chat_id',
        message: '会话 ID 无效',
      });
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = LocalImActionPayloadSchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `交互动作参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.sendAction({ chatId, action: parsed.data }, { signal }));
    return true;
  }

  // PUT /api/v1/im/chats/:chatId/read
  const readMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/read$/.exec(pathname);
  if (readMatch && method === 'PUT') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const chatId = decodeImId(readMatch[1] ?? '');
    if (!chatId) {
      req.resume();
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_chat_id',
        message: '会话 ID 无效',
      });
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = LocalImMarkReadBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `已读水位参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.markRead({ chatId, ...parsed.data }));
    return true;
  }

  // PUT /api/v1/im/chats/:chatId/draft
  const draftMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/draft$/.exec(pathname);
  if (draftMatch && method === 'PUT') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const chatId = decodeImId(draftMatch[1] ?? '');
    if (!chatId) {
      req.resume();
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_chat_id',
        message: '会话 ID 无效',
      });
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = LocalImSaveDraftBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `草稿参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.saveDraft({ chatId, ...parsed.data }));
    return true;
  }

  // POST /api/v1/im/attachments (JSON base64 or raw binary, 16 MiB cap)
  if (pathname === '/api/v1/im/attachments' && method === 'POST') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const contentType = normalizeHeaderMime(req.headers['content-type']);
    const hasRawFilenameHeader = Boolean(firstHeaderString(req.headers['x-filename'])?.trim());
    if (contentType === 'application/json' && !hasRawFilenameHeader) {
      const maxJsonBytes = Math.ceil((LOCAL_IM_MAX_ATTACHMENT_BYTES * 4) / 3) + 64 * 1024;
      const body = await deps.readJsonBodyOrRespond(req, res, false, maxJsonBytes);
      if (body === undefined) return true;
      const parsed = LocalImUploadAttachmentInputSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `附件参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const decodedBytes = Buffer.from(parsed.data.dataBase64, 'base64');
      if (decodedBytes.length === 0) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '附件内容不能为空',
        });
        return true;
      }
      if (decodedBytes.length > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
        sendJson(res, 413, {
          ok: false,
          error: 'payload_too_large',
          message: '附件大小超过 16 MiB 上限',
        });
        return true;
      }
      replyIm(
        await active.uploadAttachmentBuffer({
          name: parsed.data.name,
          mimeType: parsed.data.mimeType,
          buffer: decodedBytes,
          signal,
        }),
      );
      return true;
    }

    const rawFilenameHeader = firstHeaderString(req.headers['x-filename']) ?? '';
    let decodedName = '';
    try {
      decodedName = decodeURIComponent(rawFilenameHeader).trim();
    } catch {
      decodedName = rawFilenameHeader.trim();
    }
    if (
      decodedName.length === 0 ||
      decodedName.length > 256 ||
      /[\0\r\n/\\]/.test(decodedName)
    ) {
      req.resume();
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_filename',
        message: '二进制附件上传必须提供合法的 X-Filename 请求头',
      });
      return true;
    }

    let rawBytes: Buffer;
    try {
      rawBytes = await deps.readRawBodyWithLimit(
        req,
        LOCAL_IM_MAX_ATTACHMENT_BYTES,
        '附件大小超过 16 MiB 上限',
      );
    } catch (err: unknown) {
      if (deps.isPayloadTooLargeError(err)) {
        sendJson(res, 413, {
          ok: false,
          error: 'payload_too_large',
          message: err instanceof Error ? err.message : '附件大小超过 16 MiB 上限',
        });
        return true;
      }
      sendJson(res, 400, {
        ok: false,
        error: 'bad_request',
        message: '读取附件内容失败',
      });
      return true;
    }
    if (rawBytes.length === 0) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '附件内容不能为空',
      });
      return true;
    }
    replyIm(
      await active.uploadAttachmentBuffer({
        name: decodedName,
        mimeType: contentType || 'application/octet-stream',
        buffer: rawBytes,
        signal,
      }),
    );
    return true;
  }

  const streamBinaryFromUpstream = async (
    openFn: (signal: AbortSignal) => Promise<LocalImAttachmentStreamResult>,
    options: {
      readonly errorCode: string;
      readonly cacheControl: string;
      readonly includeDisposition: boolean;
    },
  ): Promise<void> => {
    const abortController = new AbortController();
    const handleEarlyClientClose = (): void => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    };
    res.once('close', handleEarlyClientClose);

    const opened = await openFn(abortController.signal);
    res.off('close', handleEarlyClientClose);

    if (!opened.ok) {
      if (res.destroyed || res.writableEnded) {
        return;
      }
      if (opened.statusCode === 401 || opened.statusCode === 403) {
        sendJson(res, 502, UPSTREAM_AUTH_FAILED_BODY);
        return;
      }
      const status =
        opened.statusCode && opened.statusCode >= 400 && opened.statusCode <= 599
          ? opened.statusCode
          : 502;
      sendJson(res, status, {
        ok: false,
        error: options.errorCode,
        message: opened.message,
      });
      return;
    }

    if (res.destroyed || res.writableEnded) {
      opened.abort();
      return;
    }

    const safeContentType = isUnsafeInlineAttachmentMime(opened.mimeType)
      ? 'application/octet-stream'
      : opened.mimeType || 'application/octet-stream';
    const headers: Record<string, string | number> = {
      'Content-Type': safeContentType,
      'Content-Security-Policy': 'sandbox',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': options.cacheControl,
    };
    if (options.includeDisposition) {
      headers['Content-Disposition'] = buildContentDisposition(opened.name);
    }
    if (opened.contentLength !== undefined) {
      headers['Content-Length'] = opened.contentLength;
    }
    res.writeHead(200, headers);

    await new Promise<void>((resolve) => {
      let settled = false;
      let streamedBytes = 0;

      const done = (): void => {
        if (settled) return;
        settled = true;
        res.off('close', onResClose);
        res.off('error', onResError);
        res.off('finish', done);
        opened.stream.off('data', onUpstreamData);
        opened.stream.off('error', onUpstreamError);
        opened.stream.off('close', onUpstreamClose);
        resolve();
      };

      const onResClose = (): void => {
        if (!res.writableFinished) {
          opened.abort();
        }
        done();
      };
      const onResError = (): void => {
        opened.abort();
        done();
      };
      const onUpstreamError = (): void => {
        opened.abort();
        if (!res.destroyed) {
          res.destroy();
        }
        done();
      };
      const onUpstreamClose = (): void => {
        if (!opened.stream.complete) {
          if (!res.writableEnded && !res.destroyed) {
            res.destroy();
          }
          done();
          return;
        }
        if (res.writableFinished || res.destroyed) {
          done();
        }
      };
      const onUpstreamData = (chunk: Buffer | string): void => {
        streamedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, 'utf8');
        if (streamedBytes > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
          opened.abort();
          if (!res.destroyed) {
            res.destroy();
          }
          done();
        }
      };

      res.once('close', onResClose);
      res.once('error', onResError);
      res.once('finish', done);
      opened.stream.once('error', onUpstreamError);
      opened.stream.once('close', onUpstreamClose);
      opened.stream.on('data', onUpstreamData);
      opened.stream.pipe(res);
    });
  };

  // GET /api/v1/im/attachments/:attachmentId(?thumb=1)
  const attachmentGetMatch = /^\/api\/v1\/im\/attachments\/([^/]+)$/.exec(pathname);
  if (attachmentGetMatch && method === 'GET') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const attachmentId = decodeImId(attachmentGetMatch[1] ?? '');
    if (!attachmentId) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_attachment_id',
        message: '附件 ID 无效',
      });
      return true;
    }
    const thumb = parsedUrl.searchParams.get('thumb') === '1';
    await streamBinaryFromUpstream(
      (signal) => active.openAttachmentStream(attachmentId, { thumb, signal }),
      {
        errorCode: 'im_attachment_failed',
        cacheControl: 'private, max-age=300',
        includeDisposition: true,
      },
    );
    return true;
  }

  // GET /api/v1/im/intel/covers/:topicId/:itemHash
  const intelCoverMatch = /^\/api\/v1\/im\/intel\/covers\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (intelCoverMatch && method === 'GET') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const topicId = decodeImId(intelCoverMatch[1] ?? '');
    const itemHash = decodeImId(intelCoverMatch[2] ?? '');
    if (!topicId || !itemHash) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_intel_cover_id',
        message: '情报封面标识无效',
      });
      return true;
    }
    if (!active.openIntelCoverStream) {
      sendJson(res, 503, {
        ok: false,
        error: 'intel_cover_unavailable',
        message: '当前桥接服务不支持情报封面代理',
      });
      return true;
    }
    await streamBinaryFromUpstream(
      (signal) => active.openIntelCoverStream!(topicId, itemHash, { signal }),
      {
        errorCode: 'intel_cover_failed',
        cacheControl: 'private, max-age=3600',
        includeDisposition: false,
      },
    );
    return true;
  }

  // GET /api/v1/im/search?q=<query>&chatId=<optional>&limit=<n>
  if (pathname === '/api/v1/im/search' && method === 'GET') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const q = (parsedUrl.searchParams.get('q') ?? '').trim();
    if (q.length === 0 || q.length > 256) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '搜索关键词 q 不能为空且不超过 256 字符',
      });
      return true;
    }
    const chatParsed = parseOptionalImIdQuery(parsedUrl.searchParams.get('chatId'));
    if (!chatParsed.ok) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_chat_id',
        message: 'chatId 参数无效',
      });
      return true;
    }
    const limit = deps.parseNonNegativeIntQuery(parsedUrl.searchParams.get('limit'));
    if (limit === 'invalid' || (limit !== null && (limit < 1 || limit > 100))) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: 'limit 参数须在 1–100 之间',
      });
      return true;
    }
    replyIm(
      await active.search(
        {
          q,
          ...(chatParsed.value !== undefined ? { chatId: chatParsed.value } : {}),
          ...(limit !== null ? { limit } : {}),
        },
        { signal },
      ),
    );
    return true;
  }

  // GET /api/v1/im/channels/:channelId/feed?topicId=<optional>
  const channelFeedMatch = /^\/api\/v1\/im\/channels\/([^/]+)\/feed$/.exec(pathname);
  if (channelFeedMatch && method === 'GET') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const decodedId = decodeImId(channelFeedMatch[1] ?? '');
    const parsedChannel = LocalImManagedChannelIdSchema.safeParse(decodedId);
    if (!parsedChannel.success) {
      sendJson(res, 404, {
        ok: false,
        error: 'channel_not_found',
        message: '未知推送频道',
      });
      return true;
    }
    const topicParsed = parseOptionalImIdQuery(parsedUrl.searchParams.get('topicId'));
    if (!topicParsed.ok) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_topic_id',
        message: 'topicId 参数无效',
      });
      return true;
    }
    replyIm(
      await active.getChannelFeed(
        {
          channelId: parsedChannel.data,
          ...(topicParsed.value !== undefined ? { topicId: topicParsed.value } : {}),
        },
        { signal },
      ),
    );
    return true;
  }

  // POST /api/v1/im/channels/:channelId/action
  const channelActionMatch = /^\/api\/v1\/im\/channels\/([^/]+)\/action$/.exec(pathname);
  if (channelActionMatch && method === 'POST') {
    const active = requireBridgeOr503();
    if (!active) return true;
    const decodedId = decodeImId(channelActionMatch[1] ?? '');
    const parsedChannel = LocalImManagedChannelIdSchema.safeParse(decodedId);
    if (!parsedChannel.success) {
      req.resume();
      sendJson(res, 404, {
        ok: false,
        error: 'channel_not_found',
        message: '未知推送频道',
      });
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsedAction = LocalImChannelActionPayloadSchema.safeParse(body);
    if (!parsedAction.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `频道操作参数无效: ${parsedAction.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(
      await active.runChannelAction(
        {
          channelId: parsedChannel.data,
          action: parsedAction.data,
        },
        { signal },
      ),
    );
    return true;
  }

  // POST /api/v1/im/slack/handoff
  if (pathname === '/api/v1/im/slack/handoff' && method === 'POST') {
    const active = requireBridgeOr503();
    if (!active) return true;
    if (typeof active.handoffSlackTodo !== 'function') {
      req.resume();
      sendJson(res, 501, {
        ok: false,
        error: 'im_not_supported',
        message: '当前桥接实例不支持 Slack 转交 Agent IM',
      });
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(
      req,
      res,
      false,
      MAX_SLACK_BRIDGE_JSON_BODY_BYTES,
    );
    if (body === undefined) return true;
    const parsed = LocalImSlackHandoffInputSchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `Slack 转交参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    replyIm(await active.handoffSlackTodo(parsed.data, { signal }));
    return true;
  }

  // GET /api/v1/im/slack/managed-channels
  if (pathname === '/api/v1/im/slack/managed-channels' && method === 'GET') {
    const active = requireBridgeOr503();
    if (!active) return true;
    if (typeof active.getManagedSlackChannels !== 'function') {
      sendJson(res, 501, {
        ok: false,
        error: 'im_not_supported',
        message: '当前桥接实例不支持查询托管 Slack 频道',
      });
      return true;
    }
    replyIm(await active.getManagedSlackChannels({ signal }));
    return true;
  }

  return false;
}
