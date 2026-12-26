import { describe, expect, it, vi } from 'vitest';
import {
  BoundedTtlCache,
  extractSlackFilesFromRaw,
  extractSlackReactionsFromRaw,
  isSafeSlackAvatarUrl,
  normalizeEmojiShortcode,
  resolveReplyThreadTs,
  runSlackDoctor,
  SlackApiClient,
  type FetchLike,
  type FetchLikeResponse,
  type SlackDirectoryAdapter,
  type StoredSlackFileAttachment,
} from './api';
import type { SlackDirectoryUser } from './store';

function makeResponse(
  body: unknown,
  options: { status?: number; headers?: Record<string, string> } = {},
): FetchLikeResponse {
  const status = options.status ?? 200;
  const headersMap = new Map<string, string>();
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    headersMap.set(k.toLowerCase(), v);
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => headersMap.get(name.toLowerCase()) ?? null,
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('BoundedTtlCache and routing helpers', () => {
  it('enforces max capacity FIFO eviction and TTL expiry', () => {
    const cache = new BoundedTtlCache<string>(2, 1000);
    cache.set('a', '1', 100);
    cache.set('b', '2', 100);
    cache.set('c', '3', 100);

    expect(cache.size).toBe(2);
    expect(cache.get('a', 200)).toBeUndefined();
    expect(cache.get('b', 200)).toBe('2');
    expect(cache.get('c', 1200)).toBeUndefined(); // expired
  });

  it('routes 1v1 DM replies to main window unless already threaded, and channel replies to thread by default', () => {
    // 1v1 DM root message -> NO thread_ts
    expect(
      resolveReplyThreadTs({
        channelType: 'im',
        messageTs: '1700000001.000100',
        threadTs: null,
        sendToMainChannel: false,
      }),
    ).toBeUndefined();

    // 1v1 DM inside an existing thread -> preserve thread_ts
    expect(
      resolveReplyThreadTs({
        channelType: 'im',
        messageTs: '1700000002.000100',
        threadTs: '1700000001.000100',
        sendToMainChannel: false,
      }),
    ).toBe('1700000001.000100');

    // Public channel root message -> default reply in thread (messageTs)
    expect(
      resolveReplyThreadTs({
        channelType: 'channel',
        messageTs: '1700000003.000100',
        threadTs: null,
        sendToMainChannel: false,
      }),
    ).toBe('1700000003.000100');

    // Public channel explicit sendToMainChannel -> omit thread_ts
    expect(
      resolveReplyThreadTs({
        channelType: 'channel',
        messageTs: '1700000003.000100',
        threadTs: null,
        sendToMainChannel: true,
      }),
    ).toBeUndefined();

    expect(normalizeEmojiShortcode(':eyes:')).toBe('eyes');
    expect(normalizeEmojiShortcode('::+1::')).toBe('+1');

    // Slack avatar URL allowlist
    expect(isSafeSlackAvatarUrl('https://avatars.slack-edge.com/2025-01-01/123_72.jpg')).toBe(true);
    expect(isSafeSlackAvatarUrl('https://secure.gravatar.com/avatar/abc?s=72')).toBe(true);
    expect(isSafeSlackAvatarUrl('https://i0.wp.com/a.slack-edge.com/df10d/img/avatars/ava_0012-72.png')).toBe(true);
    expect(isSafeSlackAvatarUrl('http://avatars.slack-edge.com/insecure.jpg')).toBe(false);
    expect(isSafeSlackAvatarUrl('https://evil.example.com/phish.png')).toBe(false);
  });
});

describe('SlackApiClient safety redlines', () => {
  it('enforces confirmed === true and strictly retries: 0 on chat.postMessage', async () => {
    const fetchMock = vi.fn<FetchLike>().mockRejectedValue(new Error('network timeout'));
    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
    });

    // Unconfirmed write is blocked before hitting network
    const blocked = await client.postMessage({
      channelId: 'C1',
      channelType: 'channel',
      messageTs: '1700000001.000100',
      threadTs: null,
      text: 'hello',
      sendToMainChannel: false,
      confirmed: false,
    });
    expect(blocked.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Confirmed write that fails MUST NOT retry (exactly 1 fetch call!)
    const failed = await client.postMessage({
      channelId: 'C1',
      channelType: 'channel',
      messageTs: '1700000001.000100',
      threadTs: null,
      text: 'hello',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(failed.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends exact thread_ts payload for channel vs 1v1 DM', async () => {
    const bodies: unknown[] = [];
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      if (init?.body) {
        bodies.push(JSON.parse(init.body));
      }
      return makeResponse({ ok: true, ts: '1700000099.000100' });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
    });

    await client.postMessage({
      channelId: 'D999',
      channelType: 'im',
      messageTs: '1700000010.000100',
      threadTs: null,
      text: 'dm reply',
      sendToMainChannel: false,
      confirmed: true,
    });

    await client.postMessage({
      channelId: 'C888',
      channelType: 'channel',
      messageTs: '1700000020.000100',
      threadTs: null,
      text: 'channel reply',
      sendToMainChannel: false,
      confirmed: true,
    });

    expect(bodies[0]).toEqual({ channel: 'D999', text: 'dm reply' });
    expect(bodies[1]).toEqual({
      channel: 'C888',
      text: 'channel reply',
      thread_ts: '1700000020.000100',
    });
  });

  it('normalizes Markdown and attaches native Slack rich_text blocks for formatted replies', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      if (init?.body) {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return makeResponse({ ok: true, ts: '1700000123.000100' });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
    });

    const res = await client.postMessage({
      channelId: 'C888',
      channelType: 'channel',
      messageTs: '1700000020.000100',
      threadTs: null,
      text: '<@U1> **发布确认** [PR #747](https://github.com/org/repo/pull/747)\n- 构建通过\n> 22:00 执行',
      sendToMainChannel: false,
      confirmed: true,
    });

    expect(res.ok).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.text).toBe(
      '<@U1> *发布确认* <https://github.com/org/repo/pull/747|PR #747>\n- 构建通过\n> 22:00 执行',
    );
    expect(bodies[0]?.blocks).toMatchObject([
      {
        type: 'rich_text',
        elements: [
          { type: 'rich_text_section' },
          { type: 'rich_text_list', style: 'bullet' },
          { type: 'rich_text_quote' },
        ],
      },
    ]);
  });

  it('strips colons in addReaction and treats already_reacted as idempotent success', async () => {
    const bodies: string[] = [];
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      bodies.push(init?.body ?? '');
      return makeResponse({ ok: false, error: 'already_reacted' });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
    });

    const res = await client.addReaction({
      channelId: 'C1',
      messageTs: '1700000001.000100',
      emoji: ':white_check_mark:',
      confirmed: true,
    });
    expect(res).toEqual({ ok: true, alreadyReacted: true });
    expect(bodies[0]).toContain('"name":"white_check_mark"');
  });

  it('aborts syncMissedMessages immediately on HTTP 429 rate limit', async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      makeResponse({ ok: false, error: 'ratelimited' }, { status: 429, headers: { 'retry-after': '30' } }),
    );
    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
    });

    const res = await client.syncMissedMessages({
      myUserId: 'U0000TEST01',
      workspaceUrl: 'https://demo.slack.com',
      oldestTs: 1700000000,
    });

    expect(res.ok).toBe(false);
    expect(res.rateLimited).toBe(true);
    // Aborted right after the first 429 without firing a second search/list request
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('runSlackDoctor validates scopes and never leaks token strings', async () => {
    const secretUser = 'xoxp-999999-super-secret';
    const secretApp = 'xapp-1-A999-999-super-secret';
    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('auth.test')) {
        return makeResponse(
          { ok: true, user_id: 'U1', user: 'lu', team: 'Spacefold', url: 'https://sf.slack.com/' },
          { headers: { 'x-oauth-scopes': 'channels:history,groups:history,im:history,chat:write,users:read' } },
        );
      }
      if (url.includes('apps.connections.open')) {
        return makeResponse({ ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=abc' });
      }
      return makeResponse({ ok: false, error: `unexpected ${secretUser}` });
    });

    const report = await runSlackDoctor({
      env: {
        envFilePath: '/tmp/slack-mcp.env',
        envFileExists: true,
        appToken: secretApp,
        userToken: secretUser,
        appTokenValid: true,
        userTokenValid: true,
        dbPath: ':memory:',
        allowedBotIds: new Set(),
      },
      dbOk: true,
      externalListenerRunning: false,
      fetchImpl: fetchMock,
    });

    expect(report.ok).toBe(true);
    expect(report.envFilePath).toBe('/tmp/slack-mcp.env');
    expect(report.missingRequiredScopes).toEqual([]);
    expect(report.missingRecommendedScopes).toContain('search:read');
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('xoxp-');
    expect(serialized).not.toContain('xapp-');
  });

  it('pre-filters known dedup keys, skips replied DMs/threads via bulk from:<@me>, and reuses persistent L2 cache across client instances', async () => {
    const persistentBacking = new Map<string, { value: unknown; expiresAt: number }>();
    const persistentCache = {
      get: (key: string, nowMs: number) => {
        const hit = persistentBacking.get(key);
        return hit && hit.expiresAt > nowMs ? hit.value : undefined;
      },
      set: (key: string, value: unknown, ttlMs: number, nowMs: number) => {
        persistentBacking.set(key, { value, expiresAt: nowMs + ttlMs });
      },
    };

    const userInfoCalls: string[] = [];
    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('search.messages')) {
        const q = new URL(url).searchParams.get('query') ?? '';
        if (q === '<@U_ME>') {
          return makeResponse({
            ok: true,
            messages: {
              matches: [
                // 1. Already in SQLite -> MUST NOT trigger users.info
                {
                  ts: '1700000100.000100',
                  user: 'U_KNOWN',
                  text: '<@U_ME> already stored',
                  channel: { id: 'C1', name: 'eng' },
                },
                // 2. Replied to in thread -> skipped via from:<@U_ME>, MUST NOT trigger users.info
                {
                  ts: '1700000200.000100',
                  user: 'U_REPLIED',
                  text: '<@U_ME> already answered',
                  channel: { id: 'C1', name: 'eng' },
                },
                // 3. Unreplied mention -> kept & enriched
                {
                  ts: '1700000400.000100',
                  user: 'U_NEW',
                  text: '<@U_ME> please review',
                  channel: { id: 'C1', name: 'eng' },
                },
              ],
            },
          });
        }
        if (q === 'is:dm') {
          return makeResponse({
            ok: true,
            messages: {
              matches: [
                // 4. DM answered by me later -> skipped!
                {
                  ts: '1700000150.000100',
                  user: 'U_DM_DONE',
                  text: 'quick ping',
                  channel: { id: 'D1', is_im: true },
                },
                // 5. My own DM reply harvested for free
                {
                  ts: '1700000180.000100',
                  user: 'U_ME',
                  text: 'done!',
                  channel: { id: 'D1', is_im: true },
                },
              ],
            },
          });
        }
        if (q === 'from:<@U_ME>') {
          return makeResponse({
            ok: true,
            messages: {
              matches: [
                // Thread reply answering #2
                {
                  ts: '1700000250.000100',
                  user: 'U_ME',
                  text: 'looks good',
                  permalink:
                    'https://demo.slack.com/archives/C1/p1700000250000100?thread_ts=1700000200.000100&cid=C1',
                  channel: { id: 'C1', name: 'eng' },
                },
                // Top-level unrelated chatter in C1 at T=500 -> MUST NOT dismiss #3!
                {
                  ts: '1700000500.000100',
                  user: 'U_ME',
                  text: 'general update in #eng',
                  permalink: 'https://demo.slack.com/archives/C1/p1700000500000100',
                  channel: { id: 'C1', name: 'eng' },
                },
              ],
            },
          });
        }
      }
      if (url.includes('users.info')) {
        const uid = new URL(url).searchParams.get('user') ?? '';
        userInfoCalls.push(uid);
        return makeResponse({ ok: true, user: { id: uid, real_name: `Name-${uid}` } });
      }
      return makeResponse({ ok: true });
    });

    const client1 = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
      persistentCache,
    });

    const res = await client1.syncMissedMessages({
      myUserId: 'U_ME',
      workspaceUrl: 'https://demo.slack.com',
      oldestTs: 1700000000,
      getExistingDedupKeys: () => new Set(['C1:1700000100.000100']),
    });

    expect(res.ok).toBe(true);
    expect(res.skippedRepliedCount).toBe(2); // #2 thread + #4 DM
    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.senderId).toBe('U_NEW');
    expect(res.items[0]?.senderName).toBe('Name-U_NEW');
    // ONLY the surviving message's sender (U_NEW) and mention (U_ME) triggered users.info —
    // known (U_KNOWN) & replied (U_REPLIED / U_DM_DONE) messages triggered ZERO enrichment calls!
    expect(userInfoCalls).toEqual(['U_NEW', 'U_ME']);

    // New SlackApiClient instance (simulating reconnect/restart) hits L2 persistent cache with ZERO API calls!
    const client2 = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
      persistentCache,
    });
    expect(await client2.resolveUserName('U_NEW')).toBe('Name-U_NEW');
    expect(userInfoCalls).toEqual(['U_NEW', 'U_ME']);
  });

  it('maintains local user & usergroup directory, fetches unknown users on demand, never calls users.info on S... groups, and keeps structured mention tokens intact', async () => {
    const usersDb = new Map<string, { userId: string; displayName: string; realName: string | null; username: string | null; isBot: boolean; updatedAt: number }>();
    const groupsDb = new Map<string, { groupId: string; handle: string; name: string; updatedAt: number }>();
    const directory = {
      getUser: (id: string) => usersDb.get(id) ?? null,
      upsertUser: (u: { userId: string; displayName: string; realName: string | null; username: string | null; isBot: boolean; updatedAt: number }) => {
        usersDb.set(u.userId, u);
      },
      upsertUsersBatch: (list: readonly { userId: string; displayName: string; realName: string | null; username: string | null; isBot: boolean; updatedAt: number }[]) => {
        for (const u of list) usersDb.set(u.userId, u);
        return list.length;
      },
      getUserGroup: (id: string) => groupsDb.get(id) ?? null,
      upsertUserGroup: (g: { groupId: string; handle: string; name: string; updatedAt: number }) => {
        groupsDb.set(g.groupId, g);
      },
      upsertUserGroupsBatch: (list: readonly { groupId: string; handle: string; name: string; updatedAt: number }[]) => {
        for (const g of list) groupsDb.set(g.groupId, g);
        return list.length;
      },
    };

    const userInfoCalls: string[] = [];
    let userGroupsCalls = 0;

    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('users.list')) {
        return makeResponse({
          ok: true,
          members: [
            {
              id: 'U_KNOWN',
              name: 'jordan',
              profile: { display_name: 'jordan wu', real_name: 'Jordan Wu' },
            },
          ],
          response_metadata: { next_cursor: '' },
        });
      }
      if (url.includes('users.info')) {
        const uid = new URL(url).searchParams.get('user') ?? '';
        userInfoCalls.push(uid);
        return makeResponse({
          ok: true,
          user: { id: uid, profile: { display_name: 'Noah(devon) Wu' } },
        });
      }
      if (url.includes('usergroups.list')) {
        userGroupsCalls += 1;
        return makeResponse({
          ok: true,
          usergroups: [{ id: 'S0000GROUP1', handle: 'backend-team', name: 'Backend Team' }],
        });
      }
      return makeResponse({ ok: true });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
      directory,
    });

    // 1. Warm user directory via users.list
    const synced = await client.syncUserDirectory();
    expect(synced).toEqual({ ok: true, count: 1 });

    // 2. Enrich text containing: directory-cached multi-word user + missing user (fetched on demand) + search-rewritten `<@S...>` user group!
    const enriched = await client.enrichDisplayText(
      '<@U_KNOWN> <@U_MISSING> <@S0000GROUP1> lets publish',
    );
    expect(enriched).toBe(
      '<@U_KNOWN|jordan wu> <@U_MISSING|Noah(devon) Wu> <!subteam^S0000GROUP1|@backend-team> lets publish',
    );
    // U_KNOWN came from directory (0 users.info), S0000GROUP1 used usergroups.list (0 users.info), ONLY U_MISSING called users.info!
    expect(userInfoCalls).toEqual(['U_MISSING']);
    expect(userGroupsCalls).toBe(1);
    expect(usersDb.get('U_MISSING')?.displayName).toBe('Noah(devon) Wu');
    expect(groupsDb.get('S0000GROUP1')?.handle).toBe('backend-team');
  });

  it('aggregates personal frequent reactions from reactions.list, resolves custom emoji images/aliases, caches in SQLite, and bumps count after addReaction', async () => {
    const persisted = new Map<string, { value: unknown; expiresAt: number }>();
    const persistentCache = {
      get: (k: string, nowMs: number) => {
        const hit = persisted.get(k);
        return hit && hit.expiresAt > nowMs ? hit.value : undefined;
      },
      set: (k: string, value: unknown, ttlMs: number, nowMs: number) => {
        persisted.set(k, { value, expiresAt: nowMs + ttlMs });
      },
    };

    let reactionsListCalls = 0;
    let emojiListCalls = 0;
    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('auth.test')) {
        return makeResponse({ ok: true, user_id: 'U_ME', user: 'lu', team: 'Big Dog' });
      }
      if (url.includes('reactions.list')) {
        reactionsListCalls += 1;
        const cursor = new URL(url).searchParams.get('cursor');
        if (!cursor) {
          return makeResponse({
            ok: true,
            items: [
              {
                message: {
                  reactions: [
                    { name: 'whatsgood_ok', users: ['U_ME', 'U_OTHER'] },
                    { name: 'not_mine', users: ['U_OTHER'] },
                  ],
                },
              },
              {
                message: {
                  reactions: [
                    { name: 'whatsgood_ok', users: ['U_ME'] },
                    { name: 'eyes', users: ['U_ME'] },
                  ],
                },
              },
            ],
            response_metadata: { next_cursor: 'page2' },
          });
        }
        return makeResponse({
          ok: true,
          items: [
            {
              message: {
                reactions: [
                  { name: 'whatsgood_ok', users: ['U_ME'] },
                  { name: 'thumbsup', users: ['U_ME'] },
                  { name: 'fix_alias', users: ['U_ME'] },
                ],
              },
            },
          ],
          response_metadata: { next_cursor: '' },
        });
      }
      if (url.includes('emoji.list')) {
        emojiListCalls += 1;
        return makeResponse({
          ok: true,
          emoji: {
            whatsgood_ok: 'https://emoji.slack-edge.com/T1/whatsgood_ok/abc.png',
            fix: 'https://emoji.slack-edge.com/T1/fix/def.png',
            fix_alias: 'alias:fix',
            unsafe_host: 'https://evil.example.com/x.png',
          },
        });
      }
      if (url.includes('reactions.add')) {
        return makeResponse({ ok: true });
      }
      return makeResponse({ ok: true });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
      persistentCache,
    });

    const first = await client.getFrequentReactions();
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected ok');
    expect(first.fromCache).toBe(false);
    expect(first.hasCustomEmojiImages).toBe(true);
    expect(first.scannedItems).toBe(3);

    // Ranked by count DESC: whatsgood_ok (3) before eyes (1) / thumbsup (1) / fix_alias (1); not_mine excluded!
    const freqOnly = first.reactions.filter((r) => r.source === 'frequent');
    expect(freqOnly.map((r) => [r.emoji, r.count])).toEqual([
      ['whatsgood_ok', 3],
      ['eyes', 1],
      ['thumbsup', 1],
      ['fix_alias', 1],
    ]);
    // Alias resolved to Slack edge image; unsafe host stripped
    expect(freqOnly[0]?.imageUrl).toBe('https://emoji.slack-edge.com/T1/whatsgood_ok/abc.png');
    expect(freqOnly[3]?.imageUrl).toBe('https://emoji.slack-edge.com/T1/fix/def.png');
    expect(first.customEmojis.unsafe_host).toBeUndefined();
    expect(first.customEmojis.fix).toBe('https://emoji.slack-edge.com/T1/fix/def.png');
    // Deduplication: preset `+1` omitted because user already has `thumbsup`
    expect(first.reactions.some((r) => r.emoji === '+1')).toBe(false);
    expect(reactionsListCalls).toBe(2);
    expect(emojiListCalls).toBe(1);

    // Second read hits cache with 0 extra Slack API calls
    const second = await client.getFrequentReactions();
    expect(second.ok && second.fromCache).toBe(true);
    expect(reactionsListCalls).toBe(2);
    expect(emojiListCalls).toBe(1);

    // Reacting locally with `eyes` bumps its count in cache immediately
    const addRes = await client.addReaction({
      channelId: 'C1',
      messageTs: '1700000000.000100',
      emoji: 'eyes',
      confirmed: true,
    });
    expect(addRes).toEqual({ ok: true, alreadyReacted: false });

    const third = await client.getFrequentReactions();
    expect(third.ok).toBe(true);
    if (third.ok) {
      const eyesEntry = third.reactions.find((r) => r.emoji === 'eyes');
      expect(eyesEntry?.count).toBe(2);
    }
  });

  it('degrades cleanly when emoji.list lacks emoji:read scope', async () => {
    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('auth.test')) {
        return makeResponse({ ok: true, user_id: 'U_ME', user: 'lu', team: 'Big Dog' });
      }
      if (url.includes('reactions.list')) {
        return makeResponse({
          ok: true,
          items: [
            { message: { reactions: [{ name: 'whatsgood_ok', users: ['U_ME'] }] } },
          ],
          response_metadata: { next_cursor: '' },
        });
      }
      if (url.includes('emoji.list')) {
        return makeResponse({ ok: false, error: 'missing_scope' });
      }
      return makeResponse({ ok: true });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
    });

    const res = await client.getFrequentReactions();
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');
    expect(res.hasCustomEmojiImages).toBe(false);
    expect(res.reactions[0]).toEqual({
      emoji: 'whatsgood_ok',
      count: 1,
      source: 'frequent',
    });
  });

  it('falls back to bounded conversations.list(im) + conversations.history when search:read scope is missing', async () => {
    const calledMethods: string[] = [];
    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('search.messages')) {
        calledMethods.push('search.messages');
        return makeResponse({ ok: false, error: 'missing_scope' });
      }
      if (url.includes('conversations.list')) {
        calledMethods.push('conversations.list');
        return makeResponse({
          ok: true,
          channels: [
            { id: 'D_DONE', is_im: true, user: 'U_ALICE' },
            { id: 'D_OPEN', is_im: true, user: 'U_BOB' },
          ],
        });
      }
      if (url.includes('conversations.history')) {
        const channel = new URL(url).searchParams.get('channel') ?? '';
        calledMethods.push(`conversations.history:${channel}`);
        if (channel === 'D_DONE') {
          return makeResponse({
            ok: true,
            messages: [
              // My reply came later -> earlier DM from U_ALICE must be skipped
              { type: 'message', ts: '1700000200.000100', user: 'U_ME', text: 'already handled' },
              { type: 'message', ts: '1700000100.000100', user: 'U_ALICE', text: 'can you check?' },
            ],
          });
        }
        if (channel === 'D_OPEN') {
          return makeResponse({
            ok: true,
            messages: [
              { type: 'message', ts: '1700000300.000100', user: 'U_BOB', text: 'ping <@U_ME>' },
            ],
          });
        }
      }
      if (url.includes('users.info')) {
        const uid = new URL(url).searchParams.get('user') ?? '';
        return makeResponse({ ok: true, user: { id: uid, profile: { display_name: `User-${uid}` } } });
      }
      return makeResponse({ ok: true });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
    });

    const res = await client.syncMissedMessages({
      myUserId: 'U_ME',
      workspaceUrl: 'https://demo.slack.com',
      oldestTs: 1700000000,
    });

    expect(res.ok).toBe(true);
    expect(res.rateLimited).toBe(false);
    expect(res.skippedRepliedCount).toBe(1);
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({
      source: 'dm',
      channelId: 'D_OPEN',
      channelName: 'DM · User-U_BOB',
      senderId: 'U_BOB',
      senderName: 'User-U_BOB',
      displayText: 'ping <@U_ME|User-U_ME>',
    });
    expect(res.discoveredWatermarks).toHaveLength(1);
    expect(res.discoveredWatermarks[0]?.scopeKey).toBe('dm:D_DONE');
    // Only 1 search.messages call (stopped immediately on missing_scope), then DM fallback
    expect(calledMethods).toEqual([
      'search.messages',
      'conversations.list',
      'conversations.history:D_DONE',
      'conversations.history:D_OPEN',
    ]);
  });

  it('fetches getTodoContext in thread mode, channel mode (chronological), and surfaces API/network errors cleanly', async () => {
    const usersDb = new Map([
      [
        'U_ALICE',
        {
          userId: 'U_ALICE',
          displayName: 'Alice Chen',
          realName: 'Alice Chen',
          username: 'alice',
          avatarUrl: 'https://avatars.slack-edge.com/alice_72.png',
          isBot: false,
          updatedAt: Date.now(),
        },
      ],
    ]);
    const directory = {
      getUser: (id: string) => usersDb.get(id) ?? null,
      upsertUser: () => undefined,
      upsertUsersBatch: () => 0,
      getUserGroup: () => null,
      upsertUserGroup: () => undefined,
      upsertUserGroupsBatch: () => 0,
    };

    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('conversations.replies')) {
        const ch = new URL(url).searchParams.get('channel') ?? '';
        if (ch === 'C_ERR') {
          return makeResponse({ ok: false, error: 'channel_not_found' });
        }
        return makeResponse({
          ok: true,
          messages: [
            { ts: '1700000100.000100', user: 'U_ALICE', text: 'root message', files: [{}] },
            { ts: '1700000150.000100', username: 'DeployBot', text: 'reply to <@U_ALICE>' },
          ],
        });
      }
      if (url.includes('conversations.history')) {
        const ch = new URL(url).searchParams.get('channel') ?? '';
        if (ch === 'C_NET_ERR') {
          throw new Error('ECONNRESET xoxp-secret-leak');
        }
        return makeResponse({
          ok: true,
          messages: [
            // Slack returns newest-first; getTodoContext must reverse to chronological
            { ts: '1700000200.000100', user: 'U_ALICE', text: 'newer target' },
            { ts: '1700000100.000100', user: 'U_ALICE', text: 'earlier context' },
          ],
        });
      }
      return makeResponse({ ok: true });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
      directory,
    });

    const baseTodo = {
      id: 1,
      source: 'mention',
      channelId: 'C_OK',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000150.000100',
      threadTs: '1700000100.000100',
      senderId: 'U_ALICE',
      senderName: 'Alice Chen',
      displayText: 'hi',
      permalink: null,
      hasFiles: false,
      status: 'pending' as const,
      snoozedUntil: null,
      replyTs: null,
      replyText: null,
      note: null,
      messageCreatedAt: 1700000150000,
      updatedAt: 1700000150000,
    };

    // 1. Thread mode
    const threadRes = await client.getTodoContext(baseTodo);
    expect(threadRes.ok).toBe(true);
    if (!threadRes.ok) throw new Error('expected ok');
    expect(threadRes.mode).toBe('thread');
    expect(threadRes.messages).toHaveLength(2);
    expect(threadRes.messages[0]).toMatchObject({
      ts: '1700000100.000100',
      senderName: 'Alice Chen',
      senderAvatarUrl: 'https://avatars.slack-edge.com/alice_72.png',
      text: 'root message\n[附件 ×1]',
      isTarget: false,
    });
    expect(threadRes.messages[1]).toMatchObject({
      ts: '1700000150.000100',
      senderName: 'DeployBot',
      senderAvatarUrl: null,
      text: 'reply to <@U_ALICE|Alice Chen>',
      isTarget: true,
    });

    // 2. Channel mode (threadTs === null && !hasFiles) -> chronological order
    const channelRes = await client.getTodoContext({
      ...baseTodo,
      threadTs: null,
      messageTs: '1700000200.000100',
    });
    expect(channelRes.ok).toBe(true);
    if (!channelRes.ok) throw new Error('expected ok');
    expect(channelRes.mode).toBe('channel');
    expect(channelRes.messages.map((m) => [m.ts, m.isTarget])).toEqual([
      ['1700000100.000100', false],
      ['1700000200.000100', true],
    ]);

    // 3. Slack API error in thread mode
    const apiErr = await client.getTodoContext({ ...baseTodo, channelId: 'C_ERR' });
    expect(apiErr).toEqual({
      ok: false,
      message: '拉取线程上下文失败: channel_not_found',
    });

    // 4. Network error in channel mode redacts tokens
    const netErr = await client.getTodoContext({
      ...baseTodo,
      channelId: 'C_NET_ERR',
      threadTs: null,
    });
    expect(netErr.ok).toBe(false);
    if (!netErr.ok) {
      expect(netErr.message).not.toContain('xoxp-secret-leak');
      expect(netErr.message).toContain('[REDACTED_SLACK_TOKEN]');
    }
  });

  it('returns an explicit anti-duplicate warning on chat.postMessage AbortError/timeout with retries: 0', async () => {
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
      timeoutMs: 25,
    });

    const res = await client.postMessage({
      channelId: 'C1',
      channelType: 'channel',
      messageTs: '1700000001.000100',
      threadTs: null,
      text: 'important deploy confirm',
      sendToMainChannel: false,
      confirmed: true,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain('超时');
      expect(res.message).toContain('无法确认');
      expect(res.message).toContain('Slack');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('runs reactions.list + emoji.list and secondary search.messages queries in bounded parallel', async () => {
    // 1. Verify reactions.list and emoji.list overlap concurrently (2-party barrier)
    let activeReactionCalls = 0;
    let maxReactionConcurrency = 0;
    let releaseBarrier!: () => void;
    const barrierGate = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const reactionsFetch = vi.fn<FetchLike>(async (url) => {
      if (url.includes('auth.test')) {
        return makeResponse({ ok: true, user_id: 'U_ME', user: 'lu', team: 'Spacefold' });
      }
      if (url.includes('reactions.list') || url.includes('emoji.list')) {
        activeReactionCalls += 1;
        maxReactionConcurrency = Math.max(maxReactionConcurrency, activeReactionCalls);
        if (activeReactionCalls === 2) {
          releaseBarrier();
        } else {
          await barrierGate;
        }
        activeReactionCalls -= 1;
        if (url.includes('reactions.list')) {
          return makeResponse({
            ok: true,
            items: [{ message: { reactions: [{ name: 'eyes', users: ['U_ME'] }] } }],
            response_metadata: { next_cursor: '' },
          });
        }
        return makeResponse({ ok: true, emoji: {} });
      }
      return makeResponse({ ok: true });
    });

    const rxClient = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: reactionsFetch,
    });
    const rxRes = await rxClient.getFrequentReactions();
    expect(rxRes.ok).toBe(true);
    expect(maxReactionConcurrency).toBe(2);

    // 2. Verify `is:dm` and `from:<@U_ME>` run in parallel after initial `<@U_ME>` succeeds
    let activeSecondarySearches = 0;
    let maxSecondaryConcurrency = 0;
    let releaseSecondary!: () => void;
    const secondaryGate = new Promise<void>((resolve) => {
      releaseSecondary = resolve;
    });

    const searchFetch = vi.fn<FetchLike>(async (url) => {
      if (url.includes('search.messages')) {
        const q = new URL(url).searchParams.get('query') ?? '';
        if (q === 'is:dm' || q === 'from:<@U_ME>') {
          activeSecondarySearches += 1;
          maxSecondaryConcurrency = Math.max(maxSecondaryConcurrency, activeSecondarySearches);
          if (activeSecondarySearches === 2) {
            releaseSecondary();
          } else {
            await secondaryGate;
          }
          activeSecondarySearches -= 1;
        }
        return makeResponse({ ok: true, messages: { matches: [] } });
      }
      return makeResponse({ ok: true });
    });

    const syncClient = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: searchFetch,
    });
    const syncRes = await syncClient.syncMissedMessages({
      myUserId: 'U_ME',
      workspaceUrl: 'https://demo.slack.com',
      oldestTs: 1700000000,
    });
    expect(syncRes.ok).toBe(true);
    expect(maxSecondaryConcurrency).toBe(2);
  });

  it('extracts file metadata & reactions safely, enforces SSRF/redirect/token-stripping/MIME/magic-byte/4MB cap on fetchAuthenticatedFileBytes, and supports removeReaction', async () => {
    // 1. Metadata extraction
    const extractedFiles = extractSlackFilesFromRaw([
      {
        id: 'F_PNG',
        name: 'shot.png',
        mimetype: 'image/png',
        size: 1234,
        thumb_480: 'https://files.slack.com/files-tmb/T1-F_PNG/shot_480.png',
        thumb_720: 'https://files.slack.com/files-tmb/T1-F_PNG/shot_720.png',
        url_private: 'https://files.slack.com/files-pri/T1-F_PNG/shot.png',
      },
      {
        id: 'F_SVG',
        name: 'icon.svg',
        mimetype: 'image/svg+xml',
        size: 512,
        url_private: 'https://files.slack.com/files-pri/T1-F_SVG/icon.svg',
      },
      {
        id: 'F_EVIL',
        name: 'bad.png',
        mimetype: 'image/png',
        size: 100,
        url_private: 'https://evil.example.com/pwn.png',
      },
    ]);
    expect(extractedFiles).toHaveLength(3);
    expect(extractedFiles[0]).toMatchObject({
      id: 'F_PNG',
      isImage: true,
      thumbUrl: 'https://files.slack.com/files-tmb/T1-F_PNG/shot_720.png',
      urlPrivate: 'https://files.slack.com/files-pri/T1-F_PNG/shot.png',
    });
    expect(extractedFiles[1]?.isImage).toBe(false); // SVG rejected from inline image preview
    expect(extractedFiles[2]?.urlPrivate).toBeNull(); // Non-Slack host stripped

    const extractedRx = extractSlackReactionsFromRaw(
      [
        { name: 'eyes', users: ['U_ME', 'U_OTHER'], count: 2 },
        { name: 'party_parrot', users: ['U_OTHER'], count: 1 },
      ],
      'U_ME',
      { party_parrot: 'https://emoji.slack-edge.com/T1/party_parrot/abc.gif' },
    );
    expect(extractedRx).toEqual([
      { emoji: 'eyes', count: 2, reactedByMe: true },
      {
        emoji: 'party_parrot',
        count: 1,
        reactedByMe: false,
        imageUrl: 'https://emoji.slack-edge.com/T1/party_parrot/abc.gif',
      },
    ]);

    // 2. fetchAuthenticatedFileBytes security enforcement
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const capturedCalls: Array<{ url: string; headers?: Record<string, string>; redirect?: string }> = [];

    const fetchMock = vi.fn<FetchLike>(async (url, init) => {
      capturedCalls.push({ url, headers: init?.headers, redirect: init?.redirect });
      if (url === 'https://files.slack.com/files-pri/T1-F1/img.png') {
        return {
          ...makeResponse({}, { status: 302, headers: { location: 'https://files.slack-edge.com/signed/img.png' } }),
        };
      }
      if (url === 'https://files.slack-edge.com/signed/img.png') {
        return {
          ...makeResponse({}, { status: 200, headers: { 'content-type': 'image/png; charset=binary' } }),
          arrayBuffer: async () =>
            pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength),
        };
      }
      if (url === 'https://files.slack.com/redirect-evil') {
        return makeResponse({}, { status: 302, headers: { location: 'https://evil.example.com/steal' } });
      }
      if (url === 'https://files.slack.com/svg') {
        return {
          ...makeResponse({}, { status: 200, headers: { 'content-type': 'image/svg+xml' } }),
          arrayBuffer: async () => Buffer.from('<svg></svg>').buffer,
        };
      }
      if (url === 'https://files.slack.com/spoof-jpeg') {
        return {
          ...makeResponse({}, { status: 200, headers: { 'content-type': 'image/jpeg' } }),
          arrayBuffer: async () =>
            pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength),
        };
      }
      if (url === 'https://files.slack.com/too-large') {
        return {
          ...makeResponse(
            {},
            {
              status: 200,
              headers: { 'content-type': 'image/png', 'content-length': String(5 * 1024 * 1024) },
            },
          ),
        };
      }
      if (url === 'https://files.slack.com/stream-too-large') {
        const bigChunk = new Uint8Array(2 * 1024 * 1024 + 1024);
        let emitted = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (emitted < 3) {
              emitted += 1;
              controller.enqueue(bigChunk);
            } else {
              controller.close();
            }
          },
        });
        return {
          ...makeResponse({}, { status: 200, headers: { 'content-type': 'image/png' } }),
          body,
        };
      }
      if (url.startsWith('https://files.slack.com/hop/')) {
        const hopNum = Number(url.slice('https://files.slack.com/hop/'.length));
        return makeResponse(
          {},
          { status: 302, headers: { location: `https://files.slack.com/hop/${hopNum + 1}` } },
        );
      }
      if (url.includes('reactions.remove')) {
        return makeResponse({ ok: false, error: 'no_reaction' });
      }
      return makeResponse({ ok: true });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-secret-proxy-token',
      fetchImpl: fetchMock,
    });

    // Valid redirect files.slack.com -> files.slack-edge.com strips Authorization on second hop
    const okPreview = await client.fetchAuthenticatedFileBytes(
      'https://files.slack.com/files-pri/T1-F1/img.png',
    );
    expect(okPreview.ok).toBe(true);
    if (okPreview.ok) {
      expect(okPreview.mimetype).toBe('image/png');
      expect(okPreview.size).toBe(pngBytes.byteLength);
    }
    expect(capturedCalls[0]?.redirect).toBe('manual');
    expect(capturedCalls[0]?.headers?.Authorization).toBe('Bearer xoxp-secret-proxy-token');
    expect(capturedCalls[1]?.headers?.Authorization).toBeUndefined();

    // Non-HTTPS or evil host rejected before hitting network
    const ssrfRes = await client.fetchAuthenticatedFileBytes('https://evilslack.com/a.png');
    expect(ssrfRes.ok).toBe(false);

    // Redirect to non-allowlisted host fails closed
    const badRedirect = await client.fetchAuthenticatedFileBytes('https://files.slack.com/redirect-evil');
    expect(badRedirect.ok).toBe(false);

    // Disallowed MIME (SVG) rejected
    const svgRes = await client.fetchAuthenticatedFileBytes('https://files.slack.com/svg');
    expect(svgRes.ok).toBe(false);

    // Magic-byte mismatch (PNG bytes declared as image/jpeg) rejected
    const spoofRes = await client.fetchAuthenticatedFileBytes('https://files.slack.com/spoof-jpeg');
    expect(spoofRes.ok).toBe(false);

    // > 4 MB rejected (both Content-Length and streaming body without Content-Length)
    const largeRes = await client.fetchAuthenticatedFileBytes('https://files.slack.com/too-large');
    expect(largeRes.ok).toBe(false);
    const streamLargeRes = await client.fetchAuthenticatedFileBytes(
      'https://files.slack.com/stream-too-large',
    );
    expect(streamLargeRes.ok).toBe(false);

    // > 3 redirects rejected fail-closed
    const loopRes = await client.fetchAuthenticatedFileBytes('https://files.slack.com/hop/0');
    expect(loopRes.ok).toBe(false);

    // 3. removeReaction guard + idempotent no_reaction
    const unconfirmedRm = await client.removeReaction({
      channelId: 'C1',
      messageTs: '1700000001.000100',
      emoji: 'eyes',
      confirmed: false,
    });
    expect(unconfirmedRm.ok).toBe(false);

    const rmRes = await client.removeReaction({
      channelId: 'C1',
      messageTs: '1700000001.000100',
      emoji: ':eyes:',
      confirmed: true,
    });
    expect(rmRes).toEqual({ ok: true, alreadyAbsent: true });

    // 4. getTodoContext exposes public files (no urlPrivate) & reactions and reports stored files via callback
    const ctxFiles: StoredSlackFileAttachment[] = [];
    const targetReactions: unknown[] = [];
    const ctxClient = new SlackApiClient({
      userToken: 'xoxp-secret-proxy-token',
      fetchImpl: async (url) => {
        if (url.includes('conversations.replies')) {
          return makeResponse({
            ok: true,
            messages: [
              {
                ts: '1700000100.000100',
                user: 'U_ALICE',
                text: 'check screenshot',
                files: [
                  {
                    id: 'F_CTX1',
                    name: 'ui.png',
                    mimetype: 'image/png',
                    size: 2048,
                    thumb_720: 'https://files.slack.com/files-tmb/T1-F_CTX1/ui_720.png',
                    url_private: 'https://files.slack.com/files-pri/T1-F_CTX1/ui.png',
                  },
                ],
                reactions: [{ name: '+1', users: ['U_ME'], count: 1 }],
              },
            ],
          });
        }
        return makeResponse({ ok: true });
      },
    });
    const ctxRes = await ctxClient.getTodoContext(
      {
        id: 1,
        source: 'mention',
        channelId: 'C1',
        channelName: '#eng',
        channelType: 'channel',
        messageTs: '1700000100.000100',
        threadTs: null,
        senderId: 'U_ALICE',
        senderName: 'Alice',
        displayText: 'check screenshot',
        permalink: null,
        hasFiles: true,
        status: 'pending',
        snoozedUntil: null,
        replyTs: null,
        replyText: null,
        note: null,
        messageCreatedAt: 1700000100000,
        updatedAt: 1700000100000,
      },
      {
        myUserId: 'U_ME',
        onContextFiles: (files) => ctxFiles.push(...files),
        onTargetReactions: (rx) => targetReactions.push(...rx),
      },
    );
    expect(ctxRes.ok).toBe(true);
    if (ctxRes.ok) {
      expect(ctxRes.messages[0]?.files).toEqual([
        { id: 'F_CTX1', name: 'ui.png', mimetype: 'image/png', size: 2048, isImage: true },
      ]);
      expect(JSON.stringify(ctxRes)).not.toContain('files-pri');
      expect(ctxRes.messages[0]?.reactions).toEqual([{ emoji: '+1', count: 1, reactedByMe: true }]);
    }
    expect(ctxFiles).toHaveLength(1);
    expect(ctxFiles[0]?.urlPrivate).toBe('https://files.slack.com/files-pri/T1-F_CTX1/ui.png');
    expect(targetReactions).toEqual([{ emoji: '+1', count: 1, reactedByMe: true }]);
  });

  it('extracts Block Kit & attachment text in syncMissedMessages, getTodoContext, and fetchSingleMessageText with exact ts matching', async () => {
    const usersDb = new Map([
      [
        'U0000TEST01',
        {
          userId: 'U0000TEST01',
          displayName: 'Alex Rivera',
          realName: 'Alex Rivera',
          username: 'alex',
          avatarUrl: null,
          isBot: false,
          updatedAt: Date.now(),
        },
      ],
    ]);
    const directory = {
      getUser: (id: string) => usersDb.get(id) ?? null,
      upsertUser: () => undefined,
      upsertUsersBatch: () => 0,
      getUserGroup: () => null,
      upsertUserGroup: () => undefined,
      upsertUserGroupsBatch: () => 0,
    };

    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('search.messages')) {
        const q = new URL(url).searchParams.get('query') ?? '';
        if (q === 'is:dm') {
          return makeResponse({
            ok: true,
            messages: {
              matches: [
                {
                  ts: '1700001000.000100',
                  user: 'U0000BOT01',
                  bot_id: 'B0000BRIEF1',
                  text: '',
                  blocks: [
                    {
                      type: 'container',
                      title: { type: 'plain_text', text: 'Morning Brief' },
                      child_blocks: [
                        {
                          type: 'section',
                          text: { type: 'mrkdwn', text: 'Check with <@U0000TEST01>' },
                        },
                      ],
                    },
                  ],
                  channel: { id: 'D0000TEST01', is_im: true },
                },
              ],
            },
          });
        }
        return makeResponse({ ok: true, messages: { matches: [] } });
      }
      if (url.includes('conversations.history')) {
        const parsed = new URL(url);
        const channel = parsed.searchParams.get('channel') ?? '';
        const latest = parsed.searchParams.get('latest') ?? '';
        if (channel === 'D_MISMATCH') {
          return makeResponse({
            ok: true,
            messages: [
              { ts: '1700009999.000999', user: 'U0000BOT01', text: 'Wrong neighbor message' },
            ],
          });
        }
        if (channel === 'D_RATE') {
          return makeResponse(
            { ok: false, error: 'ratelimited' },
            { status: 429, headers: { 'retry-after': '15' } },
          );
        }
        if (latest === '1700001000.000100') {
          expect(parsed.searchParams.get('inclusive')).toBe('true');
          expect(parsed.searchParams.get('limit')).toBe('1');
          return makeResponse({
            ok: true,
            messages: [
              {
                ts: '1700001000.000100',
                user: 'U0000BOT01',
                text: '',
                blocks: [
                  {
                    type: 'container',
                    title: { type: 'plain_text', text: 'Morning Brief' },
                    subtitle: { type: 'plain_text', text: 'Daily Summary' },
                    child_blocks: [
                      {
                        type: 'section',
                        text: { type: 'mrkdwn', text: 'Follow up with <@U0000TEST01>' },
                      },
                    ],
                  },
                ],
              },
            ],
          });
        }
        return makeResponse({
          ok: true,
          messages: [
            {
              ts: '1700001000.000100',
              user: 'U0000BOT01',
              text: '',
              blocks: [
                {
                  type: 'header',
                  text: { type: 'plain_text', text: 'Morning Brief' },
                },
                {
                  type: 'section',
                  text: { type: 'mrkdwn', text: 'Ping <@U0000TEST01>' },
                },
              ],
            },
          ],
        });
      }
      if (url.includes('conversations.replies')) {
        return makeResponse({
          ok: true,
          messages: [
            { ts: '1700002000.000100', user: 'U0000TEST01', text: 'Root post' },
            {
              ts: '1700002005.000100',
              user: 'U0000BOT01',
              thread_ts: '1700002000.000100',
              text: '',
              attachments: [{ title: 'Thread Card', text: 'Nested reply details' }],
            },
          ],
        });
      }
      if (url.includes('users.info')) {
        const uid = new URL(url).searchParams.get('user') ?? '';
        return makeResponse({ ok: true, user: { id: uid, profile: { display_name: 'BriefBot' } } });
      }
      return makeResponse({ ok: true });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
      directory,
    });

    // 1. syncMissedMessages preserves blocks on SearchMatch and extracts + enriches text
    const syncRes = await client.syncMissedMessages({
      myUserId: 'U0000ME0001',
      workspaceUrl: 'https://demo.slack.com',
      oldestTs: 1700000000,
      allowedBotIds: new Set(['B0000BRIEF1']),
    });
    expect(syncRes.ok).toBe(true);
    expect(syncRes.items).toHaveLength(1);
    expect(syncRes.items[0]?.text).toBe('*Morning Brief*\n\nCheck with <@U0000TEST01>');
    expect(syncRes.items[0]?.displayText).toBe(
      '*Morning Brief*\n\nCheck with <@U0000TEST01|Alex Rivera>',
    );

    // 2. getTodoContext renders Block Kit text (NOT "(空消息)") and invokes onTargetText
    const capturedTarget: Array<{ text: string; displayText: string }> = [];
    const ctxRes = await client.getTodoContext(
      {
        id: 1,
        source: 'dm',
        channelId: 'D0000TEST01',
        channelName: 'DM · BriefBot',
        channelType: 'im',
        messageTs: '1700001000.000100',
        threadTs: null,
        senderId: 'U0000BOT01',
        senderName: 'BriefBot',
        displayText: '',
        permalink: null,
        hasFiles: false,
        status: 'pending',
        snoozedUntil: null,
        replyTs: null,
        replyText: null,
        note: null,
        messageCreatedAt: 1700001000000,
        updatedAt: 1700001000000,
      },
      {
        onTargetText: ({ text, displayText }) => capturedTarget.push({ text, displayText }),
      },
    );
    expect(ctxRes.ok).toBe(true);
    if (ctxRes.ok) {
      expect(ctxRes.messages[0]?.text).toBe('*Morning Brief*\n\nPing <@U0000TEST01|Alex Rivera>');
    }
    expect(capturedTarget).toEqual([
      {
        text: '*Morning Brief*\n\nPing <@U0000TEST01>',
        displayText: '*Morning Brief*\n\nPing <@U0000TEST01|Alex Rivera>',
      },
    ]);

    // 3. fetchSingleMessageText handles top-level history, threaded replies, ts mismatch, and 429
    const topMsg = await client.fetchSingleMessageText('D0000TEST01', '1700001000.000100', null);
    expect(topMsg).toEqual({
      text: '*Morning Brief*\nDaily Summary\n\nFollow up with <@U0000TEST01>',
      files: [],
      hasFiles: false,
    });

    const replyMsg = await client.fetchSingleMessageText(
      'C0000TEST01',
      '1700002005.000100',
      '1700002000.000100',
    );
    expect(replyMsg).toEqual({
      text: '*Thread Card*\nNested reply details',
      files: [],
      hasFiles: false,
    });

    const mismatch = await client.fetchSingleMessageText('D_MISMATCH', '1700001000.000100', null);
    expect(mismatch).toBeNull();

    await expect(
      client.fetchSingleMessageText('D_RATE', '1700001000.000100', null),
    ).rejects.toThrow('429');
  });

  it('leaves unresolved mentions bare instead of self-poisoning `<@UID|UID>` and heals legacy self-ID tags once users.info succeeds', async () => {
    let failLookup = true;
    const usersDb = new Map<string, SlackDirectoryUser>();
    const directory: SlackDirectoryAdapter = {
      getUser: (uid) => usersDb.get(uid) ?? null,
      upsertUser: (user) => {
        usersDb.set(user.userId, user);
      },
      upsertUsersBatch: (users) => {
        for (const u of users) usersDb.set(u.userId, u);
        return users.length;
      },
      getUserGroup: () => null,
      upsertUserGroup: () => undefined,
      upsertUserGroupsBatch: () => 0,
    };

    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.includes('users.info')) {
        if (failLookup) {
          return makeResponse({ ok: false, error: 'user_not_found' });
        }
        return makeResponse({
          ok: true,
          user: {
            id: 'U0CEV58BZL3',
            name: 'troyagent',
            is_bot: true,
            profile: { display_name: '', real_name: 'troy-agent' },
          },
        });
      }
      return makeResponse({ ok: true });
    });

    let clock = 1_700_000_000_000;
    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
      directory,
      now: () => clock,
    });

    // 1. Transient failure MUST keep `<@U0CEV58BZL3>` bare (never `<@U0CEV58BZL3|U0CEV58BZL3>`)
    //    and MUST NOT poison the directory with a self-ID display name.
    const failed = await client.enrichDisplayText('<@U0CEV58BZL3> please review');
    expect(failed).toBe('<@U0CEV58BZL3> please review');
    expect(usersDb.has('U0CEV58BZL3')).toBe(false);

    // 2. Once negative-miss TTL expires and users.info succeeds, legacy `<@UID|UID>` and `<@UID|>`
    //    tokens are both healed to `<@U0CEV58BZL3|troy-agent>`.
    clock += 15 * 60 * 1000;
    failLookup = false;
    const healed = await client.enrichDisplayText(
      '<@U0CEV58BZL3|U0CEV58BZL3> and <@U0CEV58BZL3|> please review',
    );
    expect(healed).toBe(
      '<@U0CEV58BZL3|troy-agent> and <@U0CEV58BZL3|troy-agent> please review',
    );
    expect(usersDb.get('U0CEV58BZL3')?.displayName).toBe('troy-agent');
    expect(usersDb.get('U0CEV58BZL3')?.isBot).toBe(true);
  });

  it('fetches permalink preview and full thread context via conversations.replies with bot_profile metadata', async () => {
    const fetchMock = vi.fn<FetchLike>(async (rawUrl) => {
      const url = new URL(rawUrl);
      const method = url.pathname.replace('/api/', '');
      if (method === 'conversations.replies') {
        return makeResponse({
          ok: true,
          messages: [
            {
              ts: '1798260281.003499',
              thread_ts: '1798260281.003499',
              reply_count: 1,
              user: 'U01DEV001',
              text: 'Please review PR #42',
            },
            {
              ts: '1798261315.870959',
              thread_ts: '1798260281.003499',
              bot_id: 'B01REV001',
              bot_profile: {
                name: 'review-bot',
                icons: {
                  image_72: 'https://avatars.slack-edge.com/2025-01-01/review_bot_72.png',
                },
              },
              text: 'Blocking: none. Ready to merge.',
            },
          ],
        });
      }
      if (method === 'conversations.info') {
        return makeResponse({
          ok: true,
          channel: {
            id: 'C01OPS001',
            name: 'release-ops',
            is_private: false,
          },
        });
      }
      if (method === 'users.info') {
        return makeResponse({
          ok: true,
          user: {
            id: 'U01DEV001',
            name: 'alice',
            profile: { display_name: 'Alice', real_name: 'Alice Dev' },
          },
        });
      }
      return makeResponse({ ok: true });
    });

    const client = new SlackApiClient({
      userToken: 'xoxp-test-secret-token',
      fetchImpl: fetchMock,
    });

    const ref = {
      permalink:
        'https://acme.slack.com/archives/C01OPS001/p1798261315870959?thread_ts=1798260281.003499&cid=C01OPS001',
      channelId: 'C01OPS001',
      messageTs: '1798261315.870959',
      threadTs: '1798260281.003499',
    };

    const previewRes = await client.fetchPermalinkPreview(ref);
    expect(previewRes.ok).toBe(true);
    if (previewRes.ok) {
      expect(previewRes.preview.channelName).toBe('#release-ops');
      expect(previewRes.preview.isThreadReply).toBe(true);
      expect(previewRes.preview.senderName).toBe('review-bot');
      expect(previewRes.preview.senderAvatarUrl).toBe(
        'https://avatars.slack-edge.com/2025-01-01/review_bot_72.png',
      );
      expect(previewRes.preview.text).toBe('Blocking: none. Ready to merge.');
    }

    const threadRes = await client.getThreadContextByRef(ref);
    expect(threadRes.ok).toBe(true);
    if (threadRes.ok) {
      expect(threadRes.mode).toBe('thread');
      expect(threadRes.channelName).toBe('#release-ops');
      expect(threadRes.messages).toHaveLength(2);
      expect(threadRes.messages[0]?.isTarget).toBe(false);
      expect(threadRes.messages[1]?.isTarget).toBe(true);
      expect(threadRes.messages[1]?.senderName).toBe('review-bot');
    }
  });
});
