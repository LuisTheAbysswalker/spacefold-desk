import { inferChannelType } from '../filter';
import type { SlackDirectoryUser, SlackDirectoryUserGroup } from '../store';
import type { SlackHttpClient } from './http-client';
import {
  BoundedTtlCache,
  CACHE_MAX_ENTRIES,
  CACHE_TTL_MS,
  CachedChannelSchema,
  CachedUserSchema,
  ConversationsInfoResponseSchema,
  DIRECTORY_FRESH_TTL_MS,
  ENTITY_PERSIST_TTL_MS,
  extractSlackUserAvatar,
  formatSlackUserDisplay,
  MAX_USER_LIST_PAGES,
  NEGATIVE_MISS_TTL_MS,
  UserGroupsListResponseSchema,
  UsersInfoResponseSchema,
  UsersListResponseSchema,
  type CachedChannelEntry,
  type SlackDirectoryAdapter,
  type SlackPersistentCache,
} from './schemas';

export interface SlackDirectoryServiceDeps {
  http: SlackHttpClient;
  now: () => number;
  persistentCache?: SlackPersistentCache;
  directory?: SlackDirectoryAdapter;
}

export class SlackDirectoryService {
  private readonly http: SlackHttpClient;
  private readonly now: () => number;
  private readonly persistentCache?: SlackPersistentCache;
  private readonly directory?: SlackDirectoryAdapter;
  private readonly userNameCache = new BoundedTtlCache<string>(CACHE_MAX_ENTRIES, CACHE_TTL_MS);
  private readonly userGroupCache = new BoundedTtlCache<string>(CACHE_MAX_ENTRIES, CACHE_TTL_MS);
  private readonly channelCache = new BoundedTtlCache<CachedChannelEntry>(
    CACHE_MAX_ENTRIES,
    CACHE_TTL_MS,
  );
  private readonly negativeMissCache = new BoundedTtlCache<true>(
    CACHE_MAX_ENTRIES,
    NEGATIVE_MISS_TTL_MS,
  );
  private userGroupsScopeMissing = false;

  constructor(deps: SlackDirectoryServiceDeps) {
    this.http = deps.http;
    this.now = deps.now;
    this.persistentCache = deps.persistentCache;
    this.directory = deps.directory;
  }

  getUserAvatarUrl(userId: string): string | null {
    return this.directory?.getUser(userId)?.avatarUrl ?? null;
  }

  /**
   * Synchronizes workspace users via paginated `users.list` (bounded to 5 pages = 1,000 users)
   * into the local SQLite `slack_users` table + hot L1 cache.
   */
  async syncUserDirectory(): Promise<{ ok: boolean; count: number; missingScope?: boolean }> {
    const collected: SlackDirectoryUser[] = [];
    let cursor = '';
    const stamp = this.now();

    try {
      for (let page = 0; page < MAX_USER_LIST_PAGES; page += 1) {
        const query: Record<string, string> = { limit: '200' };
        if (cursor) {
          query.cursor = cursor;
        }
        const { data } = await this.http.requestJson({
          method: 'users.list',
          httpMethod: 'GET',
          query,
          schema: UsersListResponseSchema,
          timeoutMs: 12_000,
        });
        if (!data.ok) {
          return {
            ok: false,
            count: collected.length,
            missingScope: data.error === 'missing_scope',
          };
        }

        const members = data.members ?? [];
        for (const m of members) {
          const uid = m.id?.trim();
          if (!uid) continue;
          const displayName = formatSlackUserDisplay(m, uid);
          collected.push({
            userId: uid,
            displayName,
            realName: m.profile?.real_name?.trim() || m.real_name?.trim() || null,
            username: m.name?.trim() || null,
            avatarUrl: extractSlackUserAvatar(m),
            isBot: Boolean(m.is_bot),
            updatedAt: stamp,
          });
          this.userNameCache.set(uid, displayName, stamp);
        }

        const nextCursor = data.response_metadata?.next_cursor?.trim() ?? '';
        if (!nextCursor) {
          break;
        }
        cursor = nextCursor;
      }

      if (collected.length > 0) {
        this.directory?.upsertUsersBatch(collected, stamp);
      }
      return { ok: true, count: collected.length };
    } catch {
      return { ok: false, count: collected.length };
    }
  }

  /**
   * Synchronizes Slack user groups (`<!subteam^S...>`) via `usergroups.list`
   * into the local SQLite `slack_usergroups` table + hot L1 cache.
   */
  async syncUserGroupsDirectory(): Promise<{ ok: boolean; count: number; missingScope?: boolean }> {
    if (this.userGroupsScopeMissing) {
      return { ok: false, count: 0, missingScope: true };
    }

    const stamp = this.now();
    try {
      const { data } = await this.http.requestJson({
        method: 'usergroups.list',
        httpMethod: 'GET',
        query: { include_disabled: 'true' },
        schema: UserGroupsListResponseSchema,
        timeoutMs: 10_000,
      });
      if (!data.ok) {
        if (data.error === 'missing_scope') {
          this.userGroupsScopeMissing = true;
          return { ok: false, count: 0, missingScope: true };
        }
        return { ok: false, count: 0 };
      }

      const groups: SlackDirectoryUserGroup[] = [];
      for (const ug of data.usergroups ?? []) {
        const groupId = ug.id?.trim();
        if (!groupId) continue;
        const handle = (ug.handle?.trim() ?? '').replace(/^@+/, '');
        const name = ug.name?.trim() || handle;
        const label = handle || name;
        if (!label) continue;
        groups.push({
          groupId,
          handle: handle || name,
          name: name || handle,
          updatedAt: stamp,
        });
        this.userGroupCache.set(groupId, label, stamp);
      }

      if (groups.length > 0) {
        this.directory?.upsertUserGroupsBatch(groups, stamp);
      }
      return { ok: true, count: groups.length };
    } catch {
      return { ok: false, count: 0 };
    }
  }

  async resolveUserGroupHandle(groupId: string): Promise<string | null> {
    const cleanId = groupId.trim();
    if (!cleanId) return null;

    const nowMs = this.now();
    const cached = this.userGroupCache.get(cleanId, nowMs);
    if (cached !== undefined) {
      return cached;
    }

    const dirHit = this.directory?.getUserGroup(cleanId);
    if (dirHit) {
      const label = dirHit.handle || dirHit.name;
      if (label) {
        this.userGroupCache.set(cleanId, label, nowMs);
        return label;
      }
    }

    if (
      !this.userGroupsScopeMissing &&
      this.negativeMissCache.get('usergroups:refresh', nowMs) === undefined
    ) {
      this.negativeMissCache.set('usergroups:refresh', true, nowMs);
      await this.syncUserGroupsDirectory();
      const postCache = this.userGroupCache.get(cleanId, this.now());
      if (postCache !== undefined) {
        return postCache;
      }
      const postDir = this.directory?.getUserGroup(cleanId);
      if (postDir) {
        const label = postDir.handle || postDir.name;
        if (label) {
          this.userGroupCache.set(cleanId, label, this.now());
          return label;
        }
      }
    }

    return null;
  }

  async resolveUserName(userId: string): Promise<string> {
    if (!userId) return 'Unknown';

    // Never waste a `users.info` call on a `S...` user group ID
    if (userId.startsWith('S')) {
      const groupHandle = await this.resolveUserGroupHandle(userId);
      return groupHandle ?? userId;
    }

    const nowMs = this.now();
    const cached = this.userNameCache.get(userId, nowMs);
    if (cached !== undefined && cached !== userId) {
      return cached;
    }

    const dirUser = this.directory?.getUser(userId);
    const hasResolvedDirName =
      dirUser !== null &&
      dirUser !== undefined &&
      dirUser.displayName.trim().length > 0 &&
      dirUser.displayName !== userId;
    if (hasResolvedDirName && nowMs - dirUser.updatedAt < DIRECTORY_FRESH_TTL_MS) {
      this.userNameCache.set(userId, dirUser.displayName, nowMs);
      return dirUser.displayName;
    }

    const persistedRaw = this.persistentCache?.get(`user:${userId}`, nowMs);
    const persisted = CachedUserSchema.safeParse(persistedRaw);
    if (persisted.success && persisted.data.name !== userId) {
      this.userNameCache.set(userId, persisted.data.name, nowMs);
      return persisted.data.name;
    }

    if (this.negativeMissCache.get(`user:${userId}`, nowMs) !== undefined) {
      return hasResolvedDirName ? dirUser.displayName : userId;
    }

    try {
      const { data } = await this.http.requestJson({
        method: 'users.info',
        httpMethod: 'GET',
        query: { user: userId },
        schema: UsersInfoResponseSchema,
        timeoutMs: 8000,
      });
      if (data.ok && data.user) {
        const display = formatSlackUserDisplay(data.user, userId);
        const stamp = this.now();
        if (display !== userId) {
          this.userNameCache.set(userId, display, stamp);
          this.directory?.upsertUser(
            {
              userId,
              displayName: display,
              realName: data.user.profile?.real_name?.trim() || data.user.real_name?.trim() || null,
              username: data.user.name?.trim() || null,
              avatarUrl: extractSlackUserAvatar(data.user),
              isBot: Boolean(data.user.is_bot),
              updatedAt: stamp,
            },
            stamp,
          );
          this.persistentCache?.set(
            `user:${userId}`,
            { name: display },
            ENTITY_PERSIST_TTL_MS,
            stamp,
          );
        } else {
          this.negativeMissCache.set(`user:${userId}`, true, stamp);
        }
        return display;
      }
      this.negativeMissCache.set(`user:${userId}`, true, this.now());
    } catch {
      // Fall back to stale directory entry or user ID on missing scope / transient error
    }

    return hasResolvedDirName ? dirUser.displayName : userId;
  }

  async resolveChannelInfo(
    channelId: string,
    fallbackChannelType?: string,
    dmSenderName?: string,
  ): Promise<{ name: string; channelType: 'channel' | 'group' | 'im' | 'mpim' }> {
    const nowMs = this.now();
    const cached = this.channelCache.get(channelId, nowMs);
    if (cached !== undefined) {
      return { name: cached.name, channelType: cached.channelType };
    }

    const persistedRaw = this.persistentCache?.get(`channel:${channelId}`, nowMs);
    const persisted = CachedChannelSchema.safeParse(persistedRaw);
    if (persisted.success) {
      this.channelCache.set(channelId, persisted.data, nowMs);
      return { name: persisted.data.name, channelType: persisted.data.channelType };
    }

    const inferredType = inferChannelType(fallbackChannelType, channelId);
    if (inferredType === 'im' && dmSenderName) {
      const entry: CachedChannelEntry = { name: `DM · ${dmSenderName}`, channelType: 'im' };
      this.channelCache.set(channelId, entry, nowMs);
      this.persistentCache?.set(`channel:${channelId}`, entry, ENTITY_PERSIST_TTL_MS, nowMs);
      return entry;
    }

    try {
      const { data } = await this.http.requestJson({
        method: 'conversations.info',
        httpMethod: 'GET',
        query: { channel: channelId },
        schema: ConversationsInfoResponseSchema,
        timeoutMs: 8000,
      });
      if (data.ok && data.channel) {
        const ch = data.channel;
        let channelType: 'channel' | 'group' | 'im' | 'mpim' = inferredType;
        if (ch.is_im) channelType = 'im';
        else if (ch.is_mpim) channelType = 'mpim';
        else if (ch.is_private) channelType = 'group';
        else channelType = 'channel';

        let name: string;
        if (channelType === 'im') {
          const peerName = dmSenderName ?? (ch.user ? await this.resolveUserName(ch.user) : channelId);
          name = `DM · ${peerName}`;
        } else {
          name = ch.name ? `#${ch.name}` : channelId;
        }
        const stamp = this.now();
        const entry: CachedChannelEntry = { name, channelType, dmUserId: ch.user };
        this.channelCache.set(channelId, entry, stamp);
        this.persistentCache?.set(`channel:${channelId}`, entry, ENTITY_PERSIST_TTL_MS, stamp);
        return { name, channelType };
      }
    } catch {
      // Fall back gracefully
    }

    const fallbackName = inferredType === 'im' ? `DM · ${dmSenderName ?? channelId}` : `#${channelId}`;
    return { name: fallbackName, channelType: inferredType };
  }

  async enrichDisplayText(rawText: string): Promise<string> {
    if (!rawText.includes('<@') && !rawText.includes('<!subteam^') && !rawText.includes('<#')) {
      return rawText;
    }

    const userIdsToResolve = new Set<string>();
    const groupIdsToResolve = new Set<string>();
    const channelIdsToResolve = new Set<string>();
    const nowMs = this.now();

    const sanitizeInlineLabel = (value: string): string => value.replace(/[<>|]/g, '').trim();
    const isResolvedInlineLabel = (
      id: string,
      rawLabel: string | undefined,
      prefix: '@' | '#',
    ): string => {
      const clean = rawLabel ? sanitizeInlineLabel(rawLabel) : '';
      if (!clean) return '';
      const bare = prefix === '@' ? clean.replace(/^@+/, '') : clean.replace(/^#+/, '');
      if (!bare || bare === id) {
        return '';
      }
      return bare;
    };

    // 1. Scan `<@U...>` / `<@W...>` user mentions and `<@S...>` search-rewritten user groups
    const mentionScanRe = /<@([A-Z0-9_]+)(?:\|([^>]*))?>/g;
    let match = mentionScanRe.exec(rawText);
    while (match !== null) {
      const id = match[1];
      const inlineLabel = match[2];
      if (id) {
        const resolvedInline = isResolvedInlineLabel(id, inlineLabel, '@');
        if (id.startsWith('S')) {
          if (resolvedInline) {
            this.userGroupCache.set(id, resolvedInline, nowMs);
            this.directory?.upsertUserGroup(
              { groupId: id, handle: resolvedInline, name: resolvedInline, updatedAt: nowMs },
              nowMs,
            );
          } else {
            groupIdsToResolve.add(id);
          }
        } else if (resolvedInline) {
          const existing = this.directory?.getUser(id);
          if (!existing || existing.displayName === id) {
            this.directory?.upsertUser(
              {
                userId: id,
                displayName: resolvedInline,
                realName: null,
                username: null,
                isBot: false,
                updatedAt: nowMs,
              },
              nowMs,
            );
          }
        } else {
          userIdsToResolve.add(id);
        }
      }
      match = mentionScanRe.exec(rawText);
    }

    // 2. Scan native `<!subteam^S...|@handle>` user group mentions
    const subteamScanRe = /<!subteam\^([A-Z0-9_]+)(?:\|([^>]*))?>/g;
    let subMatch = subteamScanRe.exec(rawText);
    while (subMatch !== null) {
      const gid = subMatch[1];
      const inlineLabel = subMatch[2];
      if (gid) {
        const resolvedInline = isResolvedInlineLabel(gid, inlineLabel, '@');
        if (resolvedInline) {
          this.userGroupCache.set(gid, resolvedInline, nowMs);
          this.directory?.upsertUserGroup(
            { groupId: gid, handle: resolvedInline, name: resolvedInline, updatedAt: nowMs },
            nowMs,
          );
        } else {
          groupIdsToResolve.add(gid);
        }
      }
      subMatch = subteamScanRe.exec(rawText);
    }

    // 3. Scan `<#C...>` channel mentions missing inline labels
    const channelScanRe = /<#([CG][A-Z0-9_]+)(?:\|([^>]*))?>/g;
    let chMatch = channelScanRe.exec(rawText);
    while (chMatch !== null) {
      const cid = chMatch[1];
      const inlineLabel = chMatch[2];
      if (cid && !isResolvedInlineLabel(cid, inlineLabel, '#')) {
        channelIdsToResolve.add(cid);
      }
      chMatch = channelScanRe.exec(rawText);
    }

    const resolvedUsers = new Map<string, string>();
    const resolvedGroups = new Map<string, string>();
    const resolvedChannels = new Map<string, string>();

    await Promise.all([
      ...Array.from(userIdsToResolve).map(async (uid) => {
        const name = sanitizeInlineLabel(await this.resolveUserName(uid));
        if (name && name !== uid) {
          resolvedUsers.set(uid, name);
        }
      }),
      ...Array.from(groupIdsToResolve).map(async (gid) => {
        const handle = await this.resolveUserGroupHandle(gid);
        const clean = handle ? sanitizeInlineLabel(handle).replace(/^@+/, '') : '';
        if (clean && clean !== gid) {
          resolvedGroups.set(gid, clean);
        }
      }),
      ...Array.from(channelIdsToResolve).map(async (cid) => {
        const info = await this.resolveChannelInfo(cid);
        const clean = sanitizeInlineLabel(info.name).replace(/^#+/, '');
        if (clean && clean !== cid) {
          resolvedChannels.set(cid, clean);
        }
      }),
    ]);

    // Preserve structured Slack `<@UID|Full Name>` & `<!subteam^SID|@handle>` tokens so
    // `slack-mrkdwn.tsx` renders multi-word names (e.g. `jordan wu`, `Noah(devon) Wu`) as ONE intact pill.
    // Leave unresolved tokens bare (`<@UID>`) rather than `<@UID|UID>` so future backfill retries automatically.
    return rawText
      .replace(/<@([A-Z0-9_]+)(?:\|([^>]*))?>/g, (_full, id: string, label?: string) => {
        const inlineLabel = isResolvedInlineLabel(id, label, '@');
        if (id.startsWith('S')) {
          const handle = inlineLabel || resolvedGroups.get(id) || '';
          return handle ? `<!subteam^${id}|@${handle}>` : `<!subteam^${id}>`;
        }
        const display = inlineLabel || resolvedUsers.get(id) || '';
        return display ? `<@${id}|${display}>` : `<@${id}>`;
      })
      .replace(/<!subteam\^([A-Z0-9_]+)(?:\|([^>]*))?>/g, (_full, gid: string, label?: string) => {
        const inlineLabel = isResolvedInlineLabel(gid, label, '@');
        const handle = inlineLabel || resolvedGroups.get(gid) || '';
        return handle ? `<!subteam^${gid}|@${handle}>` : `<!subteam^${gid}>`;
      })
      .replace(/<#([CG][A-Z0-9_]+)(?:\|([^>]*))?>/g, (_full, cid: string, label?: string) => {
        const inlineLabel = isResolvedInlineLabel(cid, label, '#');
        const resolved = inlineLabel || resolvedChannels.get(cid) || '';
        return resolved ? `<#${cid}|${resolved}>` : `<#${cid}>`;
      });
  }
}
