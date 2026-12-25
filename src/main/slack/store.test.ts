import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrichSlackMentionLabelsLocally, parseSnoozeUntil, SlackInboxStore } from './store';

describe('SlackInboxStore (SQLite WAL)', () => {
  const tempDirs: string[] = [];
  const openStores: SlackInboxStore[] = [];

  function createTempStore(): SlackInboxStore {
    const dir = mkdtempSync(join(tmpdir(), 'spacefold-slack-db-'));
    tempDirs.push(dir);
    const store = new SlackInboxStore(join(dir, 'inbox.sqlite'));
    openStores.push(store);
    return store;
  }

  afterEach(() => {
    while (openStores.length > 0) {
      openStores.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents AUTOINCREMENT ID skipping via SELECT-before-INSERT inside BEGIN IMMEDIATE', () => {
    const store = createTempStore();

    const first = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D100',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000001.000100',
      threadTs: null,
      senderId: 'U1',
      senderName: 'Alice',
      text: 'first msg',
      displayText: 'first msg',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000001000,
    });
    expect(first.inserted).toBe(true);
    expect(first.id).toBe(1);

    // Re-inserting the exact same dedup_key 5 times MUST NOT advance autoincrement sequence
    for (let i = 0; i < 5; i += 1) {
      const dup = store.insertTodoIfNew({
        source: 'dm',
        channelId: 'D100',
        channelName: 'DM · Alice',
        channelType: 'im',
        messageTs: '1700000001.000100',
        threadTs: null,
        senderId: 'U1',
        senderName: 'Alice',
        text: 'first msg',
        displayText: 'first msg',
        permalink: null,
        hasFiles: false,
        messageCreatedAt: 1700000001000,
      });
      expect(dup).toEqual({ inserted: false, id: 1 });
    }

    const second = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C200',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000002.000100',
      threadTs: null,
      senderId: 'U2',
      senderName: 'Bob',
      text: '<@U0> ping',
      displayText: '@Lu ping',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000002000,
    });
    expect(second.inserted).toBe(true);
    expect(second.id).toBe(2); // Strictly sequential #2, NOT #7!
  });

  it('automatically wakes due snoozed items inside read transactions', () => {
    const store = createTempStore();
    const baseNow = 1_700_000_000_000;

    const inserted = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D100',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000010.000100',
      threadTs: null,
      senderId: 'U1',
      senderName: 'Alice',
      text: 'remind me later',
      displayText: 'remind me later',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: baseNow,
      nowMs: baseNow,
    });
    expect(inserted.inserted).toBe(true);

    const snoozed = store.updateStatus(inserted.id, 'snoozed', {
      until: '30m',
      nowMs: baseNow,
    });
    expect(snoozed.ok).toBe(true);
    if (snoozed.ok) {
      expect(snoozed.todo.status).toBe('snoozed');
      expect(snoozed.todo.snoozedUntil).toBe(baseNow + 30 * 60 * 1000);
      expect(snoozed.counts.snoozed).toBe(1);
      expect(snoozed.counts.pending).toBe(0);
    }

    // Before expiry: still snoozed
    const before = store.listTodos('pending', 50, baseNow + 10 * 60 * 1000);
    expect(before.counts.snoozed).toBe(1);
    expect(before.items).toHaveLength(0);

    // At/after expiry: wakes up automatically inside listTodos transaction
    const after = store.listTodos('pending', 50, baseNow + 30 * 60 * 1000);
    expect(after.counts.snoozed).toBe(0);
    expect(after.counts.pending).toBe(1);
    expect(after.items).toHaveLength(1);
    expect(after.items[0]?.status).toBe('pending');
    expect(after.items[0]?.snoozedUntil).toBeNull();
  });

  it('parses snooze durations and advances last_event_ts monotonically', () => {
    const now = new Date('2026-12-04T10:15:00').getTime();
    expect(parseSnoozeUntil('30m', now)).toBe(now + 30 * 60 * 1000);
    expect(parseSnoozeUntil('2h', now)).toBe(now + 2 * 60 * 60 * 1000);
    const tomorrow = parseSnoozeUntil('tomorrow', now);
    expect(tomorrow).not.toBeNull();
    if (tomorrow !== null) {
      const d = new Date(tomorrow);
      expect(d.getDate()).toBe(5);
      expect(d.getHours()).toBe(9);
      expect(d.getMinutes()).toBe(0);
    }
    expect(parseSnoozeUntil('invalid-spec', now)).toBeNull();

    const store = createTempStore();
    store.advanceLastEventTs('1700000100.000100');
    store.advanceLastEventTs('1700000050.000100'); // older ts ignored
    expect(store.getMeta('last_event_ts')).toBe('1700000100.000100');
    store.advanceLastEventTs('1700000200.000100');
    expect(store.getMeta('last_event_ts')).toBe('1700000200.000100');
    expect(store.checkWritable()).toBe(true);
  });

  it('persists monotonic reply watermarks, auto-resolves only strictly older pending/snoozed todos in exact scope, and caches entities with TTL', () => {
    const store = createTempStore();
    const baseNow = 1_700_000_000_000;

    // 1. Insert 2 DM messages (older + newer) and 1 channel mention
    const dmOld = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D100',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000100.000100',
      threadTs: null,
      senderId: 'U1',
      senderName: 'Alice',
      text: 'earlier dm',
      displayText: 'earlier dm',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000100000,
      nowMs: baseNow,
    });
    const dmNew = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D100',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000300.000100',
      threadTs: null,
      senderId: 'U1',
      senderName: 'Alice',
      text: 'follow-up dm after my reply',
      displayText: 'follow-up dm after my reply',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000300000,
      nowMs: baseNow,
    });
    const chMention = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C200',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000150.000100',
      threadTs: null,
      senderId: 'U2',
      senderName: 'Bob',
      text: '<@U0> check this',
      displayText: '@Dev check this',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000150000,
      nowMs: baseNow,
    });
    expect(dmOld.inserted && dmNew.inserted && chMention.inserted).toBe(true);

    // Snooze the channel mention to verify snoozed items also auto-resolve when replied
    store.updateStatus(chMention.id, 'snoozed', { until: '2h', nowMs: baseNow });

    // Batch dedup key check returns all 3 existing keys and excludes unseen keys
    const existing = store.getExistingDedupKeys([
      'D100:1700000100.000100',
      'C200:1700000150.000100',
      'D999:1700000999.000100',
    ]);
    expect(Array.from(existing).sort()).toEqual([
      'C200:1700000150.000100',
      'D100:1700000100.000100',
    ]);

    // 2. Record DM reply at T=200 (between dmOld=100 and dmNew=300)
    const dmReconcile = store.recordMyReplyWatermark(
      {
        scopeKey: 'dm:D100',
        scopeKind: 'dm',
        channelId: 'D100',
        channelType: 'im',
        threadTs: null,
        replyTs: '1700000200.000100',
        replyMicros: 1700000200000100,
        replyText: 'got it',
      },
      baseNow + 1000,
    );
    expect(dmReconcile.updated).toBe(true);
    expect(dmReconcile.resolvedIds).toEqual([dmOld.id]);
    expect(store.getTodoById(dmOld.id)?.status).toBe('replied');
    expect(store.getTodoById(dmOld.id)?.replyText).toBe('got it');
    // Newer follow-up DM stays pending!
    expect(store.getTodoById(dmNew.id)?.status).toBe('pending');
    expect(
      store.hasRepliedAfter({
        channelId: 'D100',
        channelType: 'im',
        messageTs: '1700000100.000100',
        threadTs: null,
      }),
    ).toBe(true);
    expect(
      store.hasRepliedAfter({
        channelId: 'D100',
        channelType: 'im',
        messageTs: '1700000300.000100',
        threadTs: null,
      }),
    ).toBe(false);

    // 3. Record thread reply for chMention (snoozed) -> auto-resolves to replied
    const threadReconcile = store.recordMyReplyWatermark(
      {
        scopeKey: 'thread:C200:1700000150.000100',
        scopeKind: 'thread',
        channelId: 'C200',
        channelType: 'channel',
        threadTs: '1700000150.000100',
        replyTs: '1700000250.000100',
        replyMicros: 1700000250000100,
        replyText: 'checked!',
      },
      baseNow + 2000,
    );
    expect(threadReconcile.resolvedIds).toEqual([chMention.id]);
    expect(store.getTodoById(chMention.id)?.status).toBe('replied');

    // Older out-of-order watermark must NOT regress newer watermark
    const stale = store.recordMyReplyWatermark({
      scopeKey: 'dm:D100',
      scopeKind: 'dm',
      channelId: 'D100',
      channelType: 'im',
      threadTs: null,
      replyTs: '1700000120.000100',
      replyMicros: 1700000120000100,
      replyText: 'old reply',
    });
    expect(stale.updated).toBe(false);
    expect(store.getReplyWatermarkMap(['dm:D100']).get('dm:D100')).toBe(1700000200000100);

    // 4. Persistent entity cache respects TTL
    store.setCachedEntity('user:U1', { name: 'Alice' }, 10_000, baseNow);
    expect(store.getCachedEntity('user:U1', baseNow + 5_000)).toEqual({ name: 'Alice' });
    expect(store.getCachedEntity('user:U1', baseNow + 10_001)).toBeUndefined();

    // 5. Local slack_users & slack_usergroups directory tables + display backfill query
    expect(
      store.upsertUsersBatch([
        {
          userId: 'U1',
          displayName: 'jordan wu',
          realName: 'Jordan Wu',
          username: 'jordan',
          isBot: false,
          updatedAt: baseNow,
        },
      ]),
    ).toBe(1);
    expect(store.countUsers()).toBe(1);
    expect(store.getUser('U1')?.displayName).toBe('jordan wu');

    store.upsertUserGroup({
      groupId: 'S0000GROUP1',
      handle: '@backend-team',
      name: 'Backend Team',
      updatedAt: baseNow,
    });
    expect(store.countUserGroups()).toBe(1);
    expect(store.getUserGroup('S0000GROUP1')).toMatchObject({
      groupId: 'S0000GROUP1',
      handle: 'backend-team',
      name: 'Backend Team',
    });

    const backfillRows = store.listTodosForDisplayBackfill(50);
    // chMention already has displayText '@Dev check this' (no bare Slack tags) -> must NOT trigger backfill!
    expect(backfillRows.some((r) => r.id === chMention.id)).toBe(false);

    // Insert a todo whose display_text still contains a bare `<@U0>` tag -> MUST be returned until enriched
    const bareMention = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C200',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000400.000100',
      threadTs: null,
      senderId: 'U2',
      senderName: 'Bob',
      text: '<@U0> please inspect',
      displayText: '<@U0> please inspect',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000400000,
      nowMs: baseNow,
    });
    expect(bareMention.inserted).toBe(true);
    expect(store.listTodosForDisplayBackfill(50).map((r) => r.id)).toEqual([bareMention.id]);

    store.updateTodoDisplay(bareMention.id, { displayText: '<@U0|jordan wu> please inspect' });
    expect(store.getTodoById(bareMention.id)?.displayText).toBe('<@U0|jordan wu> please inspect');
    // Once enriched, it must NEVER be scanned for display backfill again!
    expect(store.listTodosForDisplayBackfill(50)).toEqual([]);
  });

  it('lists cached users (humans before bots) and usergroups, and enriches local reply mention labels', () => {
    const store = createTempStore();
    const now = Date.now();
    store.upsertUsersBatch(
      [
        {
          userId: 'U_BOT',
          displayName: 'alpha-bot',
          realName: null,
          username: 'alpha-bot',
          isBot: true,
          updatedAt: now,
        },
        {
          userId: 'U_NOAH',
          displayName: 'Noah(devon) Wu',
          realName: 'Devon Wu',
          username: 'noah.wu',
          avatarUrl: 'https://avatars.slack-edge.com/2025-01-01/noah_72.jpg',
          isBot: false,
          updatedAt: now,
        },
        {
          userId: 'U_ALICE',
          displayName: 'Alice',
          realName: 'Alice Chen',
          username: 'alice',
          isBot: false,
          updatedAt: now,
        },
      ],
      now,
    );
    store.upsertUserGroupsBatch(
      [
        { groupId: 'S_QA', handle: '@qa', name: 'QA Team', updatedAt: now },
        { groupId: 'S_BE', handle: 'backend-eng', name: 'Backend Engineering', updatedAt: now },
      ],
      now,
    );

    const listedUsers = store.listUsers(10);
    expect(listedUsers.map((u) => u.userId)).toEqual(['U_ALICE', 'U_NOAH', 'U_BOT']);
    expect(store.getUser('U_NOAH')?.avatarUrl).toBe(
      'https://avatars.slack-edge.com/2025-01-01/noah_72.jpg',
    );
    expect(store.countUsersMissingAvatar()).toBe(2);

    // Todos automatically join senderAvatarUrl from slack_users
    const inserted = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_ENG',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000999.000100',
      threadTs: null,
      senderId: 'U_NOAH',
      senderName: 'Noah(devon) Wu',
      text: 'hello',
      displayText: 'hello',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: now,
      nowMs: now,
    });
    expect(inserted.inserted).toBe(true);
    if (inserted.inserted) {
      expect(inserted.todo.senderAvatarUrl).toBe(
        'https://avatars.slack-edge.com/2025-01-01/noah_72.jpg',
      );
    }

    const listedGroups = store.listUserGroups(10);
    expect(listedGroups.map((g) => g.handle)).toEqual(['backend-eng', 'qa']);

    expect(
      enrichSlackMentionLabelsLocally(
        '<@U_NOAH> <!subteam^S_QA> <!here> <@U_ALICE|Existing> <@U_UNKNOWN> ops@example.com',
        store,
      ),
    ).toBe(
      '<@U_NOAH|Noah(devon) Wu> <!subteam^S_QA|@qa> <!here> <@U_ALICE|Existing> <@U_UNKNOWN> ops@example.com',
    );
  });

  it('auto-migrates legacy slack_users tables missing avatar_url column via Zod PRAGMA check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spacefold-slack-legacy-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'legacy.sqlite');

    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE slack_users (
        user_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        real_name TEXT,
        username TEXT,
        is_bot INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO slack_users (user_id, display_name, real_name, username, is_bot, updated_at)
      VALUES ('U_LEGACY', 'Legacy User', 'Legacy', 'legacy', 0, 1700000000000);
    `);
    legacyDb.close();

    const store = new SlackInboxStore(dbPath);
    openStores.push(store);

    expect(store.getUser('U_LEGACY')).toMatchObject({
      userId: 'U_LEGACY',
      displayName: 'Legacy User',
      avatarUrl: null,
    });
    expect(store.countUsersMissingAvatar()).toBe(1);

    store.upsertUser({
      userId: 'U_LEGACY',
      displayName: 'Legacy User',
      realName: 'Legacy',
      username: 'legacy',
      avatarUrl: 'https://avatars.slack-edge.com/legacy_72.png',
      isBot: false,
      updatedAt: 1700000001000,
    });
    expect(store.getUser('U_LEGACY')?.avatarUrl).toBe('https://avatars.slack-edge.com/legacy_72.png');
    expect(store.countUsersMissingAvatar()).toBe(0);
  });

  it('serves pure reads without BEGIN IMMEDIATE write locks when no snooze is due, and wakes snoozed todos right on time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spacefold-slack-lock-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'inbox.sqlite');
    const store = new SlackInboxStore(dbPath);
    openStores.push(store);

    const baseNow = 1_700_000_000_000;
    const inserted = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D_LOCK',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000001.000100',
      threadTs: null,
      senderId: 'U1',
      senderName: 'Alice',
      text: 'check later',
      displayText: 'check later',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: baseNow,
      nowMs: baseNow,
    });
    expect(inserted.inserted).toBe(true);

    const snoozed = store.updateStatus(inserted.id, 'snoozed', {
      until: '30m',
      nowMs: baseNow,
    });
    expect(snoozed.ok).toBe(true);

    // Hold an exclusive SQLite writer transaction from a second connection on the same WAL database.
    // If listTodos / getCounts / getTodoById tried to open BEGIN IMMEDIATE, they would block/throw SQLITE_BUSY!
    const writerConn = new DatabaseSync(dbPath);
    try {
      writerConn.exec('BEGIN IMMEDIATE');
      const beforeDueNow = baseNow + 5 * 60 * 1000;
      expect(store.getCounts(beforeDueNow).snoozed).toBe(1);
      expect(store.listTodos('snoozed', 20, beforeDueNow).items).toHaveLength(1);
      expect(store.getTodoById(inserted.id, beforeDueNow)?.status).toBe('snoozed');
    } finally {
      writerConn.exec('ROLLBACK');
      writerConn.close();
    }

    // Once due time arrives, read wakes the snoozed item cleanly and clears nextSnoozeDueAtMs
    const dueNow = baseNow + 30 * 60 * 1000;
    expect(store.getTodoById(inserted.id, dueNow)?.status).toBe('pending');
    expect(store.getCounts(dueNow).pending).toBe(1);
  });

  it('atomically skips insertTodoIfNew inside BEGIN IMMEDIATE when a newer reply watermark already exists without advancing AUTOINCREMENT', () => {
    const store = createTempStore();
    const baseNow = 1_700_000_000_000;

    // Record a DM reply watermark at T=200 and a thread reply watermark at T=300
    store.recordMyReplyWatermark(
      {
        scopeKey: 'dm:D_WM',
        scopeKind: 'dm',
        channelId: 'D_WM',
        channelType: 'im',
        threadTs: null,
        replyTs: '1700000200.000100',
        replyMicros: 1700000200000100,
        replyText: 'already replied',
      },
      baseNow,
    );
    store.recordMyReplyWatermark(
      {
        scopeKey: 'thread:C_WM:1700000100.000100',
        scopeKind: 'thread',
        channelId: 'C_WM',
        channelType: 'channel',
        threadTs: '1700000100.000100',
        replyTs: '1700000300.000100',
        replyMicros: 1700000300000100,
        replyText: 'handled in thread',
      },
      baseNow,
    );

    // Older DM (T=150 < 200) and older thread mention (T=250 < 300) must be skipped atomically
    const skippedDm = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D_WM',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000150.000100',
      threadTs: null,
      senderId: 'U1',
      senderName: 'Alice',
      text: 'stale dm',
      displayText: 'stale dm',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000150000,
      nowMs: baseNow,
    });
    expect(skippedDm).toEqual({ inserted: false, id: 0, skippedByWatermark: true });

    const skippedThread = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_WM',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000250.000100',
      threadTs: '1700000100.000100',
      senderId: 'U2',
      senderName: 'Bob',
      text: '<@U0> stale thread msg',
      displayText: '<@U0|Me> stale thread msg',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000250000,
      nowMs: baseNow,
    });
    expect(skippedThread).toEqual({ inserted: false, id: 0, skippedByWatermark: true });

    // Newer message (T=400 > 200) inserts cleanly as id #1 (sequence was never incremented)
    const freshDm = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D_WM',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700000400.000100',
      threadTs: null,
      senderId: 'U1',
      senderName: 'Alice',
      text: 'fresh follow-up',
      displayText: 'fresh follow-up',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000400000,
      nowMs: baseNow,
    });
    expect(freshDm.inserted).toBe(true);
    expect(freshDm.id).toBe(1);
    expect(store.getCounts().pending).toBe(1);
  });

  it('filters listTodosForDisplayBackfill strictly to unresolved bare tags / raw sender IDs and migrates legacy todos tables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spacefold-slack-backfill-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'legacy-todos.sqlite');

    // Create a legacy `todos` table without `needs_display_backfill`
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dedup_key TEXT NOT NULL UNIQUE,
        event_id TEXT,
        source TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        channel_name TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        thread_ts TEXT,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        text TEXT NOT NULL,
        display_text TEXT NOT NULL,
        permalink TEXT,
        has_files INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        snoozed_until INTEGER,
        reply_ts TEXT,
        reply_text TEXT,
        note TEXT,
        message_created_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO todos (dedup_key, source, channel_id, channel_name, channel_type, message_ts, sender_id, sender_name, text, display_text, message_created_at, received_at, updated_at)
      VALUES
        ('C1:1.1', 'mention', 'C1', '#eng', 'channel', '1.1', 'U1', 'Alice', '<@U0> done', '<@U0|Me> done', 1000, 1000, 1000),
        ('C1:2.1', 'mention', 'C1', '#eng', 'channel', '2.1', 'U1', 'Alice', '<@U0> <@U2>', '<@U0|Me> <@U2>', 2000, 2000, 2000),
        ('C1:3.1', 'mention', 'C1', '#eng', 'channel', '3.1', 'U12345678', 'U12345678', 'hi', 'hi', 3000, 3000, 3000);
    `);
    legacyDb.close();

    const store = new SlackInboxStore(dbPath);
    openStores.push(store);

    // Row 1 is already enriched -> excluded; Row 2 (mixed bare <@U2>) and Row 3 (raw sender ID) -> included!
    const rows = store.listTodosForDisplayBackfill(50);
    expect(rows.map((r) => r.id)).toEqual([3, 2]);

    store.updateTodoDisplay(2, { displayText: '<@U0|Me> <@U2|Bob>' });
    store.updateTodoDisplay(3, { senderName: 'Charlie' });
    expect(store.listTodosForDisplayBackfill(50)).toEqual([]);

    // Verify additive columns were migrated cleanly on legacy DB
    const migratedTodo = store.getTodoById(1);
    expect(migratedTodo?.botId).toBeNull();
    expect(migratedTodo?.isDeleted).toBe(false);
    expect(migratedTodo?.editedAt).toBeNull();
  });

  it('redacts private file URLs in public SlackTodoItem while preserving server-only lookup via getStoredFileAttachment', () => {
    const store = createTempStore();
    const inserted = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C100',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700001000.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      botId: 'B_DEPLOY',
      text: '<@U0> screenshot attached',
      displayText: '<@U0|Me> screenshot attached',
      permalink: null,
      hasFiles: true,
      files: [
        {
          id: 'F_IMG1',
          name: 'err.png',
          mimetype: 'image/png',
          size: 4096,
          isImage: true,
          urlPrivate: 'https://files.slack.com/files-pri/T1-F_IMG1/err.png',
          thumbUrl: 'https://files.slack.com/files-tmb/T1-F_IMG1/err_720.png',
        },
      ],
      reactions: [{ emoji: 'eyes', count: 2, reactedByMe: true }],
      messageCreatedAt: 1700001000000,
    });
    expect(inserted.inserted).toBe(true);
    if (!inserted.inserted) return;

    // Public SlackTodoItem MUST NOT leak urlPrivate or thumbUrl
    expect(inserted.todo.botId).toBe('B_DEPLOY');
    expect(inserted.todo.files).toEqual([
      {
        id: 'F_IMG1',
        name: 'err.png',
        mimetype: 'image/png',
        size: 4096,
        isImage: true,
      },
    ]);
    expect(JSON.stringify(inserted.todo)).not.toContain('files-pri');
    expect(JSON.stringify(inserted.todo)).not.toContain('files-tmb');
    expect(inserted.todo.reactions).toEqual([{ emoji: 'eyes', count: 2, reactedByMe: true }]);

    // Server-only lookup returns full stored URLs
    const stored = store.getStoredFileAttachment(inserted.id, 'F_IMG1');
    expect(stored).toMatchObject({
      id: 'F_IMG1',
      urlPrivate: 'https://files.slack.com/files-pri/T1-F_IMG1/err.png',
      thumbUrl: 'https://files.slack.com/files-tmb/T1-F_IMG1/err_720.png',
    });
    expect(store.getStoredFileAttachment(inserted.id, 'F_MISSING')).toBeNull();
  });

  it('supports batchUpdateStatus with snooze watermark, message_changed, message_deleted, reactions, drafts CRUD, and today_18/tomorrow_0930 presets', () => {
    const store = createTempStore();
    const baseNow = new Date('2026-12-05T10:00:00').getTime();

    // New snooze presets
    const today18 = parseSnoozeUntil('today_18', baseNow);
    expect(today18).not.toBeNull();
    if (today18 !== null) {
      const d = new Date(today18);
      expect(d.getDate()).toBe(5);
      expect(d.getHours()).toBe(18);
      expect(d.getMinutes()).toBe(0);
    }

    // < 5 min before 18:00 pushes to tomorrow 18:00
    const near18 = new Date('2026-12-05T17:56:00').getTime();
    const rolled18 = parseSnoozeUntil('today_18', near18);
    expect(rolled18).not.toBeNull();
    if (rolled18 !== null) {
      const d = new Date(rolled18);
      expect(d.getDate()).toBe(6);
      expect(d.getHours()).toBe(18);
      expect(d.getMinutes()).toBe(0);
    }

    const tomorrow0930 = parseSnoozeUntil('tomorrow_0930', baseNow);
    expect(tomorrow0930).not.toBeNull();
    if (tomorrow0930 !== null) {
      const d = new Date(tomorrow0930);
      expect(d.getDate()).toBe(6);
      expect(d.getHours()).toBe(9);
      expect(d.getMinutes()).toBe(30);
    }

    const t1 = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C1',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700002001.000100',
      threadTs: null,
      senderId: 'U1',
      senderName: 'Alice',
      text: 'msg 1',
      displayText: 'msg 1',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: baseNow,
      nowMs: baseNow,
    });
    const t2 = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C1',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700002002.000100',
      threadTs: null,
      senderId: 'U2',
      senderName: 'Bob',
      text: 'msg 2',
      displayText: 'msg 2',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: baseNow + 1000,
      nowMs: baseNow,
    });
    expect(t1.inserted && t2.inserted).toBe(true);

    // Batch snooze updates watermark and wakes automatically at expiry
    const batchSnooze = store.batchUpdateStatus([t1.id, t2.id], 'snoozed', {
      until: '30m',
      nowMs: baseNow,
    });
    expect(batchSnooze.ok).toBe(true);
    if (batchSnooze.ok) {
      expect(batchSnooze.updatedCount).toBe(2);
      expect(batchSnooze.counts.snoozed).toBe(2);
    }
    const afterWake = store.listTodos('pending', 20, baseNow + 31 * 60 * 1000);
    expect(afterWake.counts.pending).toBe(2);

    // message_changed updates text, displayText, files, editedAt
    const editRes = store.updateTodoFromMessageChanged('C1', '1700002001.000100', {
      text: 'updated msg 1',
      displayText: 'updated msg 1',
      files: [
        {
          id: 'F2',
          name: 'chart.webp',
          mimetype: 'image/webp',
          size: 1024,
          isImage: true,
          urlPrivate: 'https://files.slack.com/files-pri/T1-F2/chart.webp',
        },
      ],
      editedAt: baseNow + 5000,
      nowMs: baseNow + 5000,
    });
    expect(editRes).toEqual({ updated: true, todoId: t1.id });
    const edited = store.getTodoById(t1.id);
    expect(edited?.displayText).toBe('updated msg 1');
    expect(edited?.editedAt).toBe(baseNow + 5000);
    expect(edited?.hasFiles).toBe(true);
    expect(edited?.files?.[0]?.id).toBe('F2');

    // message_deleted sets isDeleted = true
    const delRes = store.markTodoDeletedByTs('C1', '1700002002.000100', baseNow + 6000);
    expect(delRes).toEqual({ updated: true, todoId: t2.id });
    expect(store.getTodoById(t2.id)?.isDeleted).toBe(true);

    // updateTodoReactions
    expect(
      store.updateTodoReactions(t1.id, [{ emoji: '+1', count: 1, reactedByMe: true }], baseNow + 7000),
    ).toBe(true);
    expect(store.getTodoById(t1.id)?.reactions).toEqual([
      { emoji: '+1', count: 1, reactedByMe: true },
    ]);

    // Drafts CRUD + empty auto-delete + markReplied cleanup
    const savedDraft = store.saveDraft(
      {
        todoId: t1.id,
        draftText: 'working on it',
        pickedMentions: [{ displayName: 'Alice', token: '<@U1>' }],
      },
      baseNow + 8000,
    );
    expect(savedDraft).toEqual({
      todoId: t1.id,
      draftText: 'working on it',
      pickedMentions: [{ displayName: 'Alice', token: '<@U1>' }],
      updatedAt: baseNow + 8000,
    });
    expect(store.listDrafts()).toHaveLength(1);

    // Empty draft auto-deletes and returns null
    const clearedDraft = store.saveDraft(
      { todoId: t1.id, draftText: '   ', pickedMentions: [] },
      baseNow + 9000,
    );
    expect(clearedDraft).toBeNull();
    expect(store.listDrafts()).toEqual([]);

    // Re-save draft then markReplied -> atomically clears todo_drafts!
    store.saveDraft({ todoId: t1.id, draftText: 'final reply', pickedMentions: [] }, baseNow + 9500);
    expect(store.listDrafts()).toHaveLength(1);
    const replied = store.markReplied(t1.id, '1700002999.000100', 'final reply', baseNow + 10000);
    expect(replied.ok).toBe(true);
    expect(store.listDrafts()).toEqual([]);

    // hasTodoByDedupKey fast read-only check & wakeDueSnoozed & updateTodoReactionsWith
    expect(store.hasTodoByDedupKey('C1', '1700002001.000100')).toBe(true);
    expect(store.hasTodoByDedupKey('C1', '1700009999.000100')).toBe(false);

    const updatedA = store.updateTodoReactionsWith(
      t1.id,
      (cur) => [...(cur ?? []), { emoji: 'rocket', count: 1, reactedByMe: true }],
      baseNow + 11000,
    );
    expect(updatedA?.reactions?.map((r) => r.emoji)).toEqual(['+1', 'rocket']);

    // Snooze + explicit wakeDueSnoozed
    const snoozedRes = store.updateStatus(t2.id, 'snoozed', {
      until: String(baseNow + 20_000),
      nowMs: baseNow + 12_000,
    });
    expect(snoozedRes.ok).toBe(true);
    expect(store.getNextSnoozeDueAtMs()).toBe(baseNow + 20_000);
    expect(store.wakeDueSnoozed(baseNow + 15_000).wokeCount).toBe(0);
    const woke = store.wakeDueSnoozed(baseNow + 21_000);
    expect(woke.wokeCount).toBe(1);
    expect(store.getNextSnoozeDueAtMs()).toBeNull();
  });

  it('lists empty-text todos and heals them via backfillEmptyTodoText without mutating status or overwriting non-empty text', () => {
    const store = createTempStore();
    const baseNow = 1_700_050_000_000;

    const emptyPending = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D0000TEST01',
      channelName: 'DM · BriefBot',
      channelType: 'im',
      messageTs: '1700050001.000100',
      threadTs: null,
      senderId: 'U0000BOT01',
      senderName: 'BriefBot',
      botId: 'B0000BRIEF1',
      text: '',
      displayText: '',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: baseNow + 1000,
      nowMs: baseNow,
    });
    const emptyDone = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D0000TEST01',
      channelName: 'DM · BriefBot',
      channelType: 'im',
      messageTs: '1700050002.000100',
      threadTs: null,
      senderId: 'U0000BOT01',
      senderName: 'BriefBot',
      botId: 'B0000BRIEF1',
      text: '   ',
      displayText: '   ',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: baseNow + 2000,
      nowMs: baseNow,
    });
    const emptyWithFile = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D0000TEST01',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700050003.000100',
      threadTs: null,
      senderId: 'U0000TEST01',
      senderName: 'Alice',
      text: '',
      displayText: '',
      permalink: null,
      hasFiles: true,
      messageCreatedAt: baseNow + 3000,
      nowMs: baseNow,
    });
    const emptyDeleted = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D0000TEST01',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700050004.000100',
      threadTs: null,
      senderId: 'U0000TEST01',
      senderName: 'Alice',
      text: '',
      displayText: '',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: baseNow + 4000,
      nowMs: baseNow,
    });
    const nonEmpty = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D0000TEST01',
      channelName: 'DM · Alice',
      channelType: 'im',
      messageTs: '1700050005.000100',
      threadTs: null,
      senderId: 'U0000TEST01',
      senderName: 'Alice',
      text: 'Existing text',
      displayText: 'Existing text',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: baseNow + 5000,
      nowMs: baseNow,
    });
    expect(
      emptyPending.inserted &&
        emptyDone.inserted &&
        emptyWithFile.inserted &&
        emptyDeleted.inserted &&
        nonEmpty.inserted,
    ).toBe(true);

    // Mark second empty item as `done` and fourth as deleted
    store.markDone(emptyDone.id, 'already handled', baseNow + 10);
    store.markTodoDeletedByTs('D0000TEST01', '1700050004.000100', baseNow + 20);

    // listEmptyTextTodos returns only non-deleted, has_files=0, empty-text rows in DESC order
    const emptyList = store.listEmptyTextTodos(20);
    expect(emptyList.map((t) => t.id)).toEqual([emptyDone.id, emptyPending.id]);

    // getEmptyTextDedupKeys returns only stored non-deleted empty-text keys
    const emptyKeys = store.getEmptyTextDedupKeys([
      'D0000TEST01:1700050001.000100',
      'D0000TEST01:1700050002.000100',
      'D0000TEST01:1700050004.000100',
      'D0000TEST01:1700050005.000100',
    ]);
    expect(Array.from(emptyKeys).sort()).toEqual([
      'D0000TEST01:1700050001.000100',
      'D0000TEST01:1700050002.000100',
    ]);

    // Backfill the `done` row -> updates text & displayText while NEVER mutating `status` or `note`
    const healedDone = store.backfillEmptyTodoText('D0000TEST01', '1700050002.000100', {
      text: '*Morning Brief*\n\nAll tasks ready',
      displayText: '*Morning Brief*\n\nAll tasks ready',
      nowMs: baseNow + 5000,
    });
    expect(healedDone).toBe(true);
    const afterDone = store.getTodoById(emptyDone.id);
    expect(afterDone?.displayText).toBe('*Morning Brief*\n\nAll tasks ready');
    expect(afterDone?.status).toBe('done');
    expect(afterDone?.note).toBe('already handled');
    expect(afterDone?.updatedAt).toBe(baseNow + 5000);

    // Second backfill on the now-populated row MUST be a no-op (returns false)
    const repeatHeal = store.backfillEmptyTodoText('D0000TEST01', '1700050002.000100', {
      text: 'Should not overwrite',
      displayText: 'Should not overwrite',
      nowMs: baseNow + 6000,
    });
    expect(repeatHeal).toBe(false);
    expect(store.getTodoById(emptyDone.id)?.displayText).toBe('*Morning Brief*\n\nAll tasks ready');

    // Backfill on an already non-empty row or deleted row MUST return false
    expect(
      store.backfillEmptyTodoText('D0000TEST01', '1700050005.000100', {
        text: 'Overwrite attempt',
        displayText: 'Overwrite attempt',
      }),
    ).toBe(false);
    expect(
      store.backfillEmptyTodoText('D0000TEST01', '1700050004.000100', {
        text: 'Deleted overwrite attempt',
        displayText: 'Deleted overwrite attempt',
      }),
    ).toBe(false);

    // Backfilling the remaining pending empty row clears listEmptyTextTodos completely
    expect(
      store.backfillEmptyTodoText('D0000TEST01', '1700050001.000100', {
        text: 'Ping <@U0000TEST99>',
        displayText: 'Ping <@U0000TEST99>',
        files: [
          {
            id: 'F0000IMG1',
            name: 'brief.png',
            mimetype: 'image/png',
            size: 1024,
            isImage: true,
            urlPrivate: 'https://files.slack.com/files-pri/T1-F0000IMG1/brief.png',
          },
        ],
        hasFiles: true,
        nowMs: baseNow + 7000,
      }),
    ).toBe(true);
    const afterPending = store.getTodoById(emptyPending.id);
    expect(afterPending?.status).toBe('pending');
    expect(afterPending?.displayText).toBe('Ping <@U0000TEST99>');
    expect(afterPending?.hasFiles).toBe(true);
    expect(afterPending?.files).toEqual([
      { id: 'F0000IMG1', name: 'brief.png', mimetype: 'image/png', size: 1024, isImage: true },
    ]);
    // Unresolved bare mention tag inside healed text sets needs_display_backfill = 1
    expect(store.listTodosForDisplayBackfill(10).map((r) => r.id)).toContain(emptyPending.id);
    expect(store.listEmptyTextTodos(20)).toEqual([]);
  });

  it('enriches bot/user mentions in reply_text & reply_watermarks on ingest, tracks unresolved reply_text for backfill, and heals legacy rows on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spacefold-slack-reply-backfill-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'inbox.sqlite');

    const store = new SlackInboxStore(dbPath);
    store.upsertUser({
      userId: 'U0CEV58BZL3',
      displayName: 'troy-agent',
      realName: 'troy-agent',
      username: 'troyagent',
      isBot: true,
      updatedAt: 1_700_000_000_000,
    });

    const first = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_REVIEW',
      channelName: '#review',
      channelType: 'channel',
      messageTs: '1700060000.000100',
      threadTs: null,
      senderId: 'U0CEV58BZL3',
      senderName: 'troy-agent',
      botId: 'B_TROY',
      text: '<@U0> please check PR',
      displayText: '<@U0|Me> please check PR',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1_700_060_000_000,
      nowMs: 1_700_060_000_000,
    });
    expect(first.inserted).toBe(true);

    // Watermark reconciliation MUST enrich known bot mention `<@U0CEV58BZL3>` immediately
    const wmKnown = store.recordMyReplyWatermark(
      {
        scopeKey: 'thread:C_REVIEW:1700060000.000100',
        scopeKind: 'thread',
        channelId: 'C_REVIEW',
        channelType: 'channel',
        threadTs: '1700060000.000100',
        replyTs: '1700060010.000100',
        replyMicros: 1_700_060_010_000_100,
        replyText: '<@U0CEV58BZL3> A — split out and merge',
      },
      1_700_060_010_000,
    );
    expect(wmKnown.resolvedIds).toEqual([first.id]);
    expect(store.getTodoById(first.id)?.replyText).toBe(
      '<@U0CEV58BZL3|troy-agent> A — split out and merge',
    );
    expect(store.listTodosForDisplayBackfill(20)).toEqual([]);

    // Unknown user mention in reply_text stays flagged for API backfill until updated
    const second = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_REVIEW',
      channelName: '#review',
      channelType: 'channel',
      messageTs: '1700060100.000100',
      threadTs: null,
      senderId: 'U0CEV58BZL3',
      senderName: 'troy-agent',
      text: '<@U0> second item',
      displayText: '<@U0|Me> second item',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1_700_060_100_000,
      nowMs: 1_700_060_100_000,
    });
    store.recordMyReplyWatermark(
      {
        scopeKey: 'thread:C_REVIEW:1700060100.000100',
        scopeKind: 'thread',
        channelId: 'C_REVIEW',
        channelType: 'channel',
        threadTs: '1700060100.000100',
        replyTs: '1700060110.000100',
        replyMicros: 1_700_060_110_000_100,
        replyText: '<@U0UNKNOWN99> please take a look',
      },
      1_700_060_110_000,
    );
    const pendingBackfill = store.listTodosForDisplayBackfill(20);
    expect(pendingBackfill.map((r) => r.id)).toEqual([second.id]);
    expect(pendingBackfill[0]?.replyText).toBe('<@U0UNKNOWN99> please take a look');

    store.updateTodoDisplay(second.id, {
      replyText: '<@U0UNKNOWN99|New Bot> please take a look',
    });
    expect(store.getTodoById(second.id)?.replyText).toBe(
      '<@U0UNKNOWN99|New Bot> please take a look',
    );
    expect(store.listTodosForDisplayBackfill(20)).toEqual([]);
    store.close();

    // Simulate legacy pre-upgrade DB rows with raw `<@U0CEV58BZL3>` in reply_text,
    // self-ID `<@U0CEV58BZL3|U0CEV58BZL3>` in display_text, and raw watermark text
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`DELETE FROM meta WHERE key = 'reply_text_mention_backfill_v1'`);
    rawDb.exec(`
      UPDATE todos
      SET display_text = 'cc <@U0CEV58BZL3|U0CEV58BZL3>',
          reply_text = '<@U0CEV58BZL3> legacy raw reply',
          needs_display_backfill = 0
      WHERE id = ${first.id};
      UPDATE reply_watermarks
      SET last_reply_text = '<@U0CEV58BZL3> legacy watermark'
      WHERE scope_key = 'thread:C_REVIEW:1700060000.000100';
    `);
    rawDb.close();

    // Reopening runs one-time migration and heals both todos and reply_watermarks from slack_users
    const migrated = new SlackInboxStore(dbPath);
    const healed = migrated.getTodoById(first.id);
    expect(healed?.displayText).toBe('cc <@U0CEV58BZL3|troy-agent>');
    expect(healed?.replyText).toBe('<@U0CEV58BZL3|troy-agent> legacy raw reply');
    migrated.close();

    const checkDb = new DatabaseSync(dbPath);
    const wmRow = checkDb
      .prepare(
        `SELECT last_reply_text FROM reply_watermarks WHERE scope_key = 'thread:C_REVIEW:1700060000.000100'`,
      )
      .get() as { last_reply_text: string };
    expect(wmRow.last_reply_text).toBe('<@U0CEV58BZL3|troy-agent> legacy watermark');
    checkDb.close();
  });
});
