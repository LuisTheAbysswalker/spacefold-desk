import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SlackTodoCounts } from '../../shared/types';
import {
  SlackInboxService,
  type SlackInboxApiLike,
  type SlackInboxListenerLike,
} from './inbox-service';
import { SlackInboxStore } from './store';

function createStubApi(overrides: Partial<SlackInboxApiLike> = {}): SlackInboxApiLike {
  return {
    getTodoContext: vi.fn(async () => ({ ok: true as const, mode: 'channel' as const, messages: [] })),
    postMessage: vi.fn(async () => ({ ok: true as const, ts: '1700000500.000100' })),
    addReaction: vi.fn(async () => ({ ok: true as const, alreadyReacted: false })),
    getFrequentReactions: vi.fn(async () => ({
      ok: true as const,
      reactions: [],
      customEmojis: {},
      fromCache: true,
      hasCustomEmojiImages: false,
      scannedItems: 0,
    })),
    syncUserDirectory: vi.fn(async () => ({ ok: true, count: 0 })),
    syncUserGroupsDirectory: vi.fn(async () => ({ ok: true, count: 0 })),
    ...overrides,
  };
}

function createStubListener(
  api: SlackInboxApiLike | null,
  overrides: Partial<SlackInboxListenerLike> = {},
): SlackInboxListenerLike {
  return {
    getState: vi.fn(() => ({ status: 'unconfigured' as const, message: 'stub' })),
    restart: vi.fn(async () => undefined),
    getApiClient: vi.fn(() => api),
    syncNow: vi.fn(async () => ({
      ok: true,
      insertedCount: 0,
      skippedRepliedCount: 0,
      autoResolvedCount: 0,
      counts: { pending: 0, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 0 },
    })),
    ...overrides,
  };
}

describe('SlackInboxService', () => {
  const openStores: SlackInboxStore[] = [];

  function createMemoryStore(): SlackInboxStore {
    const store = new SlackInboxStore(':memory:');
    openStores.push(store);
    return store;
  }

  afterEach(() => {
    while (openStores.length > 0) {
      openStores.pop()?.close();
    }
  });

  it('enforces confirmed: true hard guard on replyTodo and reactTodo before calling Slack API', async () => {
    const store = createMemoryStore();
    const inserted = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C100',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000100.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: '<@U_ME> ping',
      displayText: '<@U_ME|Me> ping',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000100000,
    });
    expect(inserted.inserted).toBe(true);

    const api = createStubApi();
    const service = new SlackInboxService({
      store,
      listener: createStubListener(api),
    });

    const unconfirmedReply = await service.replyTodo({
      todoId: inserted.id,
      text: 'on it',
      sendToMainChannel: false,
      confirmed: false,
    });
    expect(unconfirmedReply.ok).toBe(false);
    expect(api.postMessage).not.toHaveBeenCalled();

    const unconfirmedReact = await service.reactTodo({
      todoId: inserted.id,
      emoji: 'eyes',
      markDone: true,
      confirmed: false,
    });
    expect(unconfirmedReact.ok).toBe(false);
    expect(api.addReaction).not.toHaveBeenCalled();
  });

  it('reconciles thread & DM reply watermarks, enriches local reply mentions, and notifies counts changes on replyTodo', async () => {
    const store = createMemoryStore();
    store.upsertUser({
      userId: 'U_NOAH',
      displayName: 'Noah Wu',
      realName: 'Devon Wu',
      username: 'noah',
      isBot: false,
      updatedAt: 1700000000000,
    });

    // Two pending DM messages in D100: replying to the second must also reconcile the first via DM watermark!
    const dm1 = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D100',
      channelName: 'DM · Noah Wu',
      channelType: 'im',
      messageTs: '1700000100.000100',
      threadTs: null,
      senderId: 'U_NOAH',
      senderName: 'Noah Wu',
      text: 'msg 1',
      displayText: 'msg 1',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000100000,
    });
    const dm2 = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D100',
      channelName: 'DM · Noah Wu',
      channelType: 'im',
      messageTs: '1700000200.000100',
      threadTs: null,
      senderId: 'U_NOAH',
      senderName: 'Noah Wu',
      text: 'msg 2',
      displayText: 'msg 2',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000200000,
    });
    // Channel mention in C200
    const ch = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C200',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000300.000100',
      threadTs: null,
      senderId: 'U_NOAH',
      senderName: 'Noah Wu',
      text: '<@U_ME> check',
      displayText: '<@U_ME> check',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000300000,
    });

    const api = createStubApi({
      postMessage: vi.fn(async (input) => ({
        ok: true as const,
        ts: input.channelId === 'D100' ? '1700000250.000100' : '1700000350.000100',
      })),
    });
    const countsEvents: Array<{ counts: SlackTodoCounts; broadcast: boolean }> = [];
    const service = new SlackInboxService({
      store,
      listener: createStubListener(api),
      onCountsChanged: (counts, options) => countsEvents.push({ counts, broadcast: options.broadcast }),
    });

    // 1. Reply to dm2 -> dm1 is auto-reconciled by DM watermark; local reply text enriches <@U_NOAH>
    const dmReplyRes = await service.replyTodo({
      todoId: dm2.id,
      text: 'cc <@U_NOAH> **done**',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(dmReplyRes.ok).toBe(true);
    if (!dmReplyRes.ok) throw new Error('expected ok');
    expect(dmReplyRes.todo?.replyText).toBe('cc <@U_NOAH|Noah Wu> *done*');
    expect(store.getTodoById(dm1.id)?.status).toBe('replied');
    expect(store.getReplyWatermarkMap(['dm:D100']).get('dm:D100')).toBe(1700000250000100);
    expect(dmReplyRes.counts?.pending).toBe(1); // Only C200 remains pending
    expect(countsEvents[0]).toEqual({ counts: dmReplyRes.counts, broadcast: true });

    // 2. Reply to channel mention -> records thread watermark
    const chReplyRes = await service.replyTodo({
      todoId: ch.id,
      text: 'checked',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(chReplyRes.ok).toBe(true);
    expect(
      store.getReplyWatermarkMap(['thread:C200:1700000300.000100']).get(
        'thread:C200:1700000300.000100',
      ),
    ).toBe(1700000350000100);
    expect(store.getCounts().pending).toBe(0);
  });

  it('handles reactTodo conditional markDone (true vs false) and alreadyReacted idempotency', async () => {
    const store = createMemoryStore();
    const todo = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C100',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000100.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'ping',
      displayText: 'ping',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000100000,
    });

    const api = createStubApi({
      addReaction: vi
        .fn()
        .mockResolvedValueOnce({ ok: true as const, alreadyReacted: false })
        .mockResolvedValueOnce({ ok: true as const, alreadyReacted: true }),
    });
    const countsEvents: Array<{ counts: SlackTodoCounts; broadcast: boolean }> = [];
    const service = new SlackInboxService({
      store,
      listener: createStubListener(api),
      onCountsChanged: (counts, options) => countsEvents.push({ counts, broadcast: options.broadcast }),
    });

    // markDone: false -> stays pending, broadcasts updated reactions pill state
    const keepPending = await service.reactTodo({
      todoId: todo.id,
      emoji: 'eyes',
      markDone: false,
      confirmed: true,
    });
    expect(keepPending.ok).toBe(true);
    expect(store.getTodoById(todo.id)?.status).toBe('pending');
    expect(store.getTodoById(todo.id)?.reactions).toEqual([
      { emoji: 'eyes', count: 1, reactedByMe: true },
    ]);
    expect(countsEvents).toHaveLength(1);
    expect(countsEvents[0]?.broadcast).toBe(true);

    // markDone: true + alreadyReacted -> marks done & broadcasts counts
    const completeRes = await service.reactTodo({
      todoId: todo.id,
      emoji: 'white_check_mark',
      markDone: true,
      confirmed: true,
    });
    expect(completeRes.ok).toBe(true);
    if (!completeRes.ok) throw new Error('expected ok');
    expect(completeRes.todo?.status).toBe('done');
    expect(completeRes.message).toBe('已添加该表情，并标为已完成');
    expect(countsEvents).toHaveLength(2);
    expect(countsEvents[1]?.broadcast).toBe(true);
  });

  it('triggers one-time avatar backfill in listMentionTargets and skips redundant API syncs afterward', async () => {
    const store = createMemoryStore();
    // Seed a user with missing avatarUrl (simulating pre-avatar-migration directory)
    store.upsertUser({
      userId: 'U_ALICE',
      displayName: 'Alice',
      realName: 'Alice Chen',
      username: 'alice',
      avatarUrl: null,
      isBot: false,
      updatedAt: 1700000000000,
    });

    const syncUsersMock = vi.fn(async () => {
      store.upsertUser({
        userId: 'U_ALICE',
        displayName: 'Alice',
        realName: 'Alice Chen',
        username: 'alice',
        avatarUrl: 'https://avatars.slack-edge.com/alice_72.png',
        isBot: false,
        updatedAt: 1700000100000,
      });
      return { ok: true, count: 1 };
    });
    const syncGroupsMock = vi.fn(async () => {
      store.upsertUserGroup({
        groupId: 'S_ENG',
        handle: 'eng',
        name: 'Engineering',
        updatedAt: 1700000100000,
      });
      return { ok: true, count: 1 };
    });

    const api = createStubApi({
      syncUserDirectory: syncUsersMock,
      syncUserGroupsDirectory: syncGroupsMock,
    });
    const service = new SlackInboxService({
      store,
      listener: createStubListener(api),
      now: () => 1700000100000,
    });

    // First call sees missing avatars & no backfill flag -> triggers directory sync & sets meta flag
    const first = await service.listMentionTargets();
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected ok');
    expect(first.refreshed).toBe(true);
    expect(first.userCount).toBe(1);
    expect(first.groupCount).toBe(1);
    expect(store.getMeta('users_avatar_backfilled_v1')).toBe('1');
    expect(first.candidates).toEqual([
      {
        id: 'S_ENG',
        kind: 'usergroup',
        displayName: 'eng',
        handle: 'eng',
        subtitle: 'Engineering',
        avatarUrl: null,
        isBot: false,
      },
      {
        id: 'U_ALICE',
        kind: 'user',
        displayName: 'Alice',
        handle: 'alice',
        subtitle: 'Alice Chen',
        avatarUrl: 'https://avatars.slack-edge.com/alice_72.png',
        isBot: false,
      },
    ]);

    // Second call (without forceRefresh) hits SQLite directly with ZERO Slack API calls
    const second = await service.listMentionTargets();
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.refreshed).toBe(false);
    }
    expect(syncUsersMock).toHaveBeenCalledTimes(1);
    expect(syncGroupsMock).toHaveBeenCalledTimes(1);
  });

  it('updates todo status and runs manual syncTodos with counts notification', async () => {
    const store = createMemoryStore();
    const todo = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D100',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000100.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'hello',
      displayText: 'hello',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000100000,
    });

    const syncCounts: SlackTodoCounts = {
      pending: 0,
      snoozed: 1,
      replied: 0,
      done: 0,
      ignored: 0,
      total: 1,
    };
    const listener = createStubListener(createStubApi(), {
      syncNow: vi.fn(async () => ({
        ok: true,
        insertedCount: 2,
        skippedRepliedCount: 1,
        autoResolvedCount: 0,
        counts: syncCounts,
      })),
    });

    const countsEvents: Array<{ counts: SlackTodoCounts; broadcast: boolean }> = [];
    const service = new SlackInboxService({
      store,
      listener,
      onCountsChanged: (counts, options) => countsEvents.push({ counts, broadcast: options.broadcast }),
    });

    const updateRes = service.updateTodoStatus({
      todoId: todo.id,
      status: 'snoozed',
      until: '1h',
      note: 'after standup',
    });
    expect(updateRes.ok).toBe(true);
    if (updateRes.ok) {
      expect(updateRes.todo?.status).toBe('snoozed');
      expect(updateRes.todo?.note).toBe('after standup');
    }
    expect(countsEvents[0]?.broadcast).toBe(true);

    const invalidSync = await service.syncTodos(999);
    expect(invalidSync.ok).toBe(false);

    const syncRes = await service.syncTodos(24);
    expect(syncRes).toEqual({
      ok: true,
      counts: syncCounts,
      insertedCount: 2,
      skippedRepliedCount: 1,
      autoResolvedCount: 0,
      message: undefined,
    });
    expect(listener.syncNow).toHaveBeenCalledWith(24);
    expect(countsEvents[1]).toEqual({ counts: syncCounts, broadcast: false });
  });

  it('enforces per-todoId in-flight reply mutex, rejects duplicate sends fail-closed, allows other todoIds concurrently, and releases in finally', async () => {
    const store = createMemoryStore();
    const todo1 = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D100',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000100.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'msg 1',
      displayText: 'msg 1',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000100000,
    });
    const todo2 = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D200',
      channelName: 'DM · Bob',
      channelType: 'im',
      messageTs: '1700000200.000100',
      threadTs: null,
      senderId: 'U_BOB',
      senderName: 'Bob',
      text: 'msg 2',
      displayText: 'msg 2',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000200000,
    });

    let resolveFirst!: (value: { ok: false; message: string }) => void;
    const firstGate = new Promise<{ ok: false; message: string }>((resolve) => {
      resolveFirst = resolve;
    });

    const postMessageMock = vi.fn(async (input: { channelId: string }) => {
      if (input.channelId === 'D100' && postMessageMock.mock.calls.length === 1) {
        return firstGate;
      }
      return { ok: true as const, ts: '1700000500.000100' };
    });

    const service = new SlackInboxService({
      store,
      listener: createStubListener(createStubApi({ postMessage: postMessageMock })),
    });

    // 1. Start in-flight reply on todo1
    const firstAttempt = service.replyTodo({
      todoId: todo1.id,
      text: 'first send',
      sendToMainChannel: false,
      confirmed: true,
    });

    // 2. Concurrent duplicate reply on the SAME todoId fails closed immediately
    const duplicate = await service.replyTodo({
      todoId: todo1.id,
      text: 'duplicate send',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.message).toContain('正在发送中');
    }

    // 3. Different todoId can still send concurrently without being blocked
    const otherTodoRes = await service.replyTodo({
      todoId: todo2.id,
      text: 'reply to bob',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(otherTodoRes.ok).toBe(true);

    // 4. Finish first attempt with failure -> finally releases lock so retry succeeds
    resolveFirst({ ok: false, message: 'transient error' });
    const firstRes = await firstAttempt;
    expect(firstRes.ok).toBe(false);

    const retryRes = await service.replyTodo({
      todoId: todo1.id,
      text: 'retry send',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(retryRes.ok).toBe(true);
    // Called once for todo1 initial, once for todo2, once for todo1 retry (never for duplicate!)
    expect(postMessageMock).toHaveBeenCalledTimes(3);
  });

  it('supports optional model/effort overrides in assistReply with suffix stripping and clampAgyEffortForModel', async () => {
    const store = createMemoryStore();
    const todo = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D100',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000100.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'can you review PR #42?',
      displayText: 'can you review PR #42?',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000100000,
    });

    const assistMock = vi.fn(async (req: { model?: string; effort?: string }) => ({
      ok: true as const,
      text: `draft via ${req.model ?? ''}/${req.effort ?? ''}`,
      model: req.model ?? 'default',
      durationMs: 42,
    }));

    const service = new SlackInboxService({
      store,
      listener: createStubListener(createStubApi()),
      agyAssist: {
        assistReply: assistMock,
        cancelActive: vi.fn(() => true),
      },
      getAgyConfig: () => ({ model: 'gemini-4-hydrogen', effort: 'low' }),
    });

    // 1. Default config used when no override provided
    const defaultRes = await service.assistReply({
      todoId: todo.id,
      action: 'draft',
      draftText: '',
      contextMessages: [],
    });
    expect(defaultRes.ok).toBe(true);
    expect(assistMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: 'gemini-4-hydrogen',
        effort: 'low',
      }),
    );

    // 2. Explicit model + effort override strips suffix and clamps xhigh -> high for Claude Sonnet 5.5
    const overrideRes = await service.assistReply({
      todoId: todo.id,
      action: 'polish',
      draftText: 'looking now',
      contextMessages: [],
      model: 'claude-sonnet-5-5-low',
      effort: 'xhigh',
    });
    expect(overrideRes.ok).toBe(true);
    expect(assistMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: 'claude-sonnet-5-5',
        effort: 'high',
      }),
    );

    // 3. Invalid model override fails closed without invoking AGY CLI
    const invalidRes = await service.assistReply({
      todoId: todo.id,
      action: 'draft',
      draftText: '',
      contextMessages: [],
      model: 'bad; rm -rf /',
    });
    expect(invalidRes.ok).toBe(false);
    expect(assistMock).toHaveBeenCalledTimes(2);
  });

  it('supports fetchFilePreview/Bytes with LRU caching & server-side URL resolution, batchUpdateStatus, drafts lifecycle, reaction toggle remove, and streaming assist', async () => {
    const store = createMemoryStore();
    const t1 = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C100',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700001000.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'see image',
      displayText: 'see image',
      permalink: null,
      hasFiles: true,
      files: [
        {
          id: 'F_IMG1',
          name: 'screen.png',
          mimetype: 'image/png',
          size: 10,
          isImage: true,
          thumbUrl: 'https://files.slack.com/files-tmb/T1-F_IMG1/screen_720.png',
          urlPrivate: 'https://files.slack.com/files-pri/T1-F_IMG1/screen.png',
        },
      ],
      reactions: [{ emoji: 'eyes', count: 2, reactedByMe: true }],
      messageCreatedAt: 1700001000000,
    });
    const t2 = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C100',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700001005.000100',
      threadTs: null,
      senderId: 'U_BOB',
      senderName: 'Bob',
      text: 'second item',
      displayText: 'second item',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700001005000,
    });
    expect(t1.inserted && t2.inserted).toBe(true);

    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fetchBytesMock = vi.fn(async () => ({
      ok: true as const,
      bytes: pngBuf,
      mimetype: 'image/png',
      size: pngBuf.byteLength,
    }));
    const removeReactionMock = vi.fn(async () => ({ ok: true as const, alreadyAbsent: false }));

    const api = createStubApi({
      fetchAuthenticatedFileBytes: fetchBytesMock,
      removeReaction: removeReactionMock,
      getTodoContext: vi.fn(async (_todo, opts) => {
        opts?.onContextFiles?.([
          {
            id: 'F_CTX_IMG',
            name: 'ctx.png',
            mimetype: 'image/png',
            size: 8,
            isImage: true,
            urlPrivate: 'https://files.slack.com/files-pri/T1-F_CTX_IMG/ctx.png',
          },
        ]);
        return { ok: true as const, mode: 'thread' as const, messages: [] };
      }),
    });

    const draftEvents: Array<{ todoId: number; text: string | null }> = [];
    const streamEvents: Array<{ delta: string; fullText: string; done: boolean; requestId?: string }> = [];

    const service = new SlackInboxService({
      store,
      listener: createStubListener(api),
      agyAssist: {
        assistReply: vi.fn(async (req) => {
          expect(req.tone).toBe('concise');
          expect(req.stylePrompt).toBe('简短直接');
          req.onStreamDelta?.('好的，', '好的，');
          req.onStreamDelta?.('马上看', '好的，马上看');
          return { ok: true as const, text: '好的，马上看', model: 'gemini-4-hydrogen-low', durationMs: 12 };
        }),
        cancelActive: vi.fn(() => true),
      },
      getAgyConfig: () => ({
        model: 'gemini-4-hydrogen',
        effort: 'low',
        stylePrompt: '简短直接',
      }),
      onDraftUpdated: (todoId, draft) => {
        draftEvents.push({ todoId, text: draft?.draftText ?? null });
      },
      onAssistStream: (ev) => {
        streamEvents.push({
          delta: ev.delta,
          fullText: ev.fullText,
          done: ev.done,
          requestId: ev.requestId,
        });
      },
    });

    // 1. File preview resolves from SQLite and caches in LRU (2nd call makes 0 network fetches!)
    const prev1 = await service.fetchFilePreview({ todoId: t1.id, fileId: 'F_IMG1' });
    expect(prev1.ok).toBe(true);
    if (prev1.ok) {
      expect(prev1.dataUrl).toContain('data:image/png;base64,');
      expect(prev1.name).toBe('screen.png');
    }
    const prev2 = await service.fetchFilePreviewBytes({ todoId: t1.id, fileId: 'F_IMG1' });
    expect(prev2.ok).toBe(true);
    expect(fetchBytesMock).toHaveBeenCalledTimes(1);
    expect(fetchBytesMock).toHaveBeenCalledWith(
      'https://files.slack.com/files-tmb/T1-F_IMG1/screen_720.png',
    );

    // Context file populated via getTodoContext is also resolvable server-side
    await service.getTodoContext(t1.id);
    const ctxPrev = await service.fetchFilePreviewBytes({ todoId: t1.id, fileId: 'F_CTX_IMG' });
    expect(ctxPrev.ok).toBe(true);
    expect(fetchBytesMock).toHaveBeenCalledTimes(2);

    // Unknown fileId fails closed
    const badPrev = await service.fetchFilePreviewBytes({ todoId: t1.id, fileId: 'F_NOPE' });
    expect(badPrev.ok).toBe(false);

    // 2. reactTodo remove: true removes reaction without marking done
    const rmRes = await service.reactTodo({
      todoId: t1.id,
      emoji: 'eyes',
      markDone: true,
      remove: true,
      confirmed: true,
    });
    expect(rmRes.ok).toBe(true);
    expect(removeReactionMock).toHaveBeenCalledTimes(1);
    expect(store.getTodoById(t1.id)?.status).toBe('pending');
    expect(store.getTodoById(t1.id)?.reactions).toEqual([
      { emoji: 'eyes', count: 1, reactedByMe: false },
    ]);

    // 3. Drafts save, list, empty auto-delete, and replyTodo auto-cleanup
    expect(
      service.saveDraft({
        todoId: t1.id,
        draftText: 'draft 1',
        pickedMentions: [{ displayName: 'Alice', token: '<@U_ALICE>' }],
      }),
    ).toEqual({ ok: true });
    const draftsRes = service.listDrafts();
    expect(draftsRes.ok).toBe(true);
    if (draftsRes.ok) {
      expect(draftsRes.drafts).toHaveLength(1);
    }

    // Replying clears draft and emits onDraftUpdated(todoId, null)
    const replyRes = await service.replyTodo({
      todoId: t1.id,
      text: 'sent!',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(replyRes.ok).toBe(true);
    expect(draftEvents).toEqual([
      { todoId: t1.id, text: 'draft 1' },
      { todoId: t1.id, text: null },
    ]);
    const draftsAfterReply = service.listDrafts();
    expect(draftsAfterReply.ok && draftsAfterReply.drafts).toEqual([]);

    // 4. batchUpdateStatus updates multiple todos
    const batchRes = service.batchUpdateStatus({ todoIds: [t1.id, t2.id], status: 'done' });
    expect(batchRes.ok).toBe(true);
    if (batchRes.ok) {
      expect(batchRes.updatedCount).toBe(2);
      expect(batchRes.counts?.done).toBe(2);
    }

    // 5. assistReply forwards tone & stylePrompt and emits incremental + final done: true stream events
    const assistRes = await service.assistReply({
      todoId: t2.id,
      action: 'draft',
      draftText: '',
      contextMessages: [],
      tone: 'concise',
      requestId: 'req-42',
    });
    expect(assistRes.ok).toBe(true);
    expect(streamEvents).toEqual([
      { delta: '好的，', fullText: '好的，', done: false, requestId: 'req-42' },
      { delta: '马上看', fullText: '好的，马上看', done: false, requestId: 'req-42' },
      { delta: '', fullText: '好的，马上看', done: true, requestId: 'req-42' },
    ]);
  });

  it('fails closed on replyTodo and primary-message reactTodo when todo isDeleted while still allowing reactions on non-deleted context targetTs', async () => {
    const store = createMemoryStore();
    const inserted = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_DEL',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700009000.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: '<@U_ME> will be deleted',
      displayText: '<@U_ME|Me> will be deleted',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700009000000,
    });
    expect(inserted.inserted).toBe(true);
    expect(store.markTodoDeletedByTs('C_DEL', '1700009000.000100')).toEqual({
      updated: true,
      todoId: inserted.id,
    });

    const removeReactionMock = vi.fn(async () => ({ ok: true as const, alreadyAbsent: false }));
    const api = createStubApi({
      removeReaction: removeReactionMock,
    });
    const service = new SlackInboxService({
      store,
      listener: createStubListener(api),
    });

    // 1. Reply to deleted message fails closed without calling postMessage
    const replyRes = await service.replyTodo({
      todoId: inserted.id,
      text: 'too late',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(replyRes).toEqual({
      ok: false,
      message: '原消息已在 Slack 中撤回，无法发送回复',
    });
    expect(api.postMessage).not.toHaveBeenCalled();

    // 2. React (add & remove) targeting primary deleted message fails closed
    const addPrimary = await service.reactTodo({
      todoId: inserted.id,
      emoji: 'eyes',
      markDone: false,
      confirmed: true,
    });
    expect(addPrimary).toEqual({
      ok: false,
      message: '原消息已在 Slack 中撤回，无法添加或取消表情回应',
    });

    const addExplicitPrimary = await service.reactTodo({
      todoId: inserted.id,
      emoji: 'eyes',
      targetTs: '1700009000.000100',
      markDone: false,
      remove: true,
      confirmed: true,
    });
    expect(addExplicitPrimary).toEqual({
      ok: false,
      message: '原消息已在 Slack 中撤回，无法添加或取消表情回应',
    });
    expect(api.addReaction).not.toHaveBeenCalled();
    expect(removeReactionMock).not.toHaveBeenCalled();

    // 3. React targeting a different, non-deleted context message `targetTs` is still allowed
    const reactContext = await service.reactTodo({
      todoId: inserted.id,
      emoji: '+1',
      targetTs: '1700009050.000200',
      markDone: false,
      confirmed: true,
    });
    expect(reactContext.ok).toBe(true);
    expect(api.addReaction).toHaveBeenCalledWith({
      channelId: 'C_DEL',
      messageTs: '1700009050.000200',
      emoji: '+1',
      confirmed: true,
    });
  });

  it('supports getTodoById and preserves both emojis on concurrent reactTodo calls via transactional re-read', async () => {
    const store = createMemoryStore();
    const inserted = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_REACT',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700010000.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'concurrent reactions test',
      displayText: 'concurrent reactions test',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700010000000,
    });
    expect(inserted.inserted).toBe(true);

    const api = createStubApi({
      addReaction: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true as const, alreadyReacted: false };
      }),
    });
    const service = new SlackInboxService({
      store,
      listener: createStubListener(api),
    });

    const single = service.getTodoById(inserted.id);
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.todo?.id).toBe(inserted.id);
    }
    expect(service.getTodoById(99999).ok).toBe(false);

    // Fire two concurrent reactions on the same todo -> both must survive without overwriting each other
    const [r1, r2] = await Promise.all([
      service.reactTodo({
        todoId: inserted.id,
        emoji: 'eyes',
        markDone: false,
        confirmed: true,
      }),
      service.reactTodo({
        todoId: inserted.id,
        emoji: 'rocket',
        markDone: false,
        confirmed: true,
      }),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    const finalTodo = store.getTodoById(inserted.id);
    expect(finalTodo?.reactions?.map((r) => r.emoji).sort()).toEqual(['eyes', 'rocket']);
  });

  it('normalizes long Slack assist context messages (>4000 chars, >30 items, >8000 draftText) without rejecting valid threads, while failing closed on abusive payloads', async () => {
    const store = createMemoryStore();
    const todo = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_LONG',
      channelName: '#eng-reports',
      channelType: 'channel',
      messageTs: '1700020000.000100',
      threadTs: '1700020000.000000',
      senderId: 'U_BOT',
      senderName: 'ReportBot',
      text: 'Long report in thread',
      displayText: 'Long report in thread',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700020000000,
    });
    expect(todo.inserted).toBe(true);

    const assistMock = vi.fn(
      async (req: {
        readonly draftText: string;
        readonly contextMessages: readonly {
          readonly senderName: string;
          readonly text: string;
          readonly isTarget: boolean;
        }[];
      }) => ({
        ok: true as const,
        text: `ok:${req.contextMessages.length}:${req.draftText.length}`,
        model: 'gemini-4-neon',
        durationMs: 120,
      }),
    );

    const service = new SlackInboxService({
      store,
      listener: createStubListener(createStubApi()),
      agyAssist: {
        assistReply: assistMock,
        cancelActive: vi.fn(() => true),
      },
    });

    // 1. Thread with 40 messages, an earlier target, a >4000-char message with a surrogate-pair emoji
    //    straddling index 4000, and a >8000-char draftText must succeed and normalize safely.
    const emojiAtBoundary = `${'a'.repeat(3999)}🚀${'b'.repeat(2500)}`;
    const draftEmojiAtBoundary = `${'d'.repeat(7999)}🚀${'z'.repeat(1000)}`;
    const fortyMessages = Array.from({ length: 40 }, (_, idx) => ({
      senderName: idx === 2 ? `Sender-${'x'.repeat(200)}` : `User-${idx}`,
      text: idx === 2 ? emojiAtBoundary : `message-${idx}`,
      isTarget: idx === 2,
    }));

    const res = await service.assistReply({
      todoId: todo.id,
      action: 'draft',
      draftText: draftEmojiAtBoundary,
      contextMessages: fortyMessages,
    });
    expect(res.ok).toBe(true);
    expect(assistMock).toHaveBeenCalledTimes(1);

    const passedReq = assistMock.mock.calls[0]?.[0];
    const passedContext = passedReq?.contextMessages ?? [];
    expect(passedContext).toHaveLength(30);
    // Earlier target preserved at index 0, followed by the latest 29 messages (indices 11..39)
    expect(passedContext[0]?.isTarget).toBe(true);
    expect(passedContext[0]?.senderName.length).toBe(128);
    // Surrogate pair at index 3999..4000 must NOT leave a dangling high surrogate
    expect(passedContext[0]?.text.length).toBe(3999);
    expect(passedContext[1]?.text).toBe('message-11');
    expect(passedContext[29]?.text).toBe('message-39');
    // Surrogate pair at index 7999..8000 in draftText must NOT leave a dangling high surrogate
    expect(passedReq?.draftText.length).toBe(7999);

    // 2. Truly abusive input (>50,000 chars or >100 messages) must still fail closed with field path
    const abusiveTextRes = await service.assistReply({
      todoId: todo.id,
      action: 'draft',
      draftText: '',
      contextMessages: [{ senderName: 'Bob', text: 'x'.repeat(50_001), isTarget: false }],
    });
    expect(abusiveTextRes.ok).toBe(false);
    if (!abusiveTextRes.ok) {
      expect(abusiveTextRes.message).toContain('contextMessages.0.text');
    }

    const abusiveCountRes = await service.assistReply({
      todoId: todo.id,
      action: 'draft',
      draftText: '',
      contextMessages: Array.from({ length: 101 }, (_, idx) => ({
        senderName: 'Bob',
        text: `m${idx}`,
        isTarget: false,
      })),
    });
    expect(abusiveCountRes.ok).toBe(false);
    if (!abusiveCountRes.ok) {
      expect(abusiveCountRes.message).toContain('contextMessages');
    }
    expect(assistMock).toHaveBeenCalledTimes(1);
  });

  it('reconcileExternalReply auto-resolves matching thread & DM pending todos and broadcasts updated counts', () => {
    const store = createMemoryStore();
    const countBroadcasts: Array<{ pending: number; replied: number; broadcast: boolean }> = [];

    const threadTodo = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_ENG_01',
      channelName: '#eng-pr',
      channelType: 'channel',
      messageTs: '1700030000.000100',
      threadTs: '1700030000.000100',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'Please review PR #88',
      displayText: 'Please review PR #88',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700030000000,
    });
    const newerThreadTodo = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_ENG_01',
      channelName: '#eng-pr',
      channelType: 'channel',
      messageTs: '1700030000.000900',
      threadTs: '1700030000.000100',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'Follow-up question after reply',
      displayText: 'Follow-up question after reply',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700030000900,
    });
    const dmTodo = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D_DM_01',
      channelName: 'DM · Bob',
      channelType: 'im',
      messageTs: '1700030010.000100',
      threadTs: null,
      senderId: 'U_BOB',
      senderName: 'Bob',
      text: 'Can we deploy?',
      displayText: 'Can we deploy?',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700030010000,
    });
    expect(threadTodo.inserted && newerThreadTodo.inserted && dmTodo.inserted).toBe(true);

    const service = new SlackInboxService({
      store,
      listener: createStubListener(createStubApi()),
      onCountsChanged: (counts, opts) => {
        countBroadcasts.push({
          pending: counts.pending,
          replied: counts.replied,
          broadcast: opts.broadcast,
        });
      },
    });

    // 1. Thread reply at .000500 auto-resolves .000100 while preserving newer .000900
    const resThread = service.reconcileExternalReply({
      channelId: 'C_ENG_01',
      threadTs: '1700030000.000100',
      messageTs: '1700030000.000500',
      summary: 'Approved and posted review comment',
    });
    expect(resThread.ok).toBe(true);
    expect(resThread.resolvedIds).toEqual([threadTodo.id]);
    expect(store.getTodoById(threadTodo.id)?.status).toBe('replied');
    expect(store.getTodoById(threadTodo.id)?.replyText).toBe('Approved and posted review comment');
    expect(store.getTodoById(newerThreadTodo.id)?.status).toBe('pending');
    expect(countBroadcasts).toEqual([{ pending: 2, replied: 1, broadcast: true }]);

    // 2. DM reply using ISO executedAt auto-resolves pending DM todo
    const resDm = service.reconcileExternalReply({
      channelId: 'D_DM_01',
      executedAt: '2026-12-25T08:00:00.000Z',
      summary: 'Replied via Agent IM approval',
    });
    expect(resDm.ok).toBe(true);
    expect(resDm.resolvedIds).toEqual([dmTodo.id]);
    expect(store.getTodoById(dmTodo.id)?.status).toBe('replied');
    expect(countBroadcasts).toHaveLength(2);
    expect(countBroadcasts[1]).toEqual({ pending: 1, replied: 2, broadcast: true });

    // 3. Replaying an already-reconciled reply does NOT trigger spurious broadcasts
    const resReplay = service.reconcileExternalReply({
      channelId: 'C_ENG_01',
      threadTs: '1700030000.000100',
      messageTs: '1700030000.000500',
    });
    expect(resReplay.ok).toBe(true);
    expect(resReplay.resolvedIds).toEqual([]);
    expect(countBroadcasts).toHaveLength(2);

    // 4. Regression (P0): when flow approval emits the *incoming trigger* messageTs
    //    (equal to todo.messageTs), both thread-reply and DM todos MUST resolve cleanly.
    const resTriggerThread = service.reconcileExternalReply({
      channelId: 'C_ENG_01',
      threadTs: '1700030000.000100',
      messageTs: '1700030000.000900',
      summary: 'Approved reply to triggering thread message',
    });
    expect(resTriggerThread.ok).toBe(true);
    expect(resTriggerThread.resolvedIds).toEqual([newerThreadTodo.id]);
    expect(store.getTodoById(newerThreadTodo.id)?.status).toBe('replied');

    const dmTriggerTodo = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D_DM_02',
      channelName: 'DM · Bob',
      channelType: 'im',
      messageTs: '1700031000.000200',
      threadTs: null,
      senderId: 'U_BOB',
      senderName: 'Bob',
      text: 'Ping about deployment',
      displayText: 'Ping about deployment',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700031000000,
    });
    expect(dmTriggerTodo.inserted).toBe(true);
    const resTriggerDm = service.reconcileExternalReply({
      channelId: 'D_DM_02',
      messageTs: '1700031000.000200',
      summary: 'Approved DM reply',
    });
    expect(resTriggerDm.ok).toBe(true);
    expect(resTriggerDm.resolvedIds).toEqual([dmTriggerTodo.id]);
    expect(store.getTodoById(dmTriggerTodo.id)?.status).toBe('replied');
  });

  it('heals empty-text todos on getTodoContext via onTargetText without mutating status and broadcasts updated counts', async () => {
    const store = createMemoryStore();
    const inserted = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D0000CTX01',
      channelName: 'DM · BriefBot',
      channelType: 'im',
      messageTs: '1700040000.000100',
      threadTs: null,
      senderId: 'U0000BOT01',
      senderName: 'BriefBot',
      botId: 'B0000BRIEF1',
      text: '',
      displayText: '',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700040000000,
    });
    expect(inserted.inserted).toBe(true);
    store.markDone(inserted.id, 'already checked');

    const broadcasts: boolean[] = [];
    const api = createStubApi({
      getTodoContext: vi.fn(async (_todo, options) => {
        options?.onTargetText?.({
          text: '*Morning Brief*\n\nSummary body',
          displayText: '*Morning Brief*\n\nSummary body',
          files: [],
          hasFiles: false,
        });
        return {
          ok: true as const,
          mode: 'channel' as const,
          messages: [
            {
              ts: '1700040000.000100',
              time: '12-25 08:30',
              senderName: 'BriefBot',
              senderAvatarUrl: null,
              text: '*Morning Brief*\n\nSummary body',
              isTarget: true,
            },
          ],
        };
      }),
    });

    const service = new SlackInboxService({
      store,
      listener: createStubListener(api),
      onCountsChanged: (_counts, opts) => {
        broadcasts.push(opts.broadcast);
      },
    });

    const res = await service.getTodoContext(inserted.id);
    expect(res.ok).toBe(true);
    const healed = store.getTodoById(inserted.id);
    expect(healed?.displayText).toBe('*Morning Brief*\n\nSummary body');
    expect(healed?.status).toBe('done');
    expect(healed?.note).toBe('already checked');
    expect(broadcasts).toEqual([true]);
  });

  it('resolves permalink previews with bounded cache, singleflight dedup, and live SQLite todo match refresh', async () => {
    const store = createMemoryStore();
    const inserted = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C01ENG001',
      channelName: '#engineering',
      channelType: 'channel',
      messageTs: '1798261315.870959',
      threadTs: '1798260281.003499',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: '@reviewer merge',
      displayText: '@reviewer merge',
      permalink:
        'https://acme.slack.com/archives/C01ENG001/p1798261315870959?thread_ts=1798260281.003499&cid=C01ENG001',
      hasFiles: false,
      messageCreatedAt: 1798261315870,
    });
    expect(inserted.inserted).toBe(true);

    let resolveFetch: (() => void) | null = null;
    const fetchPermalinkPreview = vi.fn(async (ref) => {
      await new Promise<void>((resolve) => {
        resolveFetch = resolve;
      });
      return {
        ok: true as const,
        preview: {
          permalink: ref.permalink,
          channelId: ref.channelId,
          channelName: 'engineering',
          channelType: 'channel' as const,
          messageTs: ref.messageTs,
          threadTs: ref.threadTs,
          isThreadReply: true,
          senderName: 'Alice',
          senderAvatarUrl: null,
          text: '@reviewer merge',
          time: '13:01',
          replyCount: 2,
        },
      };
    });

    const service = new SlackInboxService({
      store,
      listener: createStubListener(createStubApi({ fetchPermalinkPreview })),
    });

    const url =
      'https://acme.slack.com/archives/C01ENG001/p1798261315870959?thread_ts=1798260281.003499&cid=C01ENG001';

    // Concurrent calls share one singleflight Slack API request
    const p1 = service.resolvePermalinkPreview({ url });
    const p2 = service.resolvePermalinkPreview({ url });
    resolveFetch!();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(fetchPermalinkPreview).toHaveBeenCalledTimes(1);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (r1.ok) {
      expect(r1.preview.matchingTodoId).toBe(inserted.id);
      expect(r1.preview.matchingTodoStatus).toBe('pending');
    }

    // Mutate local todo status; cached preview still reflects live SQLite status without re-fetching
    store.updateStatus(inserted.id, 'done');
    const r3 = await service.resolvePermalinkPreview({ url });
    expect(fetchPermalinkPreview).toHaveBeenCalledTimes(1);
    expect(r3.ok).toBe(true);
    if (r3.ok) {
      expect(r3.preview.matchingTodoId).toBe(inserted.id);
      expect(r3.preview.matchingTodoStatus).toBe('done');
    }

    // Rejects non-Slack URLs fail-closed
    const invalid = await service.resolvePermalinkPreview({ url: 'https://evil.example.com/archives/C01ENG001/p1798261315870959' });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.code).toBe('invalid_url');
    }
  });

  it('enforces confirmed: true, in-flight lock, and watermark reconciliation on replyByLink', async () => {
    const store = createMemoryStore();
    const inserted = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C01ENG001',
      channelName: '#engineering',
      channelType: 'channel',
      messageTs: '1798261315.870959',
      threadTs: '1798260281.003499',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'Please confirm deploy',
      displayText: 'Please confirm deploy',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1798261315870,
    });
    expect(inserted.inserted).toBe(true);

    let finishPost: (() => void) | null = null;
    const postMessage = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        finishPost = resolve;
      });
      return { ok: true as const, ts: '1798261400.000100' };
    });

    const service = new SlackInboxService({
      store,
      listener: createStubListener(createStubApi({ postMessage })),
      now: () => 1798261400000,
    });

    // Unconfirmed reply is rejected before API call
    const unconfirmed = await service.replyByLink({
      channelId: 'C01ENG001',
      channelType: 'channel',
      messageTs: '1798261315.870959',
      threadTs: '1798260281.003499',
      text: 'Deploying now',
      sendToMainChannel: false,
      confirmed: false,
    });
    expect(unconfirmed.ok).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();

    // Concurrent reply to same thread is rejected by in-flight lock
    const first = service.replyByLink({
      channelId: 'C01ENG001',
      channelType: 'channel',
      messageTs: '1798261315.870959',
      threadTs: '1798260281.003499',
      text: 'Deploying now',
      sendToMainChannel: false,
      confirmed: true,
    });
    const dup = await service.replyByLink({
      channelId: 'C01ENG001',
      channelType: 'channel',
      messageTs: '1798261315.870959',
      threadTs: '1798260281.003499',
      text: 'Duplicate click',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(dup.ok).toBe(false);

    finishPost!();
    const res = await first;
    expect(res.ok).toBe(true);
    expect(postMessage).toHaveBeenCalledTimes(1);

    // Matching pending todo in the same thread was reconciled automatically
    expect(store.getTodoById(inserted.id)?.status).toBe('replied');
  });
});
