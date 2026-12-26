import type {
  SlackContextResult,
  SlackFrequentReactionsResult,
  SlackTodoItem,
} from '../../shared/types';
import { SlackDirectoryService } from './api/directory';
import { runSlackDoctor } from './api/doctor';
import { SlackHttpClient } from './api/http-client';
import { buildPresetReactionOptions, SlackReactionsService } from './api/reactions';
import {
  BoundedTtlCache,
  buildSlackPermalink,
  CACHE_MAX_ENTRIES,
  CACHE_TTL_MS,
  classifyAllowedSlackFileUrl,
  DEFAULT_API_TIMEOUT_MS,
  DIRECTORY_FRESH_TTL_MS,
  ENTITY_PERSIST_TTL_MS,
  extractSlackFilesFromRaw,
  extractSlackReactionsFromRaw,
  extractThreadTsFromPermalink,
  FREQUENT_REACTIONS_TTL_MS,
  isSafeSlackAvatarUrl,
  isSafeSlackFileUrl,
  MAX_CUSTOM_EMOJIS_CACHED,
  MAX_EXACT_REPLY_CHECKS,
  MAX_FREQUENT_REACTIONS,
  MAX_REACTIONS_LIST_PAGES,
  MAX_SEARCH_PAGES,
  MAX_USER_LIST_PAGES,
  NEGATIVE_MISS_TTL_MS,
  normalizeEmojiShortcode,
  RECOMMENDED_USER_SCOPES,
  REPLY_CHECK_CACHE_TTL_MS,
  REQUIRED_USER_SCOPES,
  resolveReplyThreadTs,
  SEARCH_PAGE_SIZE,
  SLACK_API_BASE,
  SlackRateLimitError,
  toPublicSlackFileAttachment,
  type FetchLike,
  type FetchLikeResponse,
  type SlackAddReactionInput,
  type SlackApiClientOptions,
  type SlackAuthIdentity,
  type SlackDirectoryAdapter,
  type SlackPersistentCache,
  type SlackPostMessageInput,
  type StoredSlackFileAttachment,
  type SyncMissedResult,
} from './api/schemas';
import {
  SlackSyncEngine,
  type FetchPermalinkPreviewResult,
  type FetchThreadByRefResult,
  type GetTodoContextOptions,
  type PermalinkMessagePreviewData,
  type PermalinkPreviewRef,
  type SingleMessageTextResult,
  type SyncMissedMessagesParams,
} from './api/sync-engine';

export {
  BoundedTtlCache,
  buildPresetReactionOptions,
  buildSlackPermalink,
  CACHE_MAX_ENTRIES,
  CACHE_TTL_MS,
  classifyAllowedSlackFileUrl,
  DEFAULT_API_TIMEOUT_MS,
  DIRECTORY_FRESH_TTL_MS,
  ENTITY_PERSIST_TTL_MS,
  extractSlackFilesFromRaw,
  extractSlackReactionsFromRaw,
  extractThreadTsFromPermalink,
  FREQUENT_REACTIONS_TTL_MS,
  isSafeSlackAvatarUrl,
  isSafeSlackFileUrl,
  MAX_CUSTOM_EMOJIS_CACHED,
  MAX_EXACT_REPLY_CHECKS,
  MAX_FREQUENT_REACTIONS,
  MAX_REACTIONS_LIST_PAGES,
  MAX_SEARCH_PAGES,
  MAX_USER_LIST_PAGES,
  NEGATIVE_MISS_TTL_MS,
  normalizeEmojiShortcode,
  RECOMMENDED_USER_SCOPES,
  REPLY_CHECK_CACHE_TTL_MS,
  REQUIRED_USER_SCOPES,
  resolveReplyThreadTs,
  runSlackDoctor,
  SEARCH_PAGE_SIZE,
  SLACK_API_BASE,
  SlackRateLimitError,
  toPublicSlackFileAttachment,
  type FetchLike,
  type FetchLikeResponse,
  type FetchPermalinkPreviewResult,
  type FetchThreadByRefResult,
  type GetTodoContextOptions,
  type PermalinkMessagePreviewData,
  type PermalinkPreviewRef,
  type SingleMessageTextResult,
  type SlackAddReactionInput,
  type SlackApiClientOptions,
  type SlackAuthIdentity,
  type SlackDirectoryAdapter,
  type SlackPersistentCache,
  type SlackPostMessageInput,
  type StoredSlackFileAttachment,
  type SyncMissedMessagesParams,
  type SyncMissedResult,
};

export class SlackApiClient {
  private readonly http: SlackHttpClient;
  private readonly directoryService: SlackDirectoryService;
  private readonly reactionsService: SlackReactionsService;
  private readonly syncEngine: SlackSyncEngine;

  constructor(options: SlackApiClientOptions) {
    const now = options.now ?? (() => Date.now());
    this.http = new SlackHttpClient({
      userToken: options.userToken,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
    this.directoryService = new SlackDirectoryService({
      http: this.http,
      now,
      persistentCache: options.persistentCache,
      directory: options.directory,
    });
    this.reactionsService = new SlackReactionsService({
      http: this.http,
      now,
      persistentCache: options.persistentCache,
    });
    this.syncEngine = new SlackSyncEngine({
      http: this.http,
      directory: this.directoryService,
      now,
      getCustomEmojiMap: () => this.reactionsService.getCachedCustomEmojiMap(),
    });
  }

  authTest(): Promise<
    { ok: true; identity: SlackAuthIdentity } | { ok: false; error: string }
  > {
    return this.http.authTest();
  }

  openSocketConnection(
    appToken: string,
  ): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    return this.http.openSocketConnection(appToken);
  }

  syncUserDirectory(): Promise<{ ok: boolean; count: number; missingScope?: boolean }> {
    return this.directoryService.syncUserDirectory();
  }

  syncUserGroupsDirectory(): Promise<{ ok: boolean; count: number; missingScope?: boolean }> {
    return this.directoryService.syncUserGroupsDirectory();
  }

  resolveUserGroupHandle(groupId: string): Promise<string | null> {
    return this.directoryService.resolveUserGroupHandle(groupId);
  }

  resolveUserName(userId: string): Promise<string> {
    return this.directoryService.resolveUserName(userId);
  }

  resolveChannelInfo(
    channelId: string,
    fallbackChannelType?: string,
    dmSenderName?: string,
  ): Promise<{ name: string; channelType: 'channel' | 'group' | 'im' | 'mpim' }> {
    return this.directoryService.resolveChannelInfo(channelId, fallbackChannelType, dmSenderName);
  }

  enrichDisplayText(rawText: string): Promise<string> {
    return this.directoryService.enrichDisplayText(rawText);
  }

  syncMissedMessages(params: SyncMissedMessagesParams): Promise<SyncMissedResult> {
    return this.syncEngine.syncMissedMessages(params);
  }

  fetchSingleMessageText(
    channelId: string,
    messageTs: string,
    threadTs: string | null,
  ): Promise<SingleMessageTextResult | null> {
    return this.syncEngine.fetchSingleMessageText(channelId, messageTs, threadTs);
  }

  getTodoContext(
    item: SlackTodoItem,
    options?: GetTodoContextOptions,
  ): Promise<SlackContextResult> {
    return this.syncEngine.getTodoContext(item, options);
  }

  fetchPermalinkPreview(ref: PermalinkPreviewRef): Promise<FetchPermalinkPreviewResult> {
    return this.syncEngine.fetchPermalinkPreview(ref);
  }

  getThreadContextByRef(
    ref: PermalinkPreviewRef,
    options?: GetTodoContextOptions,
  ): Promise<FetchThreadByRefResult> {
    return this.syncEngine.getThreadContextByRef(ref, options);
  }

  postMessage(
    input: SlackPostMessageInput,
  ): Promise<{ ok: true; ts: string | null } | { ok: false; message: string }> {
    return this.http.postMessage(input);
  }

  addReaction(
    input: SlackAddReactionInput,
  ): Promise<{ ok: true; alreadyReacted: boolean } | { ok: false; message: string }> {
    return this.reactionsService.addReaction(input);
  }

  removeReaction(
    input: SlackAddReactionInput,
  ): Promise<{ ok: true; alreadyAbsent: boolean } | { ok: false; message: string }> {
    return this.reactionsService.removeReaction(input);
  }

  getFrequentReactions(
    options: { forceRefresh?: boolean; maxPages?: number } = {},
  ): Promise<SlackFrequentReactionsResult> {
    return this.reactionsService.getFrequentReactions(options);
  }

  getCachedCustomEmojiMap(): Readonly<Record<string, string>> {
    return this.reactionsService.getCachedCustomEmojiMap();
  }

  fetchAuthenticatedFileBytes(
    rawUrl: string,
  ): Promise<
    { ok: true; bytes: Buffer; mimetype: string; size: number } | { ok: false; message: string }
  > {
    return this.http.fetchAuthenticatedFileBytes(rawUrl);
  }
}
