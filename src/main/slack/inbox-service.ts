import { z } from 'zod';
import { canonicalReactionKey, stripEmojiSkinTone } from '../../shared/slack-emoji';
import {
  buildSlackPermalinkCacheKey,
  parseSlackPermalink,
} from '../../shared/slack-permalink';
import { normalizeToSlackMrkdwn } from '../../shared/slack-rich-text';
import {
  AgyEffortLevelSchema,
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  SlackAgyModelInputSchema,
  SlackBatchStatusUpdateInputSchema,
  SlackFilePreviewInputSchema,
  SlackFrequentReactionsInputSchema,
  SlackLinkThreadInputSchema,
  SlackMentionTargetsInputSchema,
  SlackPermalinkResolveInputSchema,
  SlackReactionInputSchema,
  SlackReplyAssistInputSchema,
  SlackReplyByLinkInputSchema,
  SlackReplyInputSchema,
  SlackSaveDraftInputSchema,
  SlackStatusUpdateInputSchema,
  SlackTodoFilterSchema,
  clampAgyEffortForModel,
  formatFirstZodIssue,
  stripAgyEffortSuffix,
  type ActionResult,
  type AgyEffortLevel,
  type SlackActionResult,
  type SlackContextResult,
  type SlackDraftsResult,
  type SlackFilePreviewResult,
  type SlackFrequentReactionsResult,
  type SlackLinkThreadResult,
  type SlackListResult,
  type SlackListenerState,
  type SlackMentionCandidate,
  type SlackMentionTargetsResult,
  type SlackMessageReaction,
  type SlackPermalinkPreviewResult,
  type SlackPushEvent,
  type SlackReplyAssistResult,
  type SlackReplyByLinkResult,
  type SlackTodoCounts,
  type SlackTodoDraft,
  type SlackTodoItem,
} from '../../shared/types';
import type { AgyAssistRequest } from '../services/agy-assist';
import {
  BoundedTtlCache,
  buildPresetReactionOptions,
  normalizeEmojiShortcode,
  resolveReplyThreadTs,
  type FetchPermalinkPreviewResult,
  type FetchThreadByRefResult,
  type GetTodoContextOptions,
  type PermalinkMessagePreviewData,
  type PermalinkPreviewRef,
  type SlackAddReactionInput,
  type SlackPostMessageInput,
  type StoredSlackFileAttachment,
} from './api';
import { redactSlackTokens } from './env';
import {
  buildDmScopeKey,
  buildThreadScopeKey,
  inferChannelType,
  parseSlackTsToMicros,
} from './filter';
import { enrichSlackMentionLabelsLocally, type SlackInboxStore } from './store';

const PositiveIntSchema = z.number().int().positive();
const OptionalHoursSchema = z.number().positive().max(168).optional();
const SlackReplyAssistWithOverridesSchema = SlackReplyAssistInputSchema.extend({
  model: SlackAgyModelInputSchema.optional(),
  effort: AgyEffortLevelSchema.optional(),
});

export const MAX_FILE_PREVIEW_CACHE_ENTRIES = 32;
export const MAX_FILE_PREVIEW_CACHE_BYTES = 24 * 1024 * 1024; // 24 MB cap
const MAX_CONTEXT_FILE_CACHE_ENTRIES = 500;
const PERMALINK_PREVIEW_CACHE_MAX_ENTRIES = 200;
const PERMALINK_PREVIEW_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedFilePreviewBytes {
  readonly bytes: Buffer;
  readonly mimetype: string;
  readonly name: string;
  readonly size: number;
}

class BoundedFilePreviewLruCache {
  private readonly entries = new Map<string, CachedFilePreviewBytes>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries: number = MAX_FILE_PREVIEW_CACHE_ENTRIES,
    private readonly maxBytes: number = MAX_FILE_PREVIEW_CACHE_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string): CachedFilePreviewBytes | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    // Refresh recency for LRU eviction
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, entry: CachedFilePreviewBytes): void {
    if (entry.bytes.byteLength > this.maxBytes) {
      return;
    }
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes.byteLength;
      this.entries.delete(key);
    }
    while (
      this.entries.size >= this.maxEntries ||
      (this.entries.size > 0 && this.totalBytes + entry.bytes.byteLength > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes -= oldest.bytes.byteLength;
      }
    }
    this.entries.set(key, entry);
    this.totalBytes += entry.bytes.byteLength;
  }
}

function applyLocalReactionChange(
  existing: readonly SlackMessageReaction[] | undefined,
  params: {
    emoji: string;
    remove: boolean;
    customImageUrl?: string;
  },
): SlackMessageReaction[] {
  const list = existing ? existing.map((r) => ({ ...r })) : [];
  const normalized = normalizeEmojiShortcode(params.emoji);
  const targetKey = canonicalReactionKey(normalized);

  const idx = list.findIndex(
    (item) =>
      normalizeEmojiShortcode(item.emoji) === normalized ||
      canonicalReactionKey(item.emoji) === targetKey,
  );

  if (params.remove) {
    if (idx < 0) {
      return list;
    }
    const current = list[idx];
    if (!current || !current.reactedByMe) {
      return list;
    }
    const nextCount = current.count - 1;
    if (nextCount <= 0) {
      list.splice(idx, 1);
    } else {
      list[idx] = {
        ...current,
        count: nextCount,
        reactedByMe: false,
      };
    }
    return list;
  }

  // Add reaction
  if (idx >= 0) {
    const current = list[idx];
    if (current && !current.reactedByMe) {
      list[idx] = {
        ...current,
        count: current.count + 1,
        reactedByMe: true,
        ...(current.imageUrl
          ? {}
          : params.customImageUrl
            ? { imageUrl: params.customImageUrl }
            : {}),
      };
    }
    return list;
  }

  list.push({
    emoji: normalized,
    count: 1,
    reactedByMe: true,
    ...(params.customImageUrl ? { imageUrl: params.customImageUrl } : {}),
  });
  return list;
}

export interface SlackInboxApiLike {
  getTodoContext(
    item: SlackTodoItem,
    options?: GetTodoContextOptions,
  ): Promise<SlackContextResult>;
  fetchPermalinkPreview?(ref: PermalinkPreviewRef): Promise<FetchPermalinkPreviewResult>;
  getThreadContextByRef?(
    ref: PermalinkPreviewRef,
    options?: GetTodoContextOptions,
  ): Promise<FetchThreadByRefResult>;
  postMessage(
    input: SlackPostMessageInput,
  ): Promise<{ ok: true; ts: string | null } | { ok: false; message: string }>;
  addReaction(
    input: SlackAddReactionInput,
  ): Promise<{ ok: true; alreadyReacted: boolean } | { ok: false; message: string }>;
  removeReaction?(
    input: SlackAddReactionInput,
  ): Promise<{ ok: true; alreadyAbsent: boolean } | { ok: false; message: string }>;
  getFrequentReactions(options?: {
    forceRefresh?: boolean;
    maxPages?: number;
  }): Promise<SlackFrequentReactionsResult>;
  getCachedCustomEmojiMap?(): Readonly<Record<string, string>>;
  fetchAuthenticatedFileBytes?(
    rawUrl: string,
  ): Promise<
    { ok: true; bytes: Buffer; mimetype: string; size: number } | { ok: false; message: string }
  >;
  syncUserDirectory(): Promise<{ ok: boolean; count: number; missingScope?: boolean }>;
  syncUserGroupsDirectory(): Promise<{ ok: boolean; count: number; missingScope?: boolean }>;
}

export interface SlackInboxListenerLike {
  getState(): SlackListenerState;
  restart(): Promise<void>;
  getApiClient(): SlackInboxApiLike | null;
  syncNow(hours?: number): Promise<{
    ok: boolean;
    insertedCount: number;
    skippedRepliedCount: number;
    autoResolvedCount: number;
    counts: SlackTodoCounts;
    message?: string;
  }>;
  scheduleSnoozeWakeup?(): void;
}

export interface SlackInboxAgyAssistLike {
  assistReply(req: AgyAssistRequest): Promise<SlackReplyAssistResult>;
  cancelActive(): boolean;
}

export interface ReconcileExternalReplyInput {
  readonly channelId: string;
  readonly threadTs?: string | null;
  readonly messageTs?: string | null;
  readonly summary?: string | null;
  readonly executedAt?: string | null;
}

export interface ReconcileExternalReplyResult {
  readonly ok: boolean;
  readonly resolvedIds: number[];
  readonly counts?: SlackTodoCounts;
}

function formatMicrosToSlackTs(micros: number): string {
  const sec = Math.floor(micros / 1_000_000);
  const frac = Math.abs(micros % 1_000_000);
  return `${sec}.${String(frac).padStart(6, '0')}`;
}

export interface SlackInboxServiceDeps {
  readonly store?: SlackInboxStore | null | (() => SlackInboxStore | null);
  readonly listener?: SlackInboxListenerLike | null | (() => SlackInboxListenerLike | null);
  readonly agyAssist?: SlackInboxAgyAssistLike | null | (() => SlackInboxAgyAssistLike | null);
  readonly getAgyConfig?: () => { model: string; effort: AgyEffortLevel; stylePrompt?: string };
  readonly onCountsChanged?: (counts: SlackTodoCounts, options: { broadcast: boolean }) => void;
  readonly onAssistStream?: (event: Extract<SlackPushEvent, { type: 'assist_stream' }>) => void;
  readonly onDraftUpdated?: (todoId: number, draft: SlackTodoDraft | null) => void;
  readonly now?: () => number;
}

/**
 * Pure TypeScript application service encapsulating Slack Todo Inbox workflows:
 * reply + watermark reconciliation, reactions + toggle remove, authenticated file preview proxy,
 * cross-device drafts, batch status updates, directory/avatar backfill, manual sync, context loading,
 * and streaming AGY reply/summary assistance.
 */
export class SlackInboxService {
  private readonly storeProvider: () => SlackInboxStore | null;
  private readonly listenerProvider: () => SlackInboxListenerLike | null;
  private readonly agyAssistProvider: () => SlackInboxAgyAssistLike | null;
  private readonly getAgyConfig: () => {
    model: string;
    effort: AgyEffortLevel;
    stylePrompt?: string;
  };
  private readonly onCountsChanged?: (
    counts: SlackTodoCounts,
    options: { broadcast: boolean },
  ) => void;
  private readonly onAssistStream?: (
    event: Extract<SlackPushEvent, { type: 'assist_stream' }>,
  ) => void;
  private readonly onDraftUpdated?: (todoId: number, draft: SlackTodoDraft | null) => void;
  private readonly now: () => number;
  private readonly replyInFlightTodoIds = new Set<number>();
  private readonly replyByLinkInFlightKeys = new Set<string>();
  private readonly permalinkPreviewCache: BoundedTtlCache<PermalinkMessagePreviewData>;
  private readonly permalinkPreviewInFlight = new Map<
    string,
    Promise<FetchPermalinkPreviewResult>
  >();
  private readonly contextFileCache = new Map<string, StoredSlackFileAttachment>();
  private readonly filePreviewCache = new BoundedFilePreviewLruCache(
    MAX_FILE_PREVIEW_CACHE_ENTRIES,
    MAX_FILE_PREVIEW_CACHE_BYTES,
  );

  constructor(deps: SlackInboxServiceDeps) {
    const storeDep = deps.store;
    this.storeProvider = typeof storeDep === 'function' ? storeDep : () => storeDep ?? null;
    const listenerDep = deps.listener;
    this.listenerProvider =
      typeof listenerDep === 'function' ? listenerDep : () => listenerDep ?? null;
    const agyAssistDep = deps.agyAssist;
    this.agyAssistProvider =
      typeof agyAssistDep === 'function' ? agyAssistDep : () => agyAssistDep ?? null;
    this.getAgyConfig =
      deps.getAgyConfig ??
      (() => ({ model: DEFAULT_SLACK_AGY_MODEL, effort: DEFAULT_SLACK_AGY_EFFORT }));
    this.onCountsChanged = deps.onCountsChanged;
    this.onAssistStream = deps.onAssistStream;
    this.onDraftUpdated = deps.onDraftUpdated;
    this.now = deps.now ?? (() => Date.now());
    this.permalinkPreviewCache = new BoundedTtlCache<PermalinkMessagePreviewData>(
      PERMALINK_PREVIEW_CACHE_MAX_ENTRIES,
      PERMALINK_PREVIEW_CACHE_TTL_MS,
    );
  }

  private rememberContextFiles(todoId: number, files: readonly StoredSlackFileAttachment[]): void {
    for (const file of files) {
      const key = `${todoId}:${file.id}`;
      if (this.contextFileCache.has(key)) {
        this.contextFileCache.delete(key);
      } else if (this.contextFileCache.size >= MAX_CONTEXT_FILE_CACHE_ENTRIES) {
        const oldestKey = this.contextFileCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.contextFileCache.delete(oldestKey);
        }
      }
      this.contextFileCache.set(key, file);
    }
  }

  getListenerState(): SlackListenerState {
    const listener = this.listenerProvider();
    if (!listener) {
      return { status: 'unconfigured', message: 'Slack 本地收件箱未初始化' };
    }
    return listener.getState();
  }

  async restartListener(): Promise<ActionResult> {
    const listener = this.listenerProvider();
    if (!listener) return { ok: false, message: 'Slack 监听器未初始化' };
    try {
      await listener.restart();
      return { ok: true };
    } catch (err: unknown) {
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : '重启监听器失败'),
      };
    }
  }

  listTodos(rawFilter: unknown): SlackListResult {
    const parsed = SlackTodoFilterSchema.safeParse(rawFilter);
    if (!parsed.success) {
      return { ok: false, message: '筛选状态参数无效' };
    }
    const store = this.storeProvider();
    if (!store) {
      return {
        ok: false,
        message: '本地 Slack SQLite 待办库未就绪',
        missingSidecar: true,
      };
    }
    try {
      const { counts, items } = store.listTodos(parsed.data);
      this.onCountsChanged?.(counts, { broadcast: false });
      return {
        ok: true,
        counts,
        status: parsed.data,
        items,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : '读取待办列表失败'),
      };
    }
  }

  getTodoById(rawTodoId: unknown): SlackActionResult {
    const parsedId = PositiveIntSchema.safeParse(rawTodoId);
    if (!parsedId.success) {
      return { ok: false, message: '待办 ID 无效' };
    }
    const store = this.storeProvider();
    if (!store) {
      return { ok: false, message: '本地 Slack 待办库未就绪' };
    }
    const nowMs = this.now();
    const todo = store.getTodoById(parsedId.data);
    if (!todo) {
      return { ok: false, message: `未找到待办 #${parsedId.data}` };
    }
    const counts = store.getCounts(nowMs);
    return {
      ok: true,
      todo,
      counts,
    };
  }

  async getTodoContext(rawTodoId: unknown): Promise<SlackContextResult> {
    const parsed = PositiveIntSchema.safeParse(rawTodoId);
    if (!parsed.success) return { ok: false, message: '待办 ID 无效' };
    const store = this.storeProvider();
    if (!store) return { ok: false, message: '本地 Slack 待办库未就绪' };
    const todo = store.getTodoById(parsed.data);
    if (!todo) return { ok: false, message: `未找到待办 #${parsed.data}` };
    const api = this.listenerProvider()?.getApiClient();
    if (!api) return { ok: false, message: '未配置有效的 SLACK_USER_TOKEN，无法加载上下文' };

    return api.getTodoContext(todo, {
      myUserId: store.getMeta('my_user_id'),
      onContextFiles: (files) => {
        this.rememberContextFiles(todo.id, files);
      },
      onTargetReactions: (reactions) => {
        store.updateTodoReactions(todo.id, reactions, this.now());
      },
      onTargetFiles: (files) => {
        if ((!todo.files || todo.files.length === 0) && files.length > 0) {
          store.updateTodoFiles(todo.id, files, this.now());
        }
      },
      onTargetText: ({ text, displayText, files, hasFiles }) => {
        if (todo.displayText.trim().length === 0) {
          const healed = store.backfillEmptyTodoText(todo.channelId, todo.messageTs, {
            text,
            displayText,
            files: files.length > 0 ? [...files] : undefined,
            hasFiles,
            nowMs: this.now(),
          });
          if (healed) {
            this.onCountsChanged?.(store.getCounts(this.now()), { broadcast: true });
          }
        }
      },
    });
  }

  /**
   * Resolves a Slack message permalink into a Slack-style quote preview with bounded TTL cache
   * and singleflight deduplication, always refreshing live `matchingTodoId` / `matchingTodoStatus`
   * against local SQLite so Todo Inbox jumps stay consistent.
   */
  async resolvePermalinkPreview(rawInput: unknown): Promise<SlackPermalinkPreviewResult> {
    const parsedInput = SlackPermalinkResolveInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      return {
        ok: false,
        code: 'invalid_url',
        message: formatFirstZodIssue(parsedInput.error),
      };
    }

    const parsedLink = parseSlackPermalink(parsedInput.data.url);
    if (!parsedLink) {
      return {
        ok: false,
        code: 'invalid_url',
        message: '不支持的 Slack 消息链接格式',
      };
    }

    const store = this.storeProvider();
    const attachTodoMatch = (
      preview: PermalinkMessagePreviewData,
    ): SlackPermalinkPreviewResult => {
      const todoMatch =
        store?.findTodoBySlackRef(preview.channelId, preview.messageTs, preview.threadTs) ?? null;
      return {
        ok: true,
        preview: {
          ...preview,
          matchingTodoId: todoMatch?.id ?? null,
          matchingTodoStatus: todoMatch?.status ?? null,
        },
      };
    };

    const cached = this.permalinkPreviewCache.get(parsedLink.key, this.now());
    if (cached) {
      return attachTodoMatch(cached);
    }

    const api = this.listenerProvider()?.getApiClient();
    if (!api || !api.fetchPermalinkPreview) {
      return {
        ok: false,
        code: 'unconfigured',
        message: '未配置有效的 SLACK_USER_TOKEN，无法预览 Slack 消息',
      };
    }

    let pending = this.permalinkPreviewInFlight.get(parsedLink.key);
    if (!pending) {
      pending = api
        .fetchPermalinkPreview({
          permalink: parsedLink.permalink,
          channelId: parsedLink.channelId,
          messageTs: parsedLink.messageTs,
          threadTs: parsedLink.threadTs,
        })
        .finally(() => {
          this.permalinkPreviewInFlight.delete(parsedLink.key);
        });
      this.permalinkPreviewInFlight.set(parsedLink.key, pending);
    }

    const fetchRes = await pending;
    if (!fetchRes.ok) {
      return {
        ok: false,
        code: fetchRes.code ?? 'api_error',
        message: redactSlackTokens(fetchRes.message),
      };
    }

    this.permalinkPreviewCache.set(parsedLink.key, fetchRes.preview, this.now());
    return attachTodoMatch(fetchRes.preview);
  }

  /**
   * Loads live Slack thread or channel context for any valid Slack permalink (used by the
   * in-app Slack Thread Drawer when a referenced thread is not in the local Todo Inbox).
   */
  async getThreadByLink(rawInput: unknown): Promise<SlackLinkThreadResult> {
    const parsedInput = SlackLinkThreadInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      return {
        ok: false,
        code: 'invalid_url',
        message: formatFirstZodIssue(parsedInput.error),
      };
    }

    const parsedLink = parseSlackPermalink(parsedInput.data.url);
    if (!parsedLink) {
      return {
        ok: false,
        code: 'invalid_url',
        message: '不支持的 Slack 消息链接格式',
      };
    }

    const api = this.listenerProvider()?.getApiClient();
    if (!api || !api.getThreadContextByRef) {
      return {
        ok: false,
        code: 'unconfigured',
        message: '未配置有效的 SLACK_USER_TOKEN，无法加载 Slack 线程',
      };
    }

    const store = this.storeProvider();
    const res = await api.getThreadContextByRef(
      {
        permalink: parsedLink.permalink,
        channelId: parsedLink.channelId,
        messageTs: parsedLink.messageTs,
        threadTs: parsedLink.threadTs,
      },
      {
        myUserId: store?.getMeta('my_user_id') ?? null,
      },
    );

    if (!res.ok) {
      return {
        ok: false,
        code: res.code ?? 'api_error',
        message: redactSlackTokens(res.message),
      };
    }

    const todoMatch =
      store?.findTodoBySlackRef(res.channelId, res.messageTs, res.threadTs) ?? null;

    return {
      ok: true,
      permalink: res.permalink,
      channelId: res.channelId,
      channelName: res.channelName,
      channelType: res.channelType,
      messageTs: res.messageTs,
      threadTs: res.threadTs,
      mode: res.mode,
      messages: res.messages,
      matchingTodoId: todoMatch?.id ?? null,
      matchingTodoStatus: todoMatch?.status ?? null,
    };
  }

  /**
   * Replies directly to a Slack thread opened via permalink in the in-app Thread Drawer.
   * Enforces explicit `confirmed: true`, single-flight per-thread send lock, and watermark reconciliation.
   */
  async replyByLink(rawInput: unknown): Promise<SlackReplyByLinkResult> {
    const parsed = SlackReplyByLinkInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `发送回复参数校验失败（必须显式确认 confirmed: true）: ${formatFirstZodIssue(parsed.error)}`,
      };
    }

    const { channelId, messageTs, text, sendToMainChannel, confirmed } = parsed.data;
    const threadTs = parsed.data.threadTs ?? null;
    const channelType = parsed.data.channelType ?? inferChannelType(undefined, channelId);
    const lockKey = `${channelId}:${threadTs ?? messageTs}`;

    if (this.replyByLinkInFlightKeys.has(lockKey)) {
      return {
        ok: false,
        message: '该线程回复正在发送中，请勿重复提交',
      };
    }

    this.replyByLinkInFlightKeys.add(lockKey);
    try {
      const api = this.listenerProvider()?.getApiClient();
      if (!api) {
        return { ok: false, message: '未配置有效的 SLACK_USER_TOKEN，无法发送回复' };
      }

      const postRes = await api.postMessage({
        channelId,
        channelType,
        messageTs,
        threadTs,
        text,
        sendToMainChannel,
        confirmed,
      });
      if (!postRes.ok) {
        return { ok: false, message: redactSlackTokens(postRes.message) };
      }

      const canonicalReplyText = normalizeToSlackMrkdwn(text, { stripFenceLanguage: true });
      const resolvedThreadTs =
        resolveReplyThreadTs({
          channelType,
          messageTs,
          threadTs,
          sendToMainChannel,
        }) ?? null;

      // Reconcile any matching pending/snoozed todos in local SQLite so Inbox stays in sync
      this.reconcileExternalReply({
        channelId,
        threadTs: resolvedThreadTs,
        messageTs,
        summary: canonicalReplyText,
        executedAt: new Date(this.now()).toISOString(),
      });

      // Invalidate cached preview so reply count refreshes on next view
      this.permalinkPreviewCache.delete(
        buildSlackPermalinkCacheKey({ channelId, messageTs, threadTs }),
      );
      if (resolvedThreadTs && resolvedThreadTs !== threadTs) {
        this.permalinkPreviewCache.delete(
          buildSlackPermalinkCacheKey({
            channelId,
            messageTs: resolvedThreadTs,
            threadTs: null,
          }),
        );
      }

      return {
        ok: true,
        ts: postRes.ts,
        message: '已回复到 Slack 线程',
      };
    } finally {
      this.replyByLinkInFlightKeys.delete(lockKey);
    }
  }

  /**
   * Server-side authenticated image preview bytes loader with bounded 32-item / 24 MB LRU cache.
   * Resolves URLs exclusively from SQLite `files_json` or server-populated `contextFileCache`
   * (NEVER accepts client-supplied URLs).
   */
  async fetchFilePreviewBytes(
    rawInput: unknown,
  ): Promise<
    | { ok: true; bytes: Buffer; mimetype: string; name: string; size: number }
    | { ok: false; message: string }
  > {
    const parsed = SlackFilePreviewInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `附件预览参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const { todoId, fileId } = parsed.data;
    const store = this.storeProvider();
    if (!store) {
      return { ok: false, message: '本地 Slack 待办库未就绪' };
    }
    const todo = store.getTodoById(todoId);
    if (!todo) {
      return { ok: false, message: `未找到待办 #${todoId}` };
    }

    const cacheKey = `${todoId}:${fileId}`;
    const stored =
      store.getStoredFileAttachment(todoId, fileId) ?? this.contextFileCache.get(cacheKey) ?? null;
    if (!stored) {
      return { ok: false, message: '未找到对应的 Slack 附件记录' };
    }
    if (!stored.isImage) {
      return { ok: false, message: '该附件不是支持在线预览的图片格式' };
    }

    const cached = this.filePreviewCache.get(cacheKey);
    if (cached) {
      return {
        ok: true,
        bytes: cached.bytes,
        mimetype: cached.mimetype,
        name: cached.name,
        size: cached.size,
      };
    }

    const candidateUrls: string[] = [];
    if (stored.thumbUrl && stored.thumbUrl.trim().length > 0) {
      candidateUrls.push(stored.thumbUrl);
    }
    if (
      stored.urlPrivate &&
      stored.urlPrivate.trim().length > 0 &&
      !candidateUrls.includes(stored.urlPrivate)
    ) {
      candidateUrls.push(stored.urlPrivate);
    }
    if (candidateUrls.length === 0) {
      return { ok: false, message: '该附件缺少可用的预览地址' };
    }

    const api = this.listenerProvider()?.getApiClient();
    if (!api || !api.fetchAuthenticatedFileBytes) {
      return { ok: false, message: '未配置有效的 SLACK_USER_TOKEN，无法加载图片预览' };
    }

    let lastError = '拉取图片预览失败';
    for (const targetUrl of candidateUrls) {
      const fetchRes = await api.fetchAuthenticatedFileBytes(targetUrl);
      if (fetchRes.ok) {
        const entry: CachedFilePreviewBytes = {
          bytes: fetchRes.bytes,
          mimetype: fetchRes.mimetype,
          name: stored.name,
          size: fetchRes.size,
        };
        this.filePreviewCache.set(cacheKey, entry);
        return {
          ok: true,
          bytes: entry.bytes,
          mimetype: entry.mimetype,
          name: entry.name,
          size: entry.size,
        };
      }
      lastError = redactSlackTokens(fetchRes.message);
    }

    return { ok: false, message: lastError };
  }

  async fetchFilePreview(rawInput: unknown): Promise<SlackFilePreviewResult> {
    const res = await this.fetchFilePreviewBytes(rawInput);
    if (!res.ok) {
      return res;
    }
    return {
      ok: true,
      dataUrl: `data:${res.mimetype};base64,${res.bytes.toString('base64')}`,
      mimetype: res.mimetype,
      name: res.name,
      size: res.size,
    };
  }

  updateTodoStatus(rawInput: unknown): SlackActionResult {
    const parsed = SlackStatusUpdateInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `状态更新参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const store = this.storeProvider();
    if (!store) return { ok: false, message: '本地 Slack 待办库未就绪' };
    const res = store.updateStatus(parsed.data.todoId, parsed.data.status, {
      until: parsed.data.until,
      note: parsed.data.note,
      nowMs: this.now(),
    });
    if (!res.ok) return res;
    this.listenerProvider()?.scheduleSnoozeWakeup?.();
    this.onCountsChanged?.(res.counts, { broadcast: true });
    return { ok: true, todo: res.todo, counts: res.counts };
  }

  batchUpdateStatus(rawInput: unknown): SlackActionResult {
    const parsed = SlackBatchStatusUpdateInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `批量状态更新参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const store = this.storeProvider();
    if (!store) return { ok: false, message: '本地 Slack 待办库未就绪' };
    const res = store.batchUpdateStatus(parsed.data.todoIds, parsed.data.status, {
      until: parsed.data.until,
      note: parsed.data.note,
      nowMs: this.now(),
    });
    if (!res.ok) return res;
    if (res.updatedCount > 0) {
      this.listenerProvider()?.scheduleSnoozeWakeup?.();
      this.onCountsChanged?.(res.counts, { broadcast: true });
    }
    return {
      ok: true,
      updatedCount: res.updatedCount,
      counts: res.counts,
    };
  }

  listDrafts(): SlackDraftsResult {
    const store = this.storeProvider();
    if (!store) {
      return { ok: false, message: '本地 Slack 待办库未就绪' };
    }
    try {
      return {
        ok: true,
        drafts: store.listDrafts(),
      };
    } catch (err: unknown) {
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : '读取草稿失败'),
      };
    }
  }

  saveDraft(rawInput: unknown): ActionResult {
    const parsed = SlackSaveDraftInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `草稿保存参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const store = this.storeProvider();
    if (!store) return { ok: false, message: '本地 Slack 待办库未就绪' };
    try {
      const saved = store.saveDraft(parsed.data, this.now());
      this.onDraftUpdated?.(parsed.data.todoId, saved);
      return { ok: true };
    } catch (err: unknown) {
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : '保存草稿失败'),
      };
    }
  }

  deleteDraft(rawTodoId: unknown): ActionResult {
    const parsed = PositiveIntSchema.safeParse(rawTodoId);
    if (!parsed.success) {
      return { ok: false, message: '待办 ID 无效' };
    }
    const store = this.storeProvider();
    if (!store) return { ok: false, message: '本地 Slack 待办库未就绪' };
    try {
      store.deleteDraft(parsed.data);
      this.onDraftUpdated?.(parsed.data, null);
      return { ok: true };
    } catch (err: unknown) {
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : '删除草稿失败'),
      };
    }
  }

  async syncTodos(rawHours?: unknown): Promise<SlackActionResult> {
    const parsed = OptionalHoursSchema.safeParse(rawHours);
    if (!parsed.success) {
      return { ok: false, message: '同步小时数参数无效' };
    }
    const listener = this.listenerProvider();
    if (!listener) return { ok: false, message: 'Slack 监听器未初始化' };
    const res = await listener.syncNow(parsed.data);
    this.onCountsChanged?.(res.counts, { broadcast: false });
    if (!res.ok) {
      return { ok: false, message: redactSlackTokens(res.message ?? '同步失败') };
    }
    return {
      ok: true,
      counts: res.counts,
      insertedCount: res.insertedCount,
      skippedRepliedCount: res.skippedRepliedCount,
      autoResolvedCount: res.autoResolvedCount,
      message: res.message,
    };
  }

  async replyTodo(rawInput: unknown): Promise<SlackActionResult> {
    // HARD SECURITY BOUNDARY: Zod literal `confirmed: true` required
    const parsed = SlackReplyInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `发送回复参数校验失败（必须显式确认 confirmed: true）: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }

    const todoId = parsed.data.todoId;
    if (this.replyInFlightTodoIds.has(todoId)) {
      return {
        ok: false,
        message: '该待办回复正在发送中，请勿重复提交',
      };
    }

    this.replyInFlightTodoIds.add(todoId);
    try {
      const store = this.storeProvider();
      if (!store) return { ok: false, message: '本地 Slack 待办库未就绪' };
      const todo = store.getTodoById(todoId);
      if (!todo) return { ok: false, message: `未找到待办 #${todoId}` };
      if (todo.isDeleted) {
        return { ok: false, message: '原消息已在 Slack 中撤回，无法发送回复' };
      }
      const api = this.listenerProvider()?.getApiClient();
      if (!api) return { ok: false, message: '未配置有效的 SLACK_USER_TOKEN，无法发送回复' };

      const postRes = await api.postMessage({
        channelId: todo.channelId,
        channelType: todo.channelType,
        messageTs: todo.messageTs,
        threadTs: todo.threadTs,
        text: parsed.data.text,
        sendToMainChannel: parsed.data.sendToMainChannel,
        confirmed: parsed.data.confirmed,
      });
      if (!postRes.ok) {
        return { ok: false, message: redactSlackTokens(postRes.message) };
      }

      const canonicalReplyText = normalizeToSlackMrkdwn(parsed.data.text, {
        stripFenceLanguage: true,
      });
      const localReplyDisplayText = enrichSlackMentionLabelsLocally(canonicalReplyText, store);
      const markRes = store.markReplied(todo.id, postRes.ts, localReplyDisplayText, this.now());
      if (!markRes.ok) {
        return { ok: true, message: '消息已发送到 Slack，但更新本地状态失败' };
      }

      // Broadcast draft cleanup (markReplied already deleted todo_drafts atomically in SQLite)
      this.onDraftUpdated?.(todo.id, null);

      // Record exact self-reply watermark so repeat syncs skip this scope and earlier
      // pending items in the same DM / thread stay reconciled consistently.
      const replyTs = postRes.ts ?? `${Math.floor(this.now() / 1000)}.000000`;
      const replyMicros = parseSlackTsToMicros(replyTs);
      const resolvedThreadTs =
        resolveReplyThreadTs({
          channelType: todo.channelType,
          messageTs: todo.messageTs,
          threadTs: todo.threadTs,
          sendToMainChannel: parsed.data.sendToMainChannel,
        }) ?? null;
      const normalizedChannelType = inferChannelType(todo.channelType, todo.channelId);
      let latestCounts = markRes.counts;
      if (replyMicros > 0) {
        if (resolvedThreadTs !== null) {
          const wmRes = store.recordMyReplyWatermark(
            {
              scopeKey: buildThreadScopeKey(todo.channelId, resolvedThreadTs),
              scopeKind: 'thread',
              channelId: todo.channelId,
              channelType: normalizedChannelType,
              threadTs: resolvedThreadTs,
              replyTs,
              replyMicros,
              replyText: localReplyDisplayText,
            },
            this.now(),
          );
          latestCounts = wmRes.counts;
        } else if (normalizedChannelType === 'im') {
          const wmRes = store.recordMyReplyWatermark(
            {
              scopeKey: buildDmScopeKey(todo.channelId),
              scopeKind: 'dm',
              channelId: todo.channelId,
              channelType: 'im',
              threadTs: null,
              replyTs,
              replyMicros,
              replyText: localReplyDisplayText,
            },
            this.now(),
          );
          latestCounts = wmRes.counts;
        }
      }

      this.onCountsChanged?.(latestCounts, { broadcast: true });
      return { ok: true, todo: markRes.todo, counts: latestCounts };
    } finally {
      this.replyInFlightTodoIds.delete(todoId);
    }
  }

  async reactTodo(rawInput: unknown): Promise<SlackActionResult> {
    // HARD SECURITY BOUNDARY: Zod literal `confirmed: true` required
    const parsed = SlackReactionInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `表情回应参数校验失败（必须显式确认 confirmed: true）: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const store = this.storeProvider();
    if (!store) return { ok: false, message: '本地 Slack 待办库未就绪' };
    const todo = store.getTodoById(parsed.data.todoId);
    if (!todo) return { ok: false, message: `未找到待办 #${parsed.data.todoId}` };

    const targetTs = parsed.data.targetTs ?? todo.messageTs;
    const isTargetTodoMessage = targetTs === todo.messageTs;
    if (isTargetTodoMessage && todo.isDeleted) {
      return { ok: false, message: '原消息已在 Slack 中撤回，无法添加或取消表情回应' };
    }

    const api = this.listenerProvider()?.getApiClient();
    if (!api) return { ok: false, message: '未配置有效的 SLACK_USER_TOKEN，无法操作表情回应' };

    if (parsed.data.remove) {
      if (!api.removeReaction) {
        return { ok: false, message: '当前 Slack 客户端不支持移除表情回应' };
      }
      const removeRes = await api.removeReaction({
        channelId: todo.channelId,
        messageTs: targetTs,
        emoji: parsed.data.emoji,
        confirmed: parsed.data.confirmed,
      });
      if (!removeRes.ok) {
        return { ok: false, message: redactSlackTokens(removeRes.message) };
      }

      if (isTargetTodoMessage) {
        store.updateTodoReactionsWith(
          todo.id,
          (current) =>
            applyLocalReactionChange(current, {
              emoji: parsed.data.emoji,
              remove: true,
            }),
          this.now(),
        );
      }

      const refreshedTodo = store.getTodoById(todo.id) ?? todo;
      const counts = store.getCounts(this.now());
      this.onCountsChanged?.(counts, { broadcast: true });
      return {
        ok: true,
        todo: refreshedTodo,
        counts,
        message: removeRes.alreadyAbsent ? '该表情回应已不存在' : undefined,
      };
    }

    const reactRes = await api.addReaction({
      channelId: todo.channelId,
      messageTs: targetTs,
      emoji: parsed.data.emoji,
      confirmed: parsed.data.confirmed,
    });
    if (!reactRes.ok) {
      return { ok: false, message: redactSlackTokens(reactRes.message) };
    }

    if (isTargetTodoMessage) {
      const emojiMap = api.getCachedCustomEmojiMap?.() ?? {};
      const customImageUrl = emojiMap[stripEmojiSkinTone(parsed.data.emoji)];
      store.updateTodoReactionsWith(
        todo.id,
        (current) =>
          applyLocalReactionChange(current, {
            emoji: parsed.data.emoji,
            remove: false,
            customImageUrl,
          }),
        this.now(),
      );
    }

    if (parsed.data.markDone) {
      const doneRes = store.markDone(todo.id, undefined, this.now());
      if (doneRes.ok) {
        this.onCountsChanged?.(doneRes.counts, { broadcast: true });
        return {
          ok: true,
          todo: doneRes.todo,
          counts: doneRes.counts,
          message: reactRes.alreadyReacted ? '已添加该表情，并标为已完成' : undefined,
        };
      }
    }

    const refreshedTodo = store.getTodoById(todo.id) ?? todo;
    const counts = store.getCounts(this.now());
    this.onCountsChanged?.(counts, { broadcast: true });
    return {
      ok: true,
      todo: refreshedTodo,
      counts,
      message: reactRes.alreadyReacted ? '已添加过该表情' : undefined,
    };
  }

  async getFrequentReactions(rawInput?: unknown): Promise<SlackFrequentReactionsResult> {
    const parsed = SlackFrequentReactionsInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: '常用表情请求参数无效',
        reactions: buildPresetReactionOptions(),
      };
    }
    const api = this.listenerProvider()?.getApiClient();
    if (!api) {
      return {
        ok: false,
        message: '未配置有效的 SLACK_USER_TOKEN，已使用默认快捷表情',
        reactions: buildPresetReactionOptions(),
      };
    }
    return api.getFrequentReactions({ forceRefresh: parsed.data?.forceRefresh === true });
  }

  async listMentionTargets(rawInput?: unknown): Promise<SlackMentionTargetsResult> {
    const parsed = SlackMentionTargetsInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: '通讯录查询参数无效',
        candidates: [],
      };
    }
    const store = this.storeProvider();
    if (!store) {
      return {
        ok: false,
        message: '本地 Slack 通讯录尚未就绪',
        candidates: [],
      };
    }

    const forceRefresh = parsed.data?.forceRefresh === true;
    const api = this.listenerProvider()?.getApiClient();
    const emptyLocalDirectory = store.countUsers() === 0 && store.countUserGroups() === 0;
    const missingAvatars =
      store.getMeta('users_avatar_backfilled_v1') !== '1' &&
      store.countUsersMissingAvatar() > 0;
    let refreshed = false;

    if (api && (forceRefresh || emptyLocalDirectory || missingAvatars)) {
      const [usersRes, groupsRes] = await Promise.allSettled([
        api.syncUserDirectory(),
        api.syncUserGroupsDirectory(),
      ]);
      const stamp = String(this.now());
      if (usersRes.status === 'fulfilled' && usersRes.value.ok && usersRes.value.count > 0) {
        store.setMeta('users_directory_synced_at', stamp);
        store.setMeta('users_avatar_backfilled_v1', '1');
        refreshed = true;
      }
      if (groupsRes.status === 'fulfilled' && groupsRes.value.ok) {
        store.setMeta('usergroups_directory_synced_at', stamp);
        refreshed = true;
      }
    }

    const users = store.listUsers(600);
    const groups = store.listUserGroups(200);
    const candidates: SlackMentionCandidate[] = [
      ...groups.map((group) => ({
        id: group.groupId,
        kind: 'usergroup' as const,
        displayName: group.handle || group.name,
        handle: group.handle || null,
        subtitle: group.name && group.name !== group.handle ? group.name : null,
        avatarUrl: null,
        isBot: false,
      })),
      ...users.map((user) => ({
        id: user.userId,
        kind: 'user' as const,
        displayName: user.displayName,
        handle: user.username,
        subtitle: user.realName && user.realName !== user.displayName ? user.realName : null,
        avatarUrl: user.avatarUrl ?? null,
        isBot: user.isBot,
      })),
    ];

    return {
      ok: true,
      candidates,
      userCount: users.length,
      groupCount: groups.length,
      refreshed,
    };
  }

  async assistReply(
    rawInput: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SlackReplyAssistResult> {
    const parsed = SlackReplyAssistWithOverridesSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `AGY 助手参数无效: ${formatFirstZodIssue(parsed.error)}`,
      };
    }
    const store = this.storeProvider();
    if (!store) {
      return { ok: false, message: '本地 Slack 待办库未就绪' };
    }
    const agyAssist = this.agyAssistProvider();
    if (!agyAssist) {
      return { ok: false, message: 'AGY 写作助手服务未初始化' };
    }
    const todo = store.getTodoById(parsed.data.todoId);
    if (!todo) {
      return { ok: false, message: `未找到待办 #${parsed.data.todoId}` };
    }
    const agyConfig = this.getAgyConfig();
    const effectiveModel = parsed.data.model
      ? stripAgyEffortSuffix(parsed.data.model)
      : stripAgyEffortSuffix(agyConfig.model);
    const requestedEffort = parsed.data.effort ?? agyConfig.effort;
    const effectiveEffort = clampAgyEffortForModel(effectiveModel, requestedEffort);

    let streamed = false;
    const result = await agyAssist.assistReply({
      action: parsed.data.action,
      todo,
      draftText: parsed.data.draftText,
      contextMessages: parsed.data.contextMessages,
      model: effectiveModel,
      effort: effectiveEffort,
      tone: parsed.data.tone,
      stylePrompt: agyConfig.stylePrompt,
      ...(options?.signal ? { signal: options.signal } : {}),
      onStreamDelta: (delta, fullText) => {
        streamed = true;
        this.onAssistStream?.({
          type: 'assist_stream',
          todoId: todo.id,
          action: parsed.data.action,
          ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
          delta,
          fullText,
          done: false,
        });
      },
    });

    if (result.ok) {
      this.onAssistStream?.({
        type: 'assist_stream',
        todoId: todo.id,
        action: parsed.data.action,
        ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
        delta: streamed ? '' : result.text,
        fullText: result.text,
        done: true,
      });
    } else if (streamed) {
      this.onAssistStream?.({
        type: 'assist_stream',
        todoId: todo.id,
        action: parsed.data.action,
        ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
        delta: '',
        fullText: '',
        done: true,
      });
    }

    return result;
  }

  cancelAssist(): ActionResult {
    this.agyAssistProvider()?.cancelActive();
    return { ok: true };
  }

  /**
   * Reconciles matching pending/snoozed Slack todos when an external Agent IM approval
   * executes a Slack reply (`im_slack_bridge` `slack_reply_executed`), reusing the SQLite
   * watermark reconciliation pipeline and broadcasting updated counts if any todo resolved.
   */
  reconcileExternalReply(input: ReconcileExternalReplyInput): ReconcileExternalReplyResult {
    const channelId = input.channelId?.trim() ?? '';
    if (channelId.length === 0) {
      return { ok: false, resolvedIds: [] };
    }
    const store = this.storeProvider();
    if (!store) {
      return { ok: false, resolvedIds: [] };
    }

    const threadTsRaw = input.threadTs?.trim() ?? '';
    const messageTsRaw = input.messageTs?.trim() ?? '';
    const executedAtRaw = input.executedAt?.trim() ?? '';
    const rawReplyText = input.summary?.trim() ?? '';
    const replyText =
      rawReplyText.length > 0 ? enrichSlackMentionLabelsLocally(rawReplyText, store) : '';

    const msgTsMicros = messageTsRaw.length > 0 ? parseSlackTsToMicros(messageTsRaw) : 0;
    const threadTsMicros = threadTsRaw.length > 0 ? parseSlackTsToMicros(threadTsRaw) : 0;
    const executedAtMs = executedAtRaw.length > 0 ? Date.parse(executedAtRaw) : Number.NaN;
    const executedAtMicros =
      Number.isFinite(executedAtMs) && executedAtMs > 0 ? Math.floor(executedAtMs * 1000) : 0;

    const channelType = inferChannelType(undefined, channelId);

    let scopeKind: 'dm' | 'thread';
    let scopeKey: string;
    let effectiveThreadTs: string | null;
    let replyMicros: number;
    let replyTs: string;

    if (threadTsRaw.length > 0) {
      scopeKind = 'thread';
      scopeKey = buildThreadScopeKey(channelId, threadTsRaw);
      effectiveThreadTs = threadTsRaw;
      const anchorMicros = Math.max(msgTsMicros, threadTsMicros);
      if (executedAtMicros > anchorMicros) {
        replyMicros = executedAtMicros;
      } else if (anchorMicros > 0) {
        // Strictly advance past the triggering message timestamp so strict `<`
        // watermark reconciliation always resolves the triggering todo itself.
        replyMicros = anchorMicros + 1;
      } else {
        replyMicros = this.now() * 1000;
      }
      replyTs = formatMicrosToSlackTs(replyMicros);
    } else if (channelType === 'im') {
      scopeKind = 'dm';
      scopeKey = buildDmScopeKey(channelId);
      effectiveThreadTs = null;
      if (executedAtMicros > msgTsMicros) {
        replyMicros = executedAtMicros;
      } else if (msgTsMicros > 0) {
        replyMicros = msgTsMicros + 1;
      } else {
        replyMicros = this.now() * 1000;
      }
      replyTs = formatMicrosToSlackTs(replyMicros);
    } else if (messageTsRaw.length > 0) {
      scopeKind = 'thread';
      scopeKey = buildThreadScopeKey(channelId, messageTsRaw);
      effectiveThreadTs = messageTsRaw;
      replyMicros =
        executedAtMicros > msgTsMicros
          ? executedAtMicros
          : msgTsMicros > 0
            ? msgTsMicros + 1
            : this.now() * 1000;
      replyTs = formatMicrosToSlackTs(replyMicros);
    } else {
      return { ok: false, resolvedIds: [] };
    }

    if (replyMicros <= 0) {
      return { ok: false, resolvedIds: [] };
    }

    const reconcile = store.recordMyReplyWatermark(
      {
        scopeKey,
        scopeKind,
        channelId,
        channelType,
        threadTs: effectiveThreadTs,
        replyTs,
        replyMicros,
        replyText,
      },
      this.now(),
    );

    if (reconcile.resolvedIds.length > 0) {
      this.onCountsChanged?.(reconcile.counts, { broadcast: true });
    }

    return {
      ok: true,
      resolvedIds: reconcile.resolvedIds,
      counts: reconcile.counts,
    };
  }
}
