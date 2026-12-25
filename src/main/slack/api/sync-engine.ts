import type {
  SlackContextMessage,
  SlackContextResult,
  SlackMessageReaction,
  SlackTodoItem,
} from '../../../shared/types';
import { extractSlackMessageText } from '../blocks-text';
import { redactSlackTokens } from '../env';
import {
  evaluateSlackMessage,
  extractMyReplyWatermark,
  inferChannelType,
  parseSlackTsToMicros,
  resolveCandidateReplyScopeKeys,
  type MyReplyWatermarkInput,
} from '../filter';
import type { InsertTodoInput } from '../store';
import type { SlackDirectoryService } from './directory';
import type { SlackHttpClient } from './http-client';
import {
  BoundedTtlCache,
  buildSlackPermalink,
  CACHE_MAX_ENTRIES,
  ConversationsHistoryResponseSchema,
  ConversationsListResponseSchema,
  extractSlackFilesFromRaw,
  extractSlackReactionsFromRaw,
  extractThreadTsFromPermalink,
  formatMessageTime,
  MAX_EXACT_REPLY_CHECKS,
  MAX_SEARCH_PAGES,
  REPLY_CHECK_CACHE_TTL_MS,
  SEARCH_PAGE_SIZE,
  SearchMessagesResponseSchema,
  SlackRateLimitError,
  toPublicSlackFileAttachment,
  type HistoryMessage,
  type SearchMatch,
  type StoredSlackFileAttachment,
  type SyncMissedResult,
} from './schemas';

export interface SyncMissedMessagesParams {
  myUserId: string;
  workspaceUrl: string;
  oldestTs: number;
  allowedBotIds?: ReadonlySet<string>;
  mutedChannelIds?: ReadonlySet<string>;
  mutedBotIds?: ReadonlySet<string>;
  getExistingDedupKeys?: (keys: readonly string[]) => ReadonlySet<string>;
  getEmptyTextDedupKeys?: (keys: readonly string[]) => ReadonlySet<string>;
  getPersistedWatermarks?: (scopeKeys: readonly string[]) => ReadonlyMap<string, number>;
}

export interface GetTodoContextOptions {
  onContextFiles?: (files: readonly StoredSlackFileAttachment[]) => void;
  onTargetReactions?: (reactions: readonly SlackMessageReaction[]) => void;
  onTargetFiles?: (files: readonly StoredSlackFileAttachment[]) => void;
  onTargetText?: (payload: {
    text: string;
    displayText: string;
    files: readonly StoredSlackFileAttachment[];
    hasFiles: boolean;
  }) => void;
  myUserId?: string | null;
}

export interface SingleMessageTextResult {
  text: string;
  files: StoredSlackFileAttachment[];
  hasFiles: boolean;
}

interface RawCandidate {
  dedupKey: string;
  source: 'dm' | 'mention';
  channelId: string;
  channelType: 'channel' | 'group' | 'im' | 'mpim';
  channelNameHint?: string;
  messageTs: string;
  messageMicros: number;
  threadTs: string | null;
  senderId: string;
  botId: string | null;
  usernameHint?: string;
  text: string;
  permalinkHint?: string;
  hasFiles: boolean;
  files: StoredSlackFileAttachment[];
  reactions: SlackMessageReaction[];
  messageCreatedAt: number;
}

export interface SlackSyncEngineDeps {
  http: SlackHttpClient;
  directory: SlackDirectoryService;
  now: () => number;
  getCustomEmojiMap?: () => Readonly<Record<string, string>>;
}

function resolveMatchChannelType(
  m: SearchMatch,
  channelId: string,
): 'channel' | 'group' | 'im' | 'mpim' {
  if (m.channel?.is_im) return 'im';
  if (m.channel?.is_mpim) return 'mpim';
  if (m.channel?.is_private) return 'group';
  return inferChannelType(undefined, channelId);
}

function recordWatermarkInMap(
  map: Map<string, MyReplyWatermarkInput>,
  wm: MyReplyWatermarkInput | null,
): void {
  if (!wm) return;
  const prev = map.get(wm.scopeKey);
  if (
    !prev ||
    wm.replyMicros > prev.replyMicros ||
    (wm.replyMicros === prev.replyMicros && prev.replyText.length === 0 && wm.replyText.length > 0)
  ) {
    map.set(wm.scopeKey, wm);
  }
}

function isCandidateRepliedByWatermark(
  candidate: RawCandidate,
  watermarkMicrosMap: ReadonlyMap<string, number>,
): boolean {
  if (candidate.messageMicros <= 0) return false;
  for (const key of resolveCandidateReplyScopeKeys(candidate)) {
    const wmMicros = watermarkMicrosMap.get(key);
    if (wmMicros !== undefined && wmMicros > candidate.messageMicros) {
      return true;
    }
  }
  return false;
}

const SYNC_READ_CONCURRENCY = 3;
const CONTEXT_MAP_CONCURRENCY = 4;

async function runBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const indexed = new Map<number, R>();
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown = null;

  const runWorker = async (): Promise<void> => {
    while (!hasError) {
      const idx = nextIndex;
      if (idx >= items.length) {
        return;
      }
      nextIndex += 1;
      const item = items[idx];
      if (item === undefined) {
        return;
      }
      try {
        const res = await worker(item, idx);
        indexed.set(idx, res);
      } catch (err: unknown) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (hasError) {
    throw firstError;
  }

  const ordered: R[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const value = indexed.get(i);
    if (value !== undefined) {
      ordered.push(value);
    }
  }
  return ordered;
}

export class SlackSyncEngine {
  private readonly http: SlackHttpClient;
  private readonly directory: SlackDirectoryService;
  private readonly now: () => number;
  private readonly getCustomEmojiMap?: () => Readonly<Record<string, string>>;
  private readonly replyCheckCache = new BoundedTtlCache<true>(
    CACHE_MAX_ENTRIES,
    REPLY_CHECK_CACHE_TTL_MS,
  );

  constructor(deps: SlackSyncEngineDeps) {
    this.http = deps.http;
    this.directory = deps.directory;
    this.now = deps.now;
    this.getCustomEmojiMap = deps.getCustomEmojiMap;
  }

  private async fetchSearchPages(params: {
    query: string;
    oldestTs: number;
    maxPages?: number;
  }): Promise<{
    ok: boolean;
    missingScope: boolean;
    matches: SearchMatch[];
    reachedWindowStart: boolean;
  }> {
    const maxPages = params.maxPages ?? MAX_SEARCH_PAGES;
    const allMatches: SearchMatch[] = [];
    let reachedWindowStart = false;

    for (let page = 1; page <= maxPages; page += 1) {
      const query: Record<string, string> = {
        query: params.query,
        sort: 'timestamp',
        sort_dir: 'desc',
        count: String(SEARCH_PAGE_SIZE),
      };
      if (page > 1) {
        query.page = String(page);
      }

      const res = await this.http.requestJson({
        method: 'search.messages',
        httpMethod: 'GET',
        query,
        schema: SearchMessagesResponseSchema,
      });

      if (!res.data.ok) {
        return {
          ok: false,
          missingScope: res.data.error === 'missing_scope',
          matches: allMatches,
          reachedWindowStart: false,
        };
      }

      const pageMatches = res.data.messages?.matches ?? [];
      allMatches.push(...pageMatches);

      let crossedOldest = false;
      for (const m of pageMatches) {
        const tsNum = Number(m.ts ?? '');
        if (Number.isFinite(tsNum) && tsNum > 0 && tsNum <= params.oldestTs) {
          crossedOldest = true;
          break;
        }
      }

      const totalPages = res.data.messages?.paging?.pages;
      const exhausted =
        pageMatches.length < SEARCH_PAGE_SIZE ||
        (typeof totalPages === 'number' && totalPages > 0 && page >= totalPages);

      if (crossedOldest || exhausted) {
        reachedWindowStart = true;
        break;
      }
    }

    return {
      ok: true,
      missingScope: false,
      matches: allMatches,
      reachedWindowStart,
    };
  }

  private harvestWatermarksFromMatches(
    matches: readonly SearchMatch[],
    myUserId: string,
    discoveredWatermarks: Map<string, MyReplyWatermarkInput>,
  ): void {
    for (const m of matches) {
      const channelId = m.channel?.id ?? '';
      const messageTs = m.ts ?? '';
      if (!channelId || !messageTs) continue;
      const channelType = resolveMatchChannelType(m, channelId);
      const threadTs = extractThreadTsFromPermalink(m.permalink, messageTs);
      recordWatermarkInMap(
        discoveredWatermarks,
        extractMyReplyWatermark(
          {
            type: 'message',
            channel: channelId,
            channel_type: channelType,
            user: m.user,
            text: extractSlackMessageText(m),
            ts: messageTs,
            thread_ts: threadTs ?? undefined,
          },
          myUserId,
        ),
      );
    }
  }

  private collectCandidatesFromMatches(
    matches: readonly SearchMatch[],
    forceImOnly: boolean,
    params: SyncMissedMessagesParams,
    rawCandidates: Map<string, RawCandidate>,
    discoveredWatermarks: Map<string, MyReplyWatermarkInput>,
  ): void {
    for (const m of matches) {
      const channelId = m.channel?.id ?? '';
      const messageTs = m.ts ?? '';
      if (!channelId || !messageTs) continue;
      const channelType = resolveMatchChannelType(m, channelId);
      const threadTs = extractThreadTsFromPermalink(m.permalink, messageTs);

      // Harvest self-replies from `is:dm` / `<@me>` results for free
      if (m.user === params.myUserId) {
        recordWatermarkInMap(
          discoveredWatermarks,
          extractMyReplyWatermark(
            {
              type: 'message',
              channel: channelId,
              channel_type: channelType,
              user: m.user,
              text: extractSlackMessageText(m),
              ts: messageTs,
              thread_ts: threadTs ?? undefined,
            },
            params.myUserId,
          ),
        );
        continue;
      }

      const tsNum = Number(messageTs);
      if (!Number.isFinite(tsNum) || tsNum <= params.oldestTs) continue;
      if (forceImOnly && channelType !== 'im') continue;

      const evaluated = evaluateSlackMessage(
        {
          type: 'message',
          channel: channelId,
          channel_type: channelType,
          user: m.user,
          bot_id: m.bot_id,
          text: extractSlackMessageText(m),
          ts: messageTs,
          thread_ts: threadTs ?? undefined,
          files: m.files,
        },
        params.myUserId,
        {
          allowedBotIds: params.allowedBotIds,
          mutedChannelIds: params.mutedChannelIds,
          mutedBotIds: params.mutedBotIds,
        },
      );
      if (!evaluated.matched) continue;

      const dedupKey = `${evaluated.channelId}:${evaluated.messageTs}`;
      if (rawCandidates.has(dedupKey)) continue;

      const reactions = extractSlackReactionsFromRaw(
        m.reactions,
        params.myUserId,
        this.getCustomEmojiMap?.(),
      );

      rawCandidates.set(dedupKey, {
        dedupKey,
        source: evaluated.source,
        channelId: evaluated.channelId,
        channelType: evaluated.channelType,
        channelNameHint: m.channel?.name,
        messageTs: evaluated.messageTs,
        messageMicros: parseSlackTsToMicros(evaluated.messageTs),
        threadTs: evaluated.threadTs,
        senderId: evaluated.senderId,
        botId: evaluated.botId,
        usernameHint: m.username,
        text: evaluated.text,
        permalinkHint: m.permalink,
        hasFiles: evaluated.hasFiles,
        files: evaluated.files,
        reactions,
        messageCreatedAt: evaluated.messageCreatedAt,
      });
    }
  }

  private async runSearchCollectionPhase(
    params: SyncMissedMessagesParams,
    rawCandidates: Map<string, RawCandidate>,
    discoveredWatermarks: Map<string, MyReplyWatermarkInput>,
  ): Promise<{ missingSearchScope: boolean; fromSearchCoveredWindow: boolean }> {
    let missingSearchScope = false;
    let fromSearchCoveredWindow = false;

    // 1. Mentions search (paginated up to MAX_SEARCH_PAGES, stops immediately at oldestTs)
    const mentionRes = await this.fetchSearchPages({
      query: `<@${params.myUserId}>`,
      oldestTs: params.oldestTs,
    });
    if (mentionRes.missingScope) {
      missingSearchScope = true;
    } else if (mentionRes.ok) {
      this.collectCandidatesFromMatches(
        mentionRes.matches,
        false,
        params,
        rawCandidates,
        discoveredWatermarks,
      );
    }

    // 2 & 3. Once `search:read` scope & rate limit are verified by the initial query,
    // run independent `is:dm` and `from:<@myUserId>` searches in bounded parallel (2).
    if (!missingSearchScope) {
      const [dmRes, myRepliesRes] = await Promise.all([
        this.fetchSearchPages({
          query: 'is:dm',
          oldestTs: params.oldestTs,
        }),
        this.fetchSearchPages({
          query: `from:<@${params.myUserId}>`,
          oldestTs: params.oldestTs,
        }),
      ]);

      if (dmRes.missingScope || myRepliesRes.missingScope) {
        missingSearchScope = true;
      } else {
        if (dmRes.ok) {
          this.collectCandidatesFromMatches(
            dmRes.matches,
            true,
            params,
            rawCandidates,
            discoveredWatermarks,
          );
        }
        if (myRepliesRes.ok) {
          this.harvestWatermarksFromMatches(
            myRepliesRes.matches,
            params.myUserId,
            discoveredWatermarks,
          );
          fromSearchCoveredWindow = myRepliesRes.reachedWindowStart;
        }
      }
    }

    return { missingSearchScope, fromSearchCoveredWindow };
  }

  private async runDmFallbackPhase(
    params: SyncMissedMessagesParams,
    rawCandidates: Map<string, RawCandidate>,
    discoveredWatermarks: Map<string, MyReplyWatermarkInput>,
  ): Promise<boolean> {
    const listRes = await this.http.requestJson({
      method: 'conversations.list',
      httpMethod: 'GET',
      query: {
        types: 'im',
        limit: '25',
        exclude_archived: 'true',
      },
      schema: ConversationsListResponseSchema,
    });

    if (!listRes.data.ok || !listRes.data.channels) {
      return false;
    }

    const channelHistories = await runBoundedConcurrency(
      listRes.data.channels,
      SYNC_READ_CONCURRENCY,
      async (ch) => {
        const histRes = await this.http.requestJson({
          method: 'conversations.history',
          httpMethod: 'GET',
          query: {
            channel: ch.id,
            oldest: String(params.oldestTs),
            limit: '25',
          },
          schema: ConversationsHistoryResponseSchema,
        });
        return { channelId: ch.id, histRes };
      },
    );

    for (const { channelId, histRes } of channelHistories) {
      if (!histRes.data.ok || !histRes.data.messages) continue;

      // Pass 1: harvest own replies in this DM for free
      for (const msg of histRes.data.messages) {
        recordWatermarkInMap(
          discoveredWatermarks,
          extractMyReplyWatermark(
            {
              type: msg.type ?? 'message',
              subtype: msg.subtype,
              hidden: msg.hidden,
              channel: channelId,
              channel_type: 'im',
              user: msg.user,
              bot_id: msg.bot_id,
              text: extractSlackMessageText(msg),
              ts: msg.ts,
              thread_ts: msg.thread_ts,
              files: msg.files,
            },
            params.myUserId,
          ),
        );
      }

      // Pass 2: collect incoming DM candidates
      for (const msg of histRes.data.messages) {
        const evaluated = evaluateSlackMessage(
          {
            type: msg.type ?? 'message',
            subtype: msg.subtype,
            hidden: msg.hidden,
            channel: channelId,
            channel_type: 'im',
            user: msg.user,
            bot_id: msg.bot_id,
            text: extractSlackMessageText(msg),
            ts: msg.ts,
            thread_ts: msg.thread_ts,
            files: msg.files,
          },
          params.myUserId,
          {
            allowedBotIds: params.allowedBotIds,
            mutedChannelIds: params.mutedChannelIds,
            mutedBotIds: params.mutedBotIds,
          },
        );
        if (!evaluated.matched) continue;
        const dedupKey = `${evaluated.channelId}:${evaluated.messageTs}`;
        if (rawCandidates.has(dedupKey)) continue;

        const reactions = extractSlackReactionsFromRaw(
          msg.reactions,
          params.myUserId,
          this.getCustomEmojiMap?.(),
        );

        rawCandidates.set(dedupKey, {
          dedupKey,
          source: evaluated.source,
          channelId: evaluated.channelId,
          channelType: 'im',
          messageTs: evaluated.messageTs,
          messageMicros: parseSlackTsToMicros(evaluated.messageTs),
          threadTs: evaluated.threadTs,
          senderId: evaluated.senderId,
          botId: evaluated.botId,
          text: evaluated.text,
          hasFiles: evaluated.hasFiles,
          files: evaluated.files,
          reactions,
          messageCreatedAt: evaluated.messageCreatedAt,
        });
      }
    }

    // DM history directly inspected every fetched DM channel
    return true;
  }

  private prefilterCandidates(
    params: SyncMissedMessagesParams,
    rawCandidates: Map<string, RawCandidate>,
    discoveredWatermarks: ReadonlyMap<string, MyReplyWatermarkInput>,
  ): {
    survivors: RawCandidate[];
    backfillCandidates: RawCandidate[];
    watermarkMicrosMap: Map<string, number>;
    skippedRepliedCount: number;
  } {
    const allDedupKeys = Array.from(rawCandidates.keys());
    const existingDedupKeys = params.getExistingDedupKeys
      ? params.getExistingDedupKeys(allDedupKeys)
      : new Set<string>();
    const emptyTextDedupKeys =
      existingDedupKeys.size > 0 && params.getEmptyTextDedupKeys
        ? params.getEmptyTextDedupKeys(Array.from(existingDedupKeys))
        : new Set<string>();

    const brandNewCandidates: RawCandidate[] = [];
    const backfillCandidates: RawCandidate[] = [];
    for (const candidate of rawCandidates.values()) {
      if (!existingDedupKeys.has(candidate.dedupKey)) {
        brandNewCandidates.push(candidate);
      } else if (
        emptyTextDedupKeys.has(candidate.dedupKey) &&
        (candidate.text.trim().length > 0 || candidate.hasFiles)
      ) {
        backfillCandidates.push(candidate);
      }
    }

    const neededScopeKeys = new Set<string>();
    for (const c of brandNewCandidates) {
      for (const key of resolveCandidateReplyScopeKeys(c)) {
        neededScopeKeys.add(key);
      }
    }

    const watermarkMicrosMap = new Map<string, number>();
    if (params.getPersistedWatermarks && neededScopeKeys.size > 0) {
      const persisted = params.getPersistedWatermarks(Array.from(neededScopeKeys));
      for (const [k, v] of persisted.entries()) {
        watermarkMicrosMap.set(k, v);
      }
    }
    for (const [k, wm] of discoveredWatermarks.entries()) {
      const prev = watermarkMicrosMap.get(k) ?? 0;
      if (wm.replyMicros > prev) {
        watermarkMicrosMap.set(k, wm.replyMicros);
      }
    }

    let skippedRepliedCount = 0;
    const survivors: RawCandidate[] = [];
    for (const c of brandNewCandidates) {
      if (isCandidateRepliedByWatermark(c, watermarkMicrosMap)) {
        skippedRepliedCount += 1;
      } else {
        survivors.push(c);
      }
    }

    return { survivors, backfillCandidates, watermarkMicrosMap, skippedRepliedCount };
  }

  private async verifyExactRepliesPhase(
    params: SyncMissedMessagesParams,
    survivors: readonly RawCandidate[],
    watermarkMicrosMap: Map<string, number>,
    discoveredWatermarks: Map<string, MyReplyWatermarkInput>,
  ): Promise<{ survivors: RawCandidate[]; extraSkippedCount: number }> {
    const scopesToCheck = new Map<
      string,
      { kind: 'dm' | 'thread'; channelId: string; rootTs: string | null; oldestTs: string }
    >();

    for (const c of survivors) {
      const isTopLevelDm = c.channelType === 'im' && c.threadTs === null;
      const rootTs = isTopLevelDm ? null : (c.threadTs ?? c.messageTs);
      const scopeKey = isTopLevelDm ? `dm:${c.channelId}` : `thread:${c.channelId}:${rootTs}`;
      if (this.replyCheckCache.get(scopeKey, this.now()) !== undefined) {
        continue;
      }
      const existing = scopesToCheck.get(scopeKey);
      if (!existing || parseSlackTsToMicros(c.messageTs) < parseSlackTsToMicros(existing.oldestTs)) {
        scopesToCheck.set(scopeKey, {
          kind: isTopLevelDm ? 'dm' : 'thread',
          channelId: c.channelId,
          rootTs,
          oldestTs: c.messageTs,
        });
      }
    }

    const boundedScopes = Array.from(scopesToCheck.entries()).slice(0, MAX_EXACT_REPLY_CHECKS);
    const checkResults = await runBoundedConcurrency(
      boundedScopes,
      SYNC_READ_CONCURRENCY,
      async ([scopeKey, scope]) => {
        const checkRes =
          scope.kind === 'dm'
            ? await this.http.requestJson({
                method: 'conversations.history',
                httpMethod: 'GET',
                query: {
                  channel: scope.channelId,
                  oldest: scope.oldestTs,
                  limit: '25',
                },
                schema: ConversationsHistoryResponseSchema,
              })
            : await this.http.requestJson({
                method: 'conversations.replies',
                httpMethod: 'GET',
                query: {
                  channel: scope.channelId,
                  ts: scope.rootTs ?? scope.oldestTs,
                  oldest: scope.oldestTs,
                  limit: '25',
                },
                schema: ConversationsHistoryResponseSchema,
              });

        this.replyCheckCache.set(scopeKey, true, this.now());
        return { scope, checkRes };
      },
    );

    for (const { scope, checkRes } of checkResults) {
      if (!checkRes.data.ok || !checkRes.data.messages) {
        continue;
      }

      for (const msg of checkRes.data.messages) {
        const wm = extractMyReplyWatermark(
          {
            type: msg.type ?? 'message',
            subtype: msg.subtype,
            hidden: msg.hidden,
            channel: scope.channelId,
            channel_type: scope.kind === 'dm' ? 'im' : undefined,
            user: msg.user,
            bot_id: msg.bot_id,
            text: extractSlackMessageText(msg),
            ts: msg.ts,
            thread_ts: msg.thread_ts,
            files: msg.files,
          },
          params.myUserId,
        );
        if (wm) {
          recordWatermarkInMap(discoveredWatermarks, wm);
          const prev = watermarkMicrosMap.get(wm.scopeKey) ?? 0;
          if (wm.replyMicros > prev) {
            watermarkMicrosMap.set(wm.scopeKey, wm.replyMicros);
          }
        }
      }
    }

    let extraSkippedCount = 0;
    const verifiedSurvivors: RawCandidate[] = [];
    for (const c of survivors) {
      if (isCandidateRepliedByWatermark(c, watermarkMicrosMap)) {
        extraSkippedCount += 1;
      } else {
        verifiedSurvivors.push(c);
      }
    }
    return { survivors: verifiedSurvivors, extraSkippedCount };
  }

  private async enrichSurvivorsPhase(
    survivors: readonly RawCandidate[],
    workspaceUrl: string,
  ): Promise<InsertTodoInput[]> {
    const enrichedItems = await runBoundedConcurrency(
      survivors,
      SYNC_READ_CONCURRENCY,
      async (c): Promise<InsertTodoInput> => {
        const resolvedSender = await this.directory.resolveUserName(c.senderId);
        const senderName =
          resolvedSender === c.senderId && c.usernameHint && c.usernameHint.trim().length > 0
            ? c.usernameHint.trim()
            : resolvedSender;
        const channelName =
          c.channelType === 'im'
            ? `DM · ${senderName}`
            : c.channelNameHint
              ? `#${c.channelNameHint}`
              : (await this.directory.resolveChannelInfo(c.channelId, c.channelType, senderName)).name;
        const displayText = await this.directory.enrichDisplayText(c.text);
        const permalink =
          c.permalinkHint ??
          buildSlackPermalink(workspaceUrl, c.channelId, c.messageTs, c.threadTs);

        return {
          source: c.source,
          channelId: c.channelId,
          channelName,
          channelType: c.channelType,
          messageTs: c.messageTs,
          threadTs: c.threadTs,
          senderId: c.senderId,
          senderName,
          botId: c.botId,
          text: c.text,
          displayText,
          permalink,
          hasFiles: c.hasFiles,
          files: c.files,
          reactions: c.reactions,
          messageCreatedAt: c.messageCreatedAt,
        };
      },
    );

    enrichedItems.sort((a, b) => a.messageCreatedAt - b.messageCreatedAt);
    return enrichedItems;
  }

  /**
   * Cache-aware, low-request offline catch-up sync:
   * 1. Bulk-fetches user's own replies (`from:<@myUserId>`) to populate monotonic reply watermarks
   * 2. Paginated `search.messages` for `<@myUserId>` and `is:dm` (stops immediately at `oldestTs`)
   * 3. Bounded `conversations.list(im)` fallback ONLY if `search:read` scope is missing
   * 4. Pre-filters existing SQLite `dedup_key`s & already-replied scopes BEFORE calling ANY
   *    `users.info` / `conversations.info` / `conversations.replies` API
   * 5. Bounded exact verification fallback ONLY when `from:` search did not cover `oldestTs`
   * 6. Immediately aborts on HTTP 429 / `ratelimited`
   */
  async syncMissedMessages(params: SyncMissedMessagesParams): Promise<SyncMissedResult> {
    const rawCandidates = new Map<string, RawCandidate>();
    const discoveredWatermarks = new Map<string, MyReplyWatermarkInput>();
    let skippedRepliedCount = 0;

    try {
      const searchPhase = await this.runSearchCollectionPhase(
        params,
        rawCandidates,
        discoveredWatermarks,
      );
      let fromSearchCoveredWindow = searchPhase.fromSearchCoveredWindow;

      if (searchPhase.missingSearchScope) {
        const dmFallbackCovered = await this.runDmFallbackPhase(
          params,
          rawCandidates,
          discoveredWatermarks,
        );
        if (dmFallbackCovered) {
          fromSearchCoveredWindow = true;
        }
      }

      const filtered = this.prefilterCandidates(params, rawCandidates, discoveredWatermarks);
      let survivors = filtered.survivors;
      skippedRepliedCount = filtered.skippedRepliedCount;

      if (!fromSearchCoveredWindow && survivors.length > 0) {
        const verified = await this.verifyExactRepliesPhase(
          params,
          survivors,
          filtered.watermarkMicrosMap,
          discoveredWatermarks,
        );
        survivors = verified.survivors;
        skippedRepliedCount += verified.extraSkippedCount;
      }

      const enrichedItems = await this.enrichSurvivorsPhase(
        [...survivors, ...filtered.backfillCandidates],
        params.workspaceUrl,
      );
      return {
        ok: true,
        items: enrichedItems,
        discoveredWatermarks: Array.from(discoveredWatermarks.values()),
        skippedRepliedCount,
        rateLimited: false,
      };
    } catch (err: unknown) {
      if (err instanceof SlackRateLimitError) {
        return {
          ok: false,
          items: [],
          discoveredWatermarks: Array.from(discoveredWatermarks.values()),
          skippedRepliedCount,
          rateLimited: true,
          message: err.message,
        };
      }
      return {
        ok: false,
        items: [],
        discoveredWatermarks: Array.from(discoveredWatermarks.values()),
        skippedRepliedCount,
        rateLimited: false,
        message: redactSlackTokens(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  /**
   * Fetches a single Slack message by `(channelId, messageTs, threadTs)` via `conversations.history`
   * or `conversations.replies` and extracts its Block Kit / attachment / plain text, strictly
   * verifying `msg.ts === messageTs` so neighbor messages are never mistaken for the target.
   */
  async fetchSingleMessageText(
    channelId: string,
    messageTs: string,
    threadTs: string | null,
  ): Promise<SingleMessageTextResult | null> {
    const cleanChannelId = channelId.trim();
    const cleanMessageTs = messageTs.trim();
    if (!cleanChannelId || !cleanMessageTs) {
      return null;
    }
    const cleanThreadTs = threadTs?.trim() ?? '';
    const effectiveThreadTs =
      cleanThreadTs.length > 0 && cleanThreadTs !== cleanMessageTs ? cleanThreadTs : null;

    try {
      const { data } =
        effectiveThreadTs !== null
          ? await this.http.requestJson({
              method: 'conversations.replies',
              httpMethod: 'GET',
              query: {
                channel: cleanChannelId,
                ts: effectiveThreadTs,
                oldest: cleanMessageTs,
                latest: cleanMessageTs,
                inclusive: 'true',
                limit: '10',
              },
              schema: ConversationsHistoryResponseSchema,
            })
          : await this.http.requestJson({
              method: 'conversations.history',
              httpMethod: 'GET',
              query: {
                channel: cleanChannelId,
                latest: cleanMessageTs,
                inclusive: 'true',
                limit: '1',
              },
              schema: ConversationsHistoryResponseSchema,
            });

      if (!data.ok || !Array.isArray(data.messages)) {
        return null;
      }

      const matched = data.messages.find((msg) => msg.ts === cleanMessageTs);
      if (!matched) {
        return null;
      }

      const text = extractSlackMessageText(matched);
      const files = extractSlackFilesFromRaw(matched.files);
      const hasFiles =
        matched.subtype === 'file_share' ||
        files.length > 0 ||
        (Array.isArray(matched.files) && matched.files.length > 0);
      return { text, files, hasFiles };
    } catch (err: unknown) {
      if (err instanceof SlackRateLimitError) {
        throw err;
      }
      return null;
    }
  }

  /**
   * Fetches thread replies (when threadTs or hasFiles is set) or recent channel/DM history.
   */
  async getTodoContext(
    item: SlackTodoItem,
    options?: GetTodoContextOptions,
  ): Promise<SlackContextResult> {
    const useThread = item.threadTs !== null || item.hasFiles;

    try {
      if (useThread) {
        const rootTs = item.threadTs ?? item.messageTs;
        const { data } = await this.http.requestJson({
          method: 'conversations.replies',
          httpMethod: 'GET',
          query: {
            channel: item.channelId,
            ts: rootTs,
            limit: '30',
          },
          schema: ConversationsHistoryResponseSchema,
        });
        if (!data.ok) {
          return {
            ok: false,
            message: `拉取线程上下文失败: ${redactSlackTokens(data.error ?? 'unknown')}`,
          };
        }

        const rawMsgs = data.messages ?? [];
        const messages = await this.mapContextMessages(rawMsgs, item.messageTs, options);
        return { ok: true, mode: 'thread', messages };
      }

      const { data } = await this.http.requestJson({
        method: 'conversations.history',
        httpMethod: 'GET',
        query: {
          channel: item.channelId,
          limit: '20',
        },
        schema: ConversationsHistoryResponseSchema,
      });
      if (!data.ok) {
        return {
          ok: false,
          message: `拉取频道上下文失败: ${redactSlackTokens(data.error ?? 'unknown')}`,
        };
      }

      const chronological = [...(data.messages ?? [])].reverse();
      const messages = await this.mapContextMessages(chronological, item.messageTs, options);
      return { ok: true, mode: 'channel', messages };
    } catch (err: unknown) {
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  private async mapContextMessages(
    rawMsgs: readonly HistoryMessage[],
    targetTs: string,
    options?: GetTodoContextOptions,
  ): Promise<SlackContextMessage[]> {
    const validMsgs = rawMsgs.filter((msg) => (msg.ts ?? '').length > 0);
    const myUserId = options?.myUserId ?? this.http.getCachedAuthUserId();
    const customEmojiMap = this.getCustomEmojiMap?.();
    const collectedStoredFiles: StoredSlackFileAttachment[] = [];

    const mapped = await runBoundedConcurrency(
      validMsgs,
      CONTEXT_MAP_CONCURRENCY,
      async (msg): Promise<SlackContextMessage> => {
        const ts = msg.ts ?? '';
        const senderName = msg.user
          ? await this.directory.resolveUserName(msg.user)
          : msg.username ?? 'Slack';
        const senderAvatarUrl = msg.user ? this.directory.getUserAvatarUrl(msg.user) : null;
        const extractedText = extractSlackMessageText(msg);
        const displayText = await this.directory.enrichDisplayText(extractedText);
        const storedFiles = extractSlackFilesFromRaw(msg.files);
        const hasFiles =
          msg.subtype === 'file_share' ||
          storedFiles.length > 0 ||
          (Array.isArray(msg.files) && msg.files.length > 0);
        if (storedFiles.length > 0) {
          collectedStoredFiles.push(...storedFiles);
        }
        const publicFiles = storedFiles.map(toPublicSlackFileAttachment);
        const reactions = extractSlackReactionsFromRaw(msg.reactions, myUserId, customEmojiMap);
        const isTarget = ts === targetTs;
        if (isTarget) {
          options?.onTargetReactions?.(reactions);
          if (storedFiles.length > 0) {
            options?.onTargetFiles?.(storedFiles);
          }
          if (extractedText.trim().length > 0 || hasFiles) {
            options?.onTargetText?.({
              text: extractedText,
              displayText,
              files: storedFiles,
              hasFiles,
            });
          }
        }
        const filesSuffix =
          Array.isArray(msg.files) && msg.files.length > 0
            ? `${displayText ? '\n' : ''}[附件 ×${msg.files.length}]`
            : '';
        return {
          ts,
          time: formatMessageTime(ts),
          senderName,
          senderAvatarUrl,
          text: `${displayText}${filesSuffix}` || '(空消息)',
          isTarget,
          ...(publicFiles.length > 0 ? { files: publicFiles } : {}),
          ...(reactions.length > 0 ? { reactions } : {}),
        };
      },
    );

    if (collectedStoredFiles.length > 0) {
      options?.onContextFiles?.(collectedStoredFiles);
    }

    return mapped;
  }
}
