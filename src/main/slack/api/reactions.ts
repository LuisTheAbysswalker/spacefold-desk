import {
  CURATED_SLACK_REACTIONS,
  canonicalReactionKey,
  stripEmojiSkinTone,
} from '../../../shared/slack-emoji';
import type {
  SlackFrequentReactionsResult,
  SlackReactionOption,
} from '../../../shared/types';
import { redactSlackTokens } from '../env';
import type { SlackHttpClient } from './http-client';
import {
  BaseSlackResponseSchema,
  CachedFrequentReactionsSchema,
  DEFAULT_API_TIMEOUT_MS,
  EmojiListResponseSchema,
  FREQUENT_REACTIONS_TTL_MS,
  isSafeSlackEmojiImageUrl,
  MAX_CUSTOM_EMOJIS_CACHED,
  MAX_FREQUENT_REACTIONS,
  MAX_REACTIONS_LIST_PAGES,
  normalizeEmojiShortcode,
  ReactionsListResponseSchema,
  type CachedFrequentReactionsPayload,
  type SlackAddReactionInput,
  type SlackPersistentCache,
} from './schemas';

export function buildPresetReactionOptions(): SlackReactionOption[] {
  return CURATED_SLACK_REACTIONS.map((item) => ({
    emoji: item.emoji,
    count: 0,
    source: 'preset' as const,
  }));
}

function resolveCustomEmojiMetadata(
  rawName: string,
  emojiMap: Readonly<Record<string, string>>,
): { imageUrl?: string; aliasOf?: string } {
  const visited = new Set<string>();
  let current = stripEmojiSkinTone(rawName);
  for (let hop = 0; hop < 4; hop += 1) {
    if (!current || visited.has(current)) {
      break;
    }
    visited.add(current);
    const value = emojiMap[current];
    if (!value) {
      return hop > 0 ? { aliasOf: current } : {};
    }
    if (value.startsWith('alias:')) {
      current = stripEmojiSkinTone(value.slice('alias:'.length));
      continue;
    }
    if (isSafeSlackEmojiImageUrl(value)) {
      return { imageUrl: value };
    }
    return {};
  }
  return {};
}

function buildResolvedCustomEmojiUrls(
  emojiMap: Readonly<Record<string, string>>,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  let count = 0;
  for (const name of Object.keys(emojiMap)) {
    if (count >= MAX_CUSTOM_EMOJIS_CACHED) {
      break;
    }
    const clean = stripEmojiSkinTone(name);
    if (!clean) continue;
    const meta = resolveCustomEmojiMetadata(clean, emojiMap);
    if (meta.imageUrl) {
      resolved[clean] = meta.imageUrl;
      count += 1;
    }
  }
  return resolved;
}

function mergeFrequentWithPresets(
  frequent: readonly SlackReactionOption[],
): SlackReactionOption[] {
  const seenKeys = new Set<string>();
  const merged: SlackReactionOption[] = [];

  for (const item of frequent) {
    const key = canonicalReactionKey(item.emoji);
    if (!key || seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    merged.push(item);
    if (merged.length >= MAX_FREQUENT_REACTIONS) {
      break;
    }
  }

  for (const preset of buildPresetReactionOptions()) {
    const key = canonicalReactionKey(preset.emoji);
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    merged.push(preset);
  }

  return merged;
}

export interface SlackReactionsServiceDeps {
  http: SlackHttpClient;
  now: () => number;
  persistentCache?: SlackPersistentCache;
}

export class SlackReactionsService {
  private readonly http: SlackHttpClient;
  private readonly now: () => number;
  private readonly persistentCache?: SlackPersistentCache;
  private emojiListScopeMissing = false;
  private cachedFrequentReactions: {
    userId: string;
    payload: CachedFrequentReactionsPayload;
    expiresAt: number;
  } | null = null;

  constructor(deps: SlackReactionsServiceDeps) {
    this.http = deps.http;
    this.now = deps.now;
    this.persistentCache = deps.persistentCache;
  }

  /**
   * Adds a reaction emoji to a Slack message.
   * - Requires `confirmed === true`
   * - Strips leading/trailing colons (e.g. ':eyes:' -> 'eyes')
   * - Treats `already_reacted` as idempotent success
   */
  async addReaction(
    input: SlackAddReactionInput,
  ): Promise<{ ok: true; alreadyReacted: boolean } | { ok: false; message: string }> {
    if (input.confirmed !== true) {
      return { ok: false, message: '安全拦截：添加表情回应必须经过用户显式确认 (confirmed === true)' };
    }

    const name = normalizeEmojiShortcode(input.emoji);
    if (name.length === 0) {
      return { ok: false, message: '表情 shortcode 不能为空' };
    }

    try {
      const { data } = await this.http.requestJson({
        method: 'reactions.add',
        httpMethod: 'POST',
        jsonBody: {
          channel: input.channelId,
          timestamp: input.messageTs,
          name,
        },
        schema: BaseSlackResponseSchema,
        timeoutMs: DEFAULT_API_TIMEOUT_MS,
      });

      if (data.ok) {
        this.bumpLocalFrequentReaction(name);
        return { ok: true, alreadyReacted: false };
      }
      if (data.error === 'already_reacted') {
        return { ok: true, alreadyReacted: true };
      }
      return {
        ok: false,
        message: `添加表情失败: ${redactSlackTokens(data.error ?? 'unknown')}`,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  /**
   * Removes a reaction emoji from a Slack message.
   * - Requires `confirmed === true`
   * - Strictly `retries: 0` (single POST JSON attempt)
   * - Treats `no_reaction` as idempotent success
   */
  async removeReaction(
    input: SlackAddReactionInput,
  ): Promise<{ ok: true; alreadyAbsent: boolean } | { ok: false; message: string }> {
    if (input.confirmed !== true) {
      return { ok: false, message: '安全拦截：移除表情回应必须经过用户显式确认 (confirmed === true)' };
    }

    const name = normalizeEmojiShortcode(input.emoji);
    if (name.length === 0) {
      return { ok: false, message: '表情 shortcode 不能为空' };
    }

    try {
      const { data } = await this.http.requestJson({
        method: 'reactions.remove',
        httpMethod: 'POST',
        jsonBody: {
          channel: input.channelId,
          timestamp: input.messageTs,
          name,
        },
        schema: BaseSlackResponseSchema,
        timeoutMs: DEFAULT_API_TIMEOUT_MS,
      });

      if (data.ok) {
        return { ok: true, alreadyAbsent: false };
      }
      if (data.error === 'no_reaction') {
        return { ok: true, alreadyAbsent: true };
      }
      return {
        ok: false,
        message: `移除表情失败: ${redactSlackTokens(data.error ?? 'unknown')}`,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  /**
   * Returns the cached workspace custom emoji URL map (`shortcode -> https://...`)
   * from memory or persistent SQLite cache without making network requests.
   */
  getCachedCustomEmojiMap(): Readonly<Record<string, string>> {
    const nowMs = this.now();
    const userId = this.http.getCachedAuthUserId();
    if (
      this.cachedFrequentReactions &&
      this.cachedFrequentReactions.expiresAt > nowMs &&
      (!userId || this.cachedFrequentReactions.userId === userId)
    ) {
      return this.cachedFrequentReactions.payload.customEmojis;
    }
    if (userId && this.persistentCache) {
      const cacheKey = `frequent_reactions:v1:${userId}`;
      const persisted = CachedFrequentReactionsSchema.safeParse(
        this.persistentCache.get(cacheKey, nowMs),
      );
      if (persisted.success) {
        this.cachedFrequentReactions = {
          userId,
          payload: persisted.data,
          expiresAt: nowMs + FREQUENT_REACTIONS_TTL_MS,
        };
        return persisted.data.customEmojis;
      }
    }
    return {};
  }

  private bumpLocalFrequentReaction(emojiName: string): void {
    const userId = this.http.getCachedAuthUserId();
    if (!userId) {
      return;
    }
    const nowMs = this.now();
    const cacheKey = `frequent_reactions:v1:${userId}`;

    let current: CachedFrequentReactionsPayload | null = null;
    if (
      this.cachedFrequentReactions &&
      this.cachedFrequentReactions.userId === userId &&
      this.cachedFrequentReactions.expiresAt > nowMs
    ) {
      current = this.cachedFrequentReactions.payload;
    } else {
      const persisted = CachedFrequentReactionsSchema.safeParse(
        this.persistentCache?.get(cacheKey, nowMs),
      );
      if (persisted.success) {
        current = persisted.data;
      }
    }
    if (!current) {
      return;
    }

    const targetKey = canonicalReactionKey(emojiName);
    const frequentList: SlackReactionOption[] = [];
    let matched = false;

    for (const item of current.reactions) {
      if (canonicalReactionKey(item.emoji) === targetKey) {
        matched = true;
        frequentList.push({
          ...item,
          count: item.count + 1,
          source: 'frequent',
        });
      } else if (item.source === 'frequent') {
        frequentList.push(item);
      }
    }

    if (!matched) {
      const customImg = current.customEmojis[stripEmojiSkinTone(emojiName)];
      frequentList.push({
        emoji: emojiName,
        count: 1,
        ...(customImg ? { imageUrl: customImg } : {}),
        source: 'frequent',
      });
    }

    frequentList.sort((a, b) => b.count - a.count);
    const updatedPayload: CachedFrequentReactionsPayload = {
      ...current,
      reactions: mergeFrequentWithPresets(frequentList),
    };
    this.cachedFrequentReactions = {
      userId,
      payload: updatedPayload,
      expiresAt: nowMs + FREQUENT_REACTIONS_TTL_MS,
    };
    this.persistentCache?.set(cacheKey, updatedPayload, FREQUENT_REACTIONS_TTL_MS, nowMs);
  }

  /**
   * Fetches the authenticated user's frequently used Slack reactions from `reactions.list`
   * (plus workspace custom emoji images from `emoji.list` when `emoji:read` is granted),
   * backed by a 6-hour SQLite `entity_cache` so repeated inbox opens make 0 Slack calls.
   */
  async getFrequentReactions(
    options: { forceRefresh?: boolean; maxPages?: number } = {},
  ): Promise<SlackFrequentReactionsResult> {
    const forceRefresh = options.forceRefresh === true;
    const maxPages = Math.max(1, Math.min(options.maxPages ?? MAX_REACTIONS_LIST_PAGES, 4));
    const nowMs = this.now();

    let userId = this.http.getCachedAuthUserId();
    if (!userId) {
      const auth = await this.http.authTest();
      if (!auth.ok) {
        return {
          ok: false,
          message: `Slack auth.test 失败: ${auth.error}`,
          reactions: buildPresetReactionOptions(),
        };
      }
      userId = auth.identity.userId;
    }

    const cacheKey = `frequent_reactions:v1:${userId}`;
    if (!forceRefresh) {
      if (
        this.cachedFrequentReactions &&
        this.cachedFrequentReactions.userId === userId &&
        this.cachedFrequentReactions.expiresAt > nowMs
      ) {
        return {
          ok: true,
          ...this.cachedFrequentReactions.payload,
          fromCache: true,
        };
      }
      const persisted = CachedFrequentReactionsSchema.safeParse(
        this.persistentCache?.get(cacheKey, nowMs),
      );
      if (persisted.success) {
        this.cachedFrequentReactions = {
          userId,
          payload: persisted.data,
          expiresAt: nowMs + FREQUENT_REACTIONS_TTL_MS,
        };
        return {
          ok: true,
          ...persisted.data,
          fromCache: true,
        };
      }
    }

    const countsByKey = new Map<
      string,
      { emoji: string; count: number; firstSeenIdx: number }
    >();
    let cursor: string | undefined;
    let scannedItems = 0;

    // Fetch workspace custom emoji images in parallel with `reactions.list` pagination
    // (swallows errors internally so an early return from `reactions.list` never leaks unhandled rejections).
    const emojiTask: Promise<{
      emojiMap: Readonly<Record<string, string>>;
      customEmojis: Record<string, string>;
      hasCustomEmojiImages: boolean;
    }> =
      !this.emojiListScopeMissing || forceRefresh
        ? this.fetchCustomEmojiMap()
        : Promise.resolve({
            emojiMap: {},
            customEmojis: {},
            hasCustomEmojiImages: false,
          });

    try {
      for (let page = 0; page < maxPages; page += 1) {
        const query: Record<string, string> = {
          user: userId,
          count: '100',
          full: 'true',
        };
        if (cursor) {
          query.cursor = cursor;
        }
        const { data, rateLimited } = await this.http.requestJson({
          method: 'reactions.list',
          httpMethod: 'GET',
          query,
          schema: ReactionsListResponseSchema,
          timeoutMs: DEFAULT_API_TIMEOUT_MS,
        });
        if (rateLimited) {
          break;
        }
        if (!data.ok) {
          if (page === 0) {
            return {
              ok: false,
              message: `读取 Slack 常用表情失败: ${redactSlackTokens(data.error ?? 'unknown')}`,
              reactions: buildPresetReactionOptions(),
            };
          }
          break;
        }

        const pageItems = data.items ?? [];
        for (const item of pageItems) {
          scannedItems += 1;
          const rxns =
            item.message?.reactions ??
            item.file?.reactions ??
            item.comment?.reactions ??
            [];
          for (const rx of rxns) {
            if (!Array.isArray(rx.users) || !rx.users.includes(userId)) {
              continue;
            }
            const clean = normalizeEmojiShortcode(rx.name);
            if (!clean) {
              continue;
            }
            const key = canonicalReactionKey(clean);
            const existing = countsByKey.get(key);
            if (existing) {
              existing.count += 1;
            } else {
              countsByKey.set(key, {
                emoji: clean,
                count: 1,
                firstSeenIdx: scannedItems,
              });
            }
          }
        }

        const nextCursor = data.response_metadata?.next_cursor?.trim();
        if (!nextCursor) {
          break;
        }
        cursor = nextCursor;
      }

      const { emojiMap, customEmojis, hasCustomEmojiImages } = await emojiTask;

      const rankedFrequent: SlackReactionOption[] = Array.from(countsByKey.values())
        .sort((a, b) => b.count - a.count || a.firstSeenIdx - b.firstSeenIdx)
        .slice(0, MAX_FREQUENT_REACTIONS)
        .map((entry) => {
          const meta = resolveCustomEmojiMetadata(entry.emoji, emojiMap);
          return {
            emoji: entry.emoji,
            count: entry.count,
            ...(meta.imageUrl ? { imageUrl: meta.imageUrl } : {}),
            ...(meta.aliasOf ? { aliasOf: meta.aliasOf } : {}),
            source: 'frequent' as const,
          };
        });

      const payload: CachedFrequentReactionsPayload = {
        reactions: mergeFrequentWithPresets(rankedFrequent),
        customEmojis,
        hasCustomEmojiImages,
        scannedItems,
      };
      const stamp = this.now();
      this.cachedFrequentReactions = {
        userId,
        payload,
        expiresAt: stamp + FREQUENT_REACTIONS_TTL_MS,
      };
      this.persistentCache?.set(cacheKey, payload, FREQUENT_REACTIONS_TTL_MS, stamp);

      return {
        ok: true,
        ...payload,
        fromCache: false,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : String(err)),
        reactions: buildPresetReactionOptions(),
      };
    }
  }

  private async fetchCustomEmojiMap(): Promise<{
    emojiMap: Readonly<Record<string, string>>;
    customEmojis: Record<string, string>;
    hasCustomEmojiImages: boolean;
  }> {
    try {
      const { data: emojiData } = await this.http.requestJson({
        method: 'emoji.list',
        httpMethod: 'GET',
        schema: EmojiListResponseSchema,
        timeoutMs: DEFAULT_API_TIMEOUT_MS,
      });
      if (emojiData.ok && emojiData.emoji) {
        this.emojiListScopeMissing = false;
        return {
          emojiMap: emojiData.emoji,
          customEmojis: buildResolvedCustomEmojiUrls(emojiData.emoji),
          hasCustomEmojiImages: true,
        };
      }
      if (emojiData.error === 'missing_scope') {
        this.emojiListScopeMissing = true;
      }
    } catch {
      // Non-fatal: custom emojis still work cleanly via shortcode pills
    }
    return {
      emojiMap: {},
      customEmojis: {},
      hasCustomEmojiImages: false,
    };
  }
}
