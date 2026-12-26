import { z } from 'zod';
import { stripEmojiSkinTone } from '../../../shared/slack-emoji';
import {
  SlackReactionOptionSchema,
  type SlackMessageReaction,
} from '../../../shared/types';
import {
  classifyAllowedSlackFileUrl,
  extractSlackFilesFromRaw,
  isSafeSlackFileUrl,
  STRICT_PREVIEW_IMAGE_MIMES,
  StoredSlackFileAttachmentSchema,
  toPublicSlackFileAttachment,
  type ClassifiedSlackFileUrl,
  type StoredSlackFileAttachment,
} from '../files';
import { parseSlackTsToMs, type MyReplyWatermarkInput } from '../filter';
import type {
  InsertTodoInput,
  SlackDirectoryUser,
  SlackDirectoryUserGroup,
} from '../store';

export {
  classifyAllowedSlackFileUrl,
  extractSlackFilesFromRaw,
  isSafeSlackFileUrl,
  STRICT_PREVIEW_IMAGE_MIMES,
  StoredSlackFileAttachmentSchema,
  toPublicSlackFileAttachment,
  type ClassifiedSlackFileUrl,
  type StoredSlackFileAttachment,
};

export const SLACK_API_BASE = 'https://slack.com/api';
export const DEFAULT_API_TIMEOUT_MS = 15_000;
export const CACHE_MAX_ENTRIES = 1000;
export const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour L1 memory cache
export const ENTITY_PERSIST_TTL_MS = 24 * 60 * 60 * 1000; // 24 hour L2 SQLite cache
export const DIRECTORY_FRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 day local directory freshness
export const NEGATIVE_MISS_TTL_MS = 10 * 60 * 1000; // 10 min miss cooldown
export const REPLY_CHECK_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min negative check cache
export const SEARCH_PAGE_SIZE = 100;
export const MAX_SEARCH_PAGES = 3;
export const MAX_EXACT_REPLY_CHECKS = 10;
export const MAX_USER_LIST_PAGES = 5;
export const FREQUENT_REACTIONS_TTL_MS = 6 * 60 * 60 * 1000; // 6h SQLite cache for personal frequent reactions
export const MAX_REACTIONS_LIST_PAGES = 2; // 200 most recent reacted items
export const MAX_FREQUENT_REACTIONS = 16;
export const MAX_CUSTOM_EMOJIS_CACHED = 500;

export const REQUIRED_USER_SCOPES = [
  'channels:history',
  'groups:history',
  'im:history',
  'chat:write',
] as const;

export const RECOMMENDED_USER_SCOPES = [
  'users:read',
  'usergroups:read',
  'channels:read',
  'groups:read',
  'im:read',
  'mpim:read',
  'mpim:history',
  'search:read',
  'files:read',
  'reactions:read',
  'reactions:write',
  'emoji:read',
] as const;

export interface SlackPersistentCache {
  get(cacheKey: string, nowMs: number): unknown;
  set(cacheKey: string, value: unknown, ttlMs: number, nowMs: number): void;
}

export interface SlackDirectoryAdapter {
  getUser(userId: string): SlackDirectoryUser | null;
  upsertUser(user: SlackDirectoryUser, nowMs: number): void;
  upsertUsersBatch(users: readonly SlackDirectoryUser[], nowMs: number): number;
  getUserGroup(groupId: string): SlackDirectoryUserGroup | null;
  upsertUserGroup(group: SlackDirectoryUserGroup, nowMs: number): void;
  upsertUserGroupsBatch(groups: readonly SlackDirectoryUserGroup[], nowMs: number): number;
}

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
  body?: ReadableStream<Uint8Array> | null;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    redirect?: 'follow' | 'manual' | 'error';
    signal?: AbortSignal;
  },
) => Promise<FetchLikeResponse>;

export interface SlackApiClientOptions {
  userToken: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  persistentCache?: SlackPersistentCache;
  directory?: SlackDirectoryAdapter;
}

export interface SlackAuthIdentity {
  userId: string;
  userLabel: string;
  team: string;
  teamId: string;
  workspaceUrl: string;
  scopes: string[];
}

export interface SlackPostMessageInput {
  channelId: string;
  channelType: string;
  messageTs: string;
  threadTs: string | null;
  text: string;
  sendToMainChannel: boolean;
  confirmed: boolean;
}

export interface SlackAddReactionInput {
  channelId: string;
  messageTs: string;
  emoji: string;
  confirmed: boolean;
}

export interface SyncMissedResult {
  ok: boolean;
  items: InsertTodoInput[];
  discoveredWatermarks: MyReplyWatermarkInput[];
  skippedRepliedCount: number;
  rateLimited: boolean;
  message?: string;
}

export interface CachedChannelEntry {
  name: string;
  channelType: 'channel' | 'group' | 'im' | 'mpim';
  dmUserId?: string;
}

/**
 * Bounded TTL cache (max 1,000 entries, 1h TTL) to prevent unbounded memory growth
 * in the long-lived Electron main process.
 */
export class BoundedTtlCache<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number }>();

  constructor(
    private readonly maxEntries: number = CACHE_MAX_ENTRIES,
    private readonly ttlMs: number = CACHE_TTL_MS,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string, nowMs: number = Date.now()): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAt <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V, nowMs: number = Date.now()): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, { value, expiresAt: nowMs + this.ttlMs });
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export class SlackRateLimitError extends Error {
  constructor(readonly retryAfterSec: number | null) {
    super(
      retryAfterSec !== null
        ? `Slack API 触发限流 (429)，建议 ${retryAfterSec}s 后重试`
        : 'Slack API 触发限流 (429)',
    );
    this.name = 'SlackRateLimitError';
  }
}

export const BaseSlackResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
});

export const AuthTestResponseSchema = BaseSlackResponseSchema.extend({
  user_id: z.string().optional(),
  user: z.string().optional(),
  team: z.string().optional(),
  team_id: z.string().optional(),
  url: z.string().optional(),
});

export const ConnectionsOpenResponseSchema = BaseSlackResponseSchema.extend({
  url: z.string().optional(),
});

export const SlackUserProfileSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  real_name: z.string().optional(),
  is_bot: z.boolean().optional(),
  profile: z
    .object({
      display_name: z.string().optional(),
      real_name: z.string().optional(),
      image_72: z.string().optional(),
      image_48: z.string().optional(),
      image_192: z.string().optional(),
      image_32: z.string().optional(),
    })
    .optional(),
});
export type SlackUserProfile = z.infer<typeof SlackUserProfileSchema>;

export const UsersInfoResponseSchema = BaseSlackResponseSchema.extend({
  user: SlackUserProfileSchema.optional(),
});

export const UsersListResponseSchema = BaseSlackResponseSchema.extend({
  members: z.array(SlackUserProfileSchema).optional(),
  response_metadata: z
    .object({
      next_cursor: z.string().optional(),
    })
    .optional(),
});

export const UserGroupsListResponseSchema = BaseSlackResponseSchema.extend({
  usergroups: z
    .array(
      z.object({
        id: z.string().optional(),
        handle: z.string().optional(),
        name: z.string().optional(),
      }),
    )
    .optional(),
});

export const ConversationsInfoResponseSchema = BaseSlackResponseSchema.extend({
  channel: z
    .object({
      id: z.string().optional(),
      name: z.string().optional(),
      is_im: z.boolean().optional(),
      is_mpim: z.boolean().optional(),
      is_private: z.boolean().optional(),
      user: z.string().optional(),
    })
    .optional(),
});

export const ReactionItemEntrySchema = z.object({
  name: z.string(),
  users: z.array(z.string()).optional(),
  count: z.number().optional(),
});

export const SearchMatchSchema = z.object({
  ts: z.string().optional(),
  text: z.string().optional(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  username: z.string().optional(),
  permalink: z.string().optional(),
  files: z.array(z.unknown()).optional(),
  blocks: z.array(z.unknown()).optional(),
  attachments: z.array(z.unknown()).optional(),
  reactions: z.array(ReactionItemEntrySchema).optional(),
  channel: z
    .object({
      id: z.string().optional(),
      name: z.string().optional(),
      is_im: z.boolean().optional(),
      is_mpim: z.boolean().optional(),
      is_private: z.boolean().optional(),
    })
    .optional(),
});
export type SearchMatch = z.infer<typeof SearchMatchSchema>;

export const SearchMessagesResponseSchema = BaseSlackResponseSchema.extend({
  messages: z
    .object({
      matches: z.array(SearchMatchSchema).optional(),
      paging: z
        .object({
          page: z.number().optional(),
          pages: z.number().optional(),
        })
        .optional(),
    })
    .optional(),
});

export const CachedUserSchema = z.object({
  name: z.string().min(1),
});

export const CachedChannelSchema = z.object({
  name: z.string().min(1),
  channelType: z.enum(['channel', 'group', 'im', 'mpim']),
  dmUserId: z.string().optional(),
});

export const ConversationsListResponseSchema = BaseSlackResponseSchema.extend({
  channels: z
    .array(
      z.object({
        id: z.string(),
        user: z.string().optional(),
        is_im: z.boolean().optional(),
      }),
    )
    .optional(),
});

export const HistoryMessageSchema = z.object({
  type: z.string().optional(),
  subtype: z.string().optional(),
  hidden: z.boolean().optional(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
  reply_count: z.number().int().nonnegative().optional(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  username: z.string().optional(),
  bot_profile: z
    .object({
      name: z.string().optional(),
      icons: z
        .object({
          image_72: z.string().optional(),
          image_48: z.string().optional(),
          image_36: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  text: z.string().optional(),
  files: z.array(z.unknown()).optional(),
  blocks: z.array(z.unknown()).optional(),
  attachments: z.array(z.unknown()).optional(),
  reactions: z.array(ReactionItemEntrySchema).optional(),
});
export type HistoryMessage = z.infer<typeof HistoryMessageSchema>;

export const ConversationsHistoryResponseSchema = BaseSlackResponseSchema.extend({
  messages: z.array(HistoryMessageSchema).optional(),
});

export const PostMessageResponseSchema = BaseSlackResponseSchema.extend({
  ts: z.string().optional(),
  channel: z.string().optional(),
});

export const ReactionsListItemSchema = z.object({
  message: z.object({ reactions: z.array(ReactionItemEntrySchema).optional() }).optional(),
  file: z.object({ reactions: z.array(ReactionItemEntrySchema).optional() }).optional(),
  comment: z.object({ reactions: z.array(ReactionItemEntrySchema).optional() }).optional(),
});

export const ReactionsListResponseSchema = BaseSlackResponseSchema.extend({
  items: z.array(ReactionsListItemSchema).optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});

export const EmojiListResponseSchema = BaseSlackResponseSchema.extend({
  emoji: z.record(z.string(), z.string()).optional(),
});

export const CachedFrequentReactionsSchema = z.object({
  reactions: z.array(SlackReactionOptionSchema),
  customEmojis: z.record(z.string(), z.string().url()).default({}),
  hasCustomEmojiImages: z.boolean(),
  scannedItems: z.number().int().nonnegative(),
});
export type CachedFrequentReactionsPayload = z.infer<typeof CachedFrequentReactionsSchema>;

export function isSafeSlackAvatarUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'slack-edge.com' ||
      host.endsWith('.slack-edge.com') ||
      host === 'secure.gravatar.com' ||
      host === 'www.gravatar.com' ||
      host === 'gravatar.com' ||
      host.endsWith('.wp.com')
    );
  } catch {
    return false;
  }
}

export function extractSlackUserAvatar(user: SlackUserProfile): string | null {
  const candidates = [
    user.profile?.image_72,
    user.profile?.image_48,
    user.profile?.image_192,
    user.profile?.image_32,
  ];
  for (const url of candidates) {
    const trimmed = url?.trim();
    if (trimmed && isSafeSlackAvatarUrl(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export function formatSlackUserDisplay(user: SlackUserProfile, fallbackId: string): string {
  return (
    user.profile?.display_name?.trim() ||
    user.profile?.real_name?.trim() ||
    user.real_name?.trim() ||
    user.name?.trim() ||
    fallbackId
  );
}

export function isSafeSlackEmojiImageUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === 'emoji.slack-edge.com' || host === 'a.slack-edge.com';
  } catch {
    return false;
  }
}

/**
 * Strips leading/trailing colons from Slack emoji shortcodes (e.g. ':eyes:' -> 'eyes').
 */
export function normalizeEmojiShortcode(rawEmoji: string): string {
  return rawEmoji.trim().replace(/^:+|:+$/g, '').trim();
}

const MAX_EXTRACTED_REACTIONS = 50;

/**
 * Extracts normalized message reactions (with `reactedByMe` and optional safe custom `imageUrl`)
 * from raw Slack `reactions[]` arrays.
 */
export function extractSlackReactionsFromRaw(
  rawReactions: unknown,
  myUserId?: string | null,
  customEmojiMap?: Readonly<Record<string, string>>,
): SlackMessageReaction[] {
  if (!Array.isArray(rawReactions) || rawReactions.length === 0) {
    return [];
  }
  const normalizedMyId = myUserId?.trim() || null;
  const out: SlackMessageReaction[] = [];
  const seen = new Set<string>();

  for (const raw of rawReactions) {
    if (out.length >= MAX_EXTRACTED_REACTIONS) {
      break;
    }
    const parsed = ReactionItemEntrySchema.safeParse(raw);
    if (!parsed.success) {
      continue;
    }
    const emoji = normalizeEmojiShortcode(parsed.data.name);
    if (emoji.length === 0 || emoji.length > 64 || seen.has(emoji)) {
      continue;
    }
    const users = Array.isArray(parsed.data.users) ? parsed.data.users : [];
    const count =
      typeof parsed.data.count === 'number' &&
      Number.isFinite(parsed.data.count) &&
      parsed.data.count > 0
        ? Math.floor(parsed.data.count)
        : users.length;
    if (count <= 0) {
      continue;
    }
    seen.add(emoji);

    const reactedByMe = normalizedMyId !== null && users.includes(normalizedMyId);
    const customUrl = customEmojiMap?.[stripEmojiSkinTone(emoji)];
    const safeImageUrl =
      typeof customUrl === 'string' && isSafeSlackEmojiImageUrl(customUrl)
        ? customUrl
        : undefined;

    out.push({
      emoji,
      count,
      reactedByMe,
      ...(safeImageUrl ? { imageUrl: safeImageUrl } : {}),
    });
  }

  return out;
}

/**
 * Extracts `thread_ts` query parameter from a Slack permalink if present and distinct from messageTs.
 */
export function extractThreadTsFromPermalink(
  permalink: string | null | undefined,
  messageTs: string,
): string | null {
  if (!permalink) return null;
  try {
    const parsed = new URL(permalink);
    const threadTs = parsed.searchParams.get('thread_ts')?.trim();
    if (threadTs && threadTs.length > 0 && threadTs !== messageTs) {
      return threadTs;
    }
  } catch {
    // Ignore malformed permalink
  }
  return null;
}

/**
 * Builds a fallback Slack web permalink when API response does not include one.
 */
export function buildSlackPermalink(
  workspaceUrl: string | null | undefined,
  channelId: string,
  messageTs: string,
  threadTs: string | null,
): string | null {
  if (!workspaceUrl || workspaceUrl.trim().length === 0) {
    return null;
  }
  const base = workspaceUrl.replace(/\/+$/, '');
  const compactTs = messageTs.replace('.', '');
  const url = `${base}/archives/${encodeURIComponent(channelId)}/p${compactTs}`;
  if (threadTs) {
    return `${url}?thread_ts=${encodeURIComponent(threadTs)}&cid=${encodeURIComponent(channelId)}`;
  }
  return url;
}

export function formatMessageTime(ts: string): string {
  const ms = parseSlackTsToMs(ts);
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Computes the exact `thread_ts` payload field for `chat.postMessage`:
 * - 1v1 DM (`channelType === 'im'`): only pass `thread_ts` when the original message is already inside a thread.
 * - Channels/groups/MPIM: default to `threadTs ?? messageTs` unless `sendToMainChannel` is explicitly true.
 */
export function resolveReplyThreadTs(params: {
  channelType: string;
  messageTs: string;
  threadTs: string | null;
  sendToMainChannel: boolean;
}): string | undefined {
  if (params.channelType === 'im') {
    return params.threadTs ?? undefined;
  }
  if (params.sendToMainChannel) {
    return undefined;
  }
  return params.threadTs ?? params.messageTs;
}
