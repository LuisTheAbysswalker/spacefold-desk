import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { z } from 'zod';
import {
  createEmptySlackCounts,
  SlackPickedMentionSchema,
  SlackTodoStatusSchema,
  type SlackMessageReaction,
  type SlackSaveDraftInput,
  type SlackTodoCounts,
  type SlackTodoDraft,
  type SlackTodoFilter,
  type SlackTodoItem,
  type SlackTodoStatus,
} from '../../shared/types';
import {
  toPublicSlackFileAttachment,
  type StoredSlackFileAttachment,
} from './files';
import {
  buildSlackConversationKey,
  parseSlackTsToMicros,
  resolveCandidateReplyScopeKeys,
  type MyReplyWatermarkInput,
} from './filter';

const SLACK_TODO_STATUS_SET: ReadonlySet<string> = new Set(SlackTodoStatusSchema.options);

const FilesJsonRowSchema = z.object({
  files_json: z.string().nullable(),
});

const MessageChangedLookupRowSchema = z.object({
  id: z.number(),
  sender_name: z.string(),
  reply_text: z.string().nullable(),
  has_files: z.number(),
  files_json: z.string().nullable(),
});

const EmptyTodoBackfillLookupRowSchema = z.object({
  id: z.number(),
  sender_name: z.string(),
  text: z.string(),
  display_text: z.string(),
  reply_text: z.string().nullable(),
  has_files: z.number(),
  files_json: z.string().nullable(),
  is_deleted: z.number(),
});

const TodoDraftRowSchema = z.object({
  todo_id: z.number(),
  draft_text: z.string(),
  picked_mentions_json: z.string(),
  updated_at: z.number(),
});

const IdRowSchema = z.object({
  id: z.number(),
});

const TodoRefMatchRowSchema = z.object({
  id: z.number(),
  status: SlackTodoStatusSchema,
});

const MetaRowSchema = z.object({
  value: z.string(),
});

const DedupKeyRowSchema = z.object({
  dedup_key: z.string(),
});

const WatermarkRowSchema = z.object({
  scope_key: z.string(),
  last_reply_micros: z.number(),
});

const WatermarkMicrosOnlyRowSchema = z.object({
  last_reply_micros: z.number(),
});

const NextSnoozeRowSchema = z.object({
  next_due: z.number().nullable(),
});

const TodoDisplayStateRowSchema = z.object({
  sender_name: z.string(),
  display_text: z.string(),
  reply_text: z.string().nullable(),
});

const ExistingWatermarkRowSchema = z.object({
  last_reply_micros: z.number(),
  last_reply_text: z.string().nullable(),
});

const PendingReconcileRowSchema = z.object({
  id: z.number(),
  message_ts: z.string(),
});

const EntityCacheRowSchema = z.object({
  value_json: z.string(),
  expires_at: z.number(),
});

const CountOnlyRowSchema = z.object({
  cnt: z.number(),
});

const BackfillTodoRowSchema = z.object({
  id: z.number(),
  sender_id: z.string(),
  sender_name: z.string(),
  text: z.string(),
  display_text: z.string(),
  reply_text: z.string().nullable().optional(),
});

const TableInfoColumnSchema = z.object({
  name: z.string(),
});

const TODO_SELECT_SQL = `SELECT t.id, t.source, t.channel_id, t.channel_name, t.channel_type, t.message_ts, t.thread_ts,
       t.conversation_key,
       t.sender_id, t.sender_name, u.avatar_url AS sender_avatar_url, t.bot_id,
       t.display_text, t.permalink, t.has_files, t.files_json, t.reactions_json,
       t.is_deleted, t.edited_at, t.status,
       t.snoozed_until, t.reply_ts, t.reply_text, t.note, t.message_created_at, t.updated_at
FROM todos t
LEFT JOIN slack_users u ON u.user_id = t.sender_id`;

const UPSERT_USER_SQL = `INSERT INTO slack_users (user_id, display_name, real_name, username, avatar_url, is_bot, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(user_id) DO UPDATE SET
  display_name = excluded.display_name,
  real_name = COALESCE(excluded.real_name, slack_users.real_name),
  username = COALESCE(excluded.username, slack_users.username),
  avatar_url = COALESCE(excluded.avatar_url, slack_users.avatar_url),
  is_bot = excluded.is_bot,
  updated_at = excluded.updated_at`;

const UPSERT_USERGROUP_SQL = `INSERT INTO slack_usergroups (group_id, handle, name, updated_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(group_id) DO UPDATE SET
  handle = excluded.handle,
  name = excluded.name,
  updated_at = excluded.updated_at`;

export interface SlackDirectoryUser {
  userId: string;
  displayName: string;
  realName: string | null;
  username: string | null;
  avatarUrl?: string | null;
  isBot: boolean;
  updatedAt: number;
}

export interface SlackDirectoryUserGroup {
  groupId: string;
  handle: string;
  name: string;
  updatedAt: number;
}

export interface TodoDisplayBackfillRow {
  id: number;
  senderId: string;
  senderName: string;
  text: string;
  displayText: string;
  replyText: string | null;
}

const ENTITY_CACHE_MAX_ENTRIES = 2000;
const ENTITY_CACHE_PRUNE_EVERY_WRITES = 25;
const SQL_IN_CHUNK_SIZE = 200;

export interface InsertTodoInput {
  eventId?: string | null;
  source: 'dm' | 'mention';
  channelId: string;
  channelName: string;
  channelType: string;
  messageTs: string;
  threadTs: string | null;
  senderId: string;
  senderName: string;
  botId?: string | null;
  text: string;
  displayText: string;
  permalink: string | null;
  hasFiles: boolean;
  files?: StoredSlackFileAttachment[];
  reactions?: SlackMessageReaction[];
  messageCreatedAt: number;
  nowMs?: number;
}

const RAW_SENDER_ID_RE = /^[UW][A-Z0-9]{7,}$/;
const UNRESOLVED_SLACK_TAG_RE =
  /<@([A-Z0-9_]+)(?:\|(?:\1|@?\1)?)?>|<!subteam\^([A-Z0-9_]+)(?:\|(?:\2|@?\2)?)?>|<#([CG][A-Z0-9_]+)(?:\|(?:\3|#?\3)?)?>/;

/**
 * Returns true when `text` contains any bare, empty-labeled, or self-ID-labeled Slack mention/group/channel tag
 * (e.g. `<@U123>`, `<@U123|>`, `<@U123|U123>`, `<!subteam^S123>`, `<#C123>`).
 */
export function hasUnresolvedSlackMentionTag(text: string | null | undefined): boolean {
  if (!text) {
    return false;
  }
  return UNRESOLVED_SLACK_TAG_RE.test(text);
}

/**
 * Returns true when a todo still has an unresolved raw sender ID or unresolved Slack mention/channel tag
 * in `display_text` or `reply_text` (e.g. `<@U123>`, `<@U123|U123>`, `<!subteam^S123>`, `<#C123>`).
 */
export function needsTodoDisplayBackfill(
  senderName: string,
  displayText: string,
  replyText?: string | null,
): boolean {
  return (
    RAW_SENDER_ID_RE.test(senderName) ||
    hasUnresolvedSlackMentionTag(displayText) ||
    hasUnresolvedSlackMentionTag(replyText)
  );
}

export type InsertTodoResult =
  | { inserted: true; id: number; todo: SlackTodoItem }
  | { inserted: false; id: number; skippedByWatermark?: true };

const RELATIVE_SNOOZE_RE = /^(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days)$/i;

/**
 * Parses snooze specification ('30m', '1h', '2h', 'today_18', 'tomorrow_0930', 'tomorrow', ISO date, or epoch ms) into epoch ms.
 */
export function parseSnoozeUntil(
  spec: string | undefined,
  nowMs: number = Date.now(),
): number | null {
  const raw = (spec ?? '1h').trim().toLowerCase();
  if (raw.length === 0) {
    return nowMs + 60 * 60 * 1000;
  }

  if (raw === 'today_18') {
    const target = new Date(nowMs);
    target.setHours(18, 0, 0, 0);
    if (target.getTime() - nowMs < 5 * 60 * 1000) {
      target.setDate(target.getDate() + 1);
      target.setHours(18, 0, 0, 0);
    }
    return target.getTime();
  }

  if (raw === 'tomorrow_0930') {
    const next = new Date(nowMs);
    next.setDate(next.getDate() + 1);
    next.setHours(9, 30, 0, 0);
    return next.getTime();
  }

  if (raw === 'tomorrow') {
    const next = new Date(nowMs);
    next.setDate(next.getDate() + 1);
    next.setHours(9, 0, 0, 0);
    return next.getTime();
  }

  const relMatch = RELATIVE_SNOOZE_RE.exec(raw);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = (relMatch[2] ?? '').toLowerCase();
    if (!Number.isFinite(amount) || amount <= 0 || amount > 365 * 24) {
      return null;
    }
    if (unit.startsWith('m')) {
      return nowMs + amount * 60 * 1000;
    }
    if (unit.startsWith('h')) {
      return nowMs + amount * 60 * 60 * 1000;
    }
    if (unit.startsWith('d')) {
      return nowMs + amount * 24 * 60 * 60 * 1000;
    }
  }

  if (/^\d{10,15}$/.test(raw)) {
    const num = Number(raw);
    const ms = raw.length === 10 ? num * 1000 : num;
    return ms > nowMs ? ms : null;
  }

  const parsedDate = Date.parse(spec ?? '');
  if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
    return parsedDate;
  }

  return null;
}

type RawSqlRow = Record<string, unknown>;

function asSqlRow(raw: unknown): RawSqlRow | null {
  return raw !== null && typeof raw === 'object' ? (raw as RawSqlRow) : null;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseStoredFilesJson(raw: unknown): StoredSlackFileAttachment[] {
  if (typeof raw !== 'string' || raw.length === 0 || raw === '[]') {
    return [];
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === '[]') {
    return [];
  }
  try {
    const parsedJson: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsedJson)) {
      return [];
    }
    const out: StoredSlackFileAttachment[] = [];
    for (const item of parsedJson) {
      const rec = asSqlRow(item);
      if (!rec || typeof rec.id !== 'string' || rec.id.length === 0) {
        continue;
      }
      const entry: StoredSlackFileAttachment = {
        id: rec.id,
        name: typeof rec.name === 'string' ? rec.name : 'attachment',
        mimetype: typeof rec.mimetype === 'string' ? rec.mimetype : 'application/octet-stream',
        size:
          typeof rec.size === 'number' && Number.isInteger(rec.size) && rec.size >= 0
            ? rec.size
            : 0,
        isImage: typeof rec.isImage === 'boolean' ? rec.isImage : false,
        ...(typeof rec.urlPrivate === 'string' || rec.urlPrivate === null
          ? { urlPrivate: rec.urlPrivate }
          : {}),
        ...(typeof rec.thumbUrl === 'string' || rec.thumbUrl === null
          ? { thumbUrl: rec.thumbUrl }
          : {}),
      };
      out.push(entry);
    }
    return out;
  } catch {
    return [];
  }
}

function parseReactionsJson(raw: unknown): SlackMessageReaction[] {
  if (typeof raw !== 'string' || raw.length === 0 || raw === '[]') {
    return [];
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === '[]') {
    return [];
  }
  try {
    const parsedJson: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsedJson)) {
      return [];
    }
    const out: SlackMessageReaction[] = [];
    for (const item of parsedJson) {
      const rec = asSqlRow(item);
      if (
        !rec ||
        typeof rec.emoji !== 'string' ||
        rec.emoji.length === 0 ||
        rec.emoji.length > 64 ||
        typeof rec.count !== 'number' ||
        !Number.isInteger(rec.count) ||
        rec.count <= 0
      ) {
        continue;
      }
      if (rec.imageUrl !== undefined) {
        if (typeof rec.imageUrl !== 'string' || !URL.canParse(rec.imageUrl)) {
          continue;
        }
      }
      out.push({
        emoji: rec.emoji,
        count: rec.count,
        reactedByMe: typeof rec.reactedByMe === 'boolean' ? rec.reactedByMe : false,
        ...(typeof rec.imageUrl === 'string' ? { imageUrl: rec.imageUrl } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function mapRawTodoRow(raw: unknown): SlackTodoItem | null {
  const row = asSqlRow(raw);
  if (
    !row ||
    typeof row.id !== 'number' ||
    !Number.isFinite(row.id) ||
    typeof row.channel_id !== 'string' ||
    typeof row.message_ts !== 'string'
  ) {
    return null;
  }
  const storedFiles = parseStoredFilesJson(row.files_json);
  // SECURITY: Strip private Slack URLs (urlPrivate, thumbUrl) from all public SlackTodoItem payloads.
  const publicFiles = storedFiles.map(toPublicSlackFileAttachment);
  const reactions = parseReactionsJson(row.reactions_json);
  const status: SlackTodoStatus =
    typeof row.status === 'string' && SLACK_TODO_STATUS_SET.has(row.status)
      ? (row.status as SlackTodoStatus)
      : 'pending';

  const threadTs = asNullableString(row.thread_ts);
  const source = typeof row.source === 'string' ? row.source : 'mention';
  const channelType = typeof row.channel_type === 'string' ? row.channel_type : '';
  const storedConversationKey = asNullableString(row.conversation_key)?.trim();
  const conversationKey =
    storedConversationKey && storedConversationKey.length > 0
      ? storedConversationKey
      : buildSlackConversationKey({
          channelId: row.channel_id,
          channelType,
          source,
          messageTs: row.message_ts,
          threadTs,
        });

  return {
    id: row.id,
    source,
    channelId: row.channel_id,
    channelName: typeof row.channel_name === 'string' ? row.channel_name : '',
    channelType,
    messageTs: row.message_ts,
    threadTs,
    conversationKey,
    senderId: typeof row.sender_id === 'string' ? row.sender_id : '',
    senderName: typeof row.sender_name === 'string' ? row.sender_name : '',
    senderAvatarUrl: asNullableString(row.sender_avatar_url),
    botId: asNullableString(row.bot_id),
    displayText: typeof row.display_text === 'string' ? row.display_text : '',
    permalink: asNullableString(row.permalink),
    hasFiles: typeof row.has_files === 'number' ? row.has_files !== 0 : false,
    ...(publicFiles.length > 0 ? { files: publicFiles } : {}),
    ...(reactions.length > 0 ? { reactions } : {}),
    isDeleted: typeof row.is_deleted === 'number' ? row.is_deleted !== 0 : false,
    editedAt: asNullableNumber(row.edited_at),
    status,
    snoozedUntil: asNullableNumber(row.snoozed_until),
    replyTs: asNullableString(row.reply_ts),
    replyText: asNullableString(row.reply_text),
    note: asNullableString(row.note),
    messageCreatedAt:
      typeof row.message_created_at === 'number' && Number.isFinite(row.message_created_at)
        ? row.message_created_at
        : 0,
    updatedAt:
      typeof row.updated_at === 'number' && Number.isFinite(row.updated_at) ? row.updated_at : 0,
  };
}

function mapRawUserRow(raw: unknown): SlackDirectoryUser | null {
  const row = asSqlRow(raw);
  if (
    !row ||
    typeof row.user_id !== 'string' ||
    typeof row.display_name !== 'string' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    userId: row.user_id,
    displayName: row.display_name,
    realName: asNullableString(row.real_name),
    username: asNullableString(row.username),
    avatarUrl: asNullableString(row.avatar_url),
    isBot: typeof row.is_bot === 'number' ? row.is_bot !== 0 : false,
    updatedAt: row.updated_at,
  };
}

function mapRawUserGroupRow(raw: unknown): SlackDirectoryUserGroup | null {
  const row = asSqlRow(raw);
  if (
    !row ||
    typeof row.group_id !== 'string' ||
    typeof row.handle !== 'string' ||
    typeof row.name !== 'string' ||
    typeof row.updated_at !== 'number'
  ) {
    return null;
  }
  return {
    groupId: row.group_id,
    handle: row.handle,
    name: row.name,
    updatedAt: row.updated_at,
  };
}

export class SlackInboxStore {
  private readonly db: DatabaseSync;
  private readonly stmtCache = new Map<string, StatementSync>();
  private closed = false;
  private entityCacheWritesSincePrune = 0;
  private nextSnoozeDueAtMs: number | null = null;

  constructor(readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private getStmt(key: string, sql: string): StatementSync {
    let stmt = this.stmtCache.get(key);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.stmtCache.set(key, stmt);
    }
    return stmt;
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS todos (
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
        bot_id TEXT,
        text TEXT NOT NULL,
        display_text TEXT NOT NULL,
        permalink TEXT,
        has_files INTEGER NOT NULL DEFAULT 0,
        files_json TEXT,
        reactions_json TEXT,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        edited_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        snoozed_until INTEGER,
        reply_ts TEXT,
        reply_text TEXT,
        note TEXT,
        message_created_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        needs_display_backfill INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_todos_status_created
        ON todos (status, message_created_at ASC);

      CREATE INDEX IF NOT EXISTS idx_todos_snoozed
        ON todos (status, snoozed_until ASC);

      CREATE INDEX IF NOT EXISTS idx_todos_channel_thread
        ON todos (channel_id, thread_ts);

      CREATE INDEX IF NOT EXISTS idx_todos_created_desc
        ON todos (message_created_at DESC);

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reply_watermarks (
        scope_key TEXT PRIMARY KEY,
        scope_kind TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        thread_ts TEXT,
        last_reply_ts TEXT NOT NULL,
        last_reply_micros INTEGER NOT NULL,
        last_reply_text TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_reply_watermarks_channel
        ON reply_watermarks (channel_id, last_reply_micros DESC);

      CREATE TABLE IF NOT EXISTS entity_cache (
        cache_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_entity_cache_expires
        ON entity_cache (expires_at ASC);

      CREATE TABLE IF NOT EXISTS slack_users (
        user_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        real_name TEXT,
        username TEXT,
        avatar_url TEXT,
        is_bot INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS slack_usergroups (
        group_id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        name TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS todo_drafts (
        todo_id INTEGER PRIMARY KEY,
        draft_text TEXT NOT NULL,
        picked_mentions_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    const rawUserCols = this.db.prepare(`PRAGMA table_info(slack_users)`).all();
    const hasAvatarUrlColumn = rawUserCols.some((raw) => {
      const parsed = TableInfoColumnSchema.safeParse(raw);
      return parsed.success && parsed.data.name === 'avatar_url';
    });
    if (!hasAvatarUrlColumn) {
      this.db.exec(`ALTER TABLE slack_users ADD COLUMN avatar_url TEXT`);
    }

    const rawTodoCols = this.db.prepare(`PRAGMA table_info(todos)`).all();
    const existingTodoColumns = new Set<string>();
    for (const raw of rawTodoCols) {
      const parsed = TableInfoColumnSchema.safeParse(raw);
      if (parsed.success) {
        existingTodoColumns.add(parsed.data.name);
      }
    }
    const additiveTodoColumns: ReadonlyArray<readonly [string, string]> = [
      ['bot_id', 'TEXT'],
      ['files_json', 'TEXT'],
      ['reactions_json', 'TEXT'],
      ['is_deleted', 'INTEGER NOT NULL DEFAULT 0'],
      ['edited_at', 'INTEGER'],
      ['conversation_key', 'TEXT'],
    ];
    for (const [colName, colDef] of additiveTodoColumns) {
      if (!existingTodoColumns.has(colName)) {
        this.db.exec(`ALTER TABLE todos ADD COLUMN ${colName} ${colDef}`);
      }
    }

    // Backfill canonical conversation_key (`dm:<channelId>` / `thread:<channelId>:<rootTs>`)
    // and ensure composite index for conversation-grouped queries.
    this.db.exec(`
      UPDATE todos
      SET conversation_key = CASE
        WHEN channel_type = 'im' OR lower(source) = 'dm' OR channel_id LIKE 'D%' THEN 'dm:' || channel_id
        ELSE 'thread:' || channel_id || ':' || COALESCE(NULLIF(trim(thread_ts), ''), message_ts)
      END
      WHERE conversation_key IS NULL OR trim(conversation_key) = '';

      CREATE INDEX IF NOT EXISTS idx_todos_status_conv
        ON todos (status, conversation_key, message_created_at DESC);
    `);

    const hasNeedsBackfillColumn = existingTodoColumns.has('needs_display_backfill');
    if (!hasNeedsBackfillColumn) {
      this.withImmediateTx(() => {
        this.db.exec(`ALTER TABLE todos ADD COLUMN needs_display_backfill INTEGER NOT NULL DEFAULT 1`);
        this.db.exec(`
          UPDATE todos
          SET needs_display_backfill = 0
          WHERE display_text NOT LIKE '%<@%'
            AND display_text NOT LIKE '%<!subteam^%'
            AND display_text NOT LIKE '%<#%'
            AND COALESCE(reply_text, '') NOT LIKE '%<@%'
            AND COALESCE(reply_text, '') NOT LIKE '%<!subteam^%'
            AND COALESCE(reply_text, '') NOT LIKE '%<#%'
            AND sender_name NOT GLOB '[UW][A-Z0-9]*'
        `);
        const remaining = this.db
          .prepare(
            `SELECT id, sender_id, sender_name, text, display_text, reply_text
             FROM todos
             WHERE needs_display_backfill = 1`,
          )
          .all();
        const clearStmt = this.db.prepare(
          `UPDATE todos SET needs_display_backfill = 0 WHERE id = ?`,
        );
        for (const raw of remaining) {
          const parsed = BackfillTodoRowSchema.safeParse(raw);
          if (
            parsed.success &&
            !needsTodoDisplayBackfill(
              parsed.data.sender_name,
              parsed.data.display_text,
              parsed.data.reply_text ?? null,
            )
          ) {
            clearStmt.run(parsed.data.id);
          }
        }
      });
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_todos_display_backfill
        ON todos (message_created_at DESC)
        WHERE needs_display_backfill = 1;
    `);

    // One-time upgrade backfill: heal any persisted bare/self-ID Slack mentions in `reply_text`,
    // `display_text`, and `reply_watermarks.last_reply_text` immediately using the local `slack_users`
    // / `slack_usergroups` directory, and mark any still-unresolved todos for API backfill.
    const replyBackfillMigrated = this.getStmt(
      'get_meta',
      `SELECT value FROM meta WHERE key = ?`,
    ).get('reply_text_mention_backfill_v1');
    if (replyBackfillMigrated === undefined) {
      this.withImmediateTx(() => {
        const candidateTodos = this.db
          .prepare(
            `SELECT id, sender_name, display_text, reply_text, needs_display_backfill
             FROM todos
             WHERE reply_text LIKE '%<@%'
                OR reply_text LIKE '%<!subteam^%'
                OR reply_text LIKE '%<#%'
                OR display_text LIKE '%<@%'
                OR display_text LIKE '%<!subteam^%'
                OR display_text LIKE '%<#%'`,
          )
          .all();
        const updateTodoStmt = this.db.prepare(
          `UPDATE todos
           SET display_text = ?, reply_text = ?, needs_display_backfill = ?
           WHERE id = ?`,
        );
        for (const raw of candidateTodos) {
          const row = asSqlRow(raw);
          if (
            !row ||
            typeof row.id !== 'number' ||
            typeof row.sender_name !== 'string' ||
            typeof row.display_text !== 'string'
          ) {
            continue;
          }
          const currentDisplay = row.display_text;
          const currentReply = asNullableString(row.reply_text);
          const nextDisplay = enrichSlackMentionLabelsLocally(currentDisplay, this);
          const nextReply =
            currentReply !== null ? enrichSlackMentionLabelsLocally(currentReply, this) : null;
          const nextNeedsBackfill = needsTodoDisplayBackfill(
            row.sender_name,
            nextDisplay,
            nextReply,
          )
            ? 1
            : 0;
          const currentNeedsBackfill =
            typeof row.needs_display_backfill === 'number' ? row.needs_display_backfill : 0;
          if (
            nextDisplay !== currentDisplay ||
            nextReply !== currentReply ||
            nextNeedsBackfill !== currentNeedsBackfill
          ) {
            updateTodoStmt.run(nextDisplay, nextReply, nextNeedsBackfill, row.id);
          }
        }

        const candidateWatermarks = this.db
          .prepare(
            `SELECT scope_key, last_reply_text
             FROM reply_watermarks
             WHERE last_reply_text LIKE '%<@%'
                OR last_reply_text LIKE '%<!subteam^%'`,
          )
          .all();
        const updateWmStmt = this.db.prepare(
          `UPDATE reply_watermarks SET last_reply_text = ? WHERE scope_key = ?`,
        );
        for (const raw of candidateWatermarks) {
          const row = asSqlRow(raw);
          if (
            !row ||
            typeof row.scope_key !== 'string' ||
            typeof row.last_reply_text !== 'string'
          ) {
            continue;
          }
          const nextText = enrichSlackMentionLabelsLocally(row.last_reply_text, this);
          if (nextText !== row.last_reply_text) {
            updateWmStmt.run(nextText, row.scope_key);
          }
        }

        this.setMeta('reply_text_mention_backfill_v1', '1');
      });
    }

    this.nextSnoozeDueAtMs = this.queryNextSnoozeDueAtMsRaw();
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (err: unknown) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if transaction already aborted
      }
      throw err;
    }
  }

  private queryNextSnoozeDueAtMsRaw(): number | null {
    const raw = this.getStmt(
      'next_snooze_due',
      `SELECT MIN(snoozed_until) AS next_due
       FROM todos
       WHERE status = 'snoozed' AND snoozed_until IS NOT NULL`,
    ).get();
    if (raw === undefined) {
      return null;
    }
    const parsed = NextSnoozeRowSchema.safeParse(raw);
    return parsed.success ? parsed.data.next_due : null;
  }

  private needsSnoozeWake(nowMs: number): boolean {
    return this.nextSnoozeDueAtMs !== null && nowMs >= this.nextSnoozeDueAtMs;
  }

  private wakeDueSnoozedRaw(nowMs: number): number {
    const info = this.getStmt(
      'wake_due_snoozed',
      `UPDATE todos
       SET status = 'pending', snoozed_until = NULL, updated_at = ?
       WHERE status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= ?`,
    ).run(nowMs, nowMs);
    return Number(info.changes);
  }

  /**
   * Returns the earliest upcoming `snoozed_until` epoch ms (cached in memory), or null if none.
   */
  getNextSnoozeDueAtMs(): number | null {
    return this.nextSnoozeDueAtMs;
  }

  /**
   * Actively wakes any due snoozed todos whose `snoozed_until <= nowMs` and refreshes the
   * in-memory watermark. Avoids write locks when nothing is due.
   */
  wakeDueSnoozed(nowMs: number = Date.now()): { wokeCount: number; counts: SlackTodoCounts } {
    if (!this.needsSnoozeWake(nowMs)) {
      return { wokeCount: 0, counts: this.readCountsRaw() };
    }
    return this.withImmediateTx(() => {
      const wokeCount = this.wakeDueSnoozedRaw(nowMs);
      this.nextSnoozeDueAtMs = this.queryNextSnoozeDueAtMsRaw();
      return {
        wokeCount,
        counts: this.readCountsRaw(),
      };
    });
  }

  /**
   * Cheap read-only existence check by `(channelId, messageTs)` dedup key so Socket Mode
   * `message_changed` / `message_deleted` handlers skip API enrichment and write transactions
   * for messages not tracked in the local inbox.
   */
  hasTodoByDedupKey(channelId: string, messageTs: string): boolean {
    const dedupKey = `${channelId}:${messageTs}`;
    const existingRaw = this.getStmt(
      'select_dedup_key',
      `SELECT id FROM todos WHERE dedup_key = ?`,
    ).get(dedupKey);
    return existingRaw !== undefined;
  }

  private readCountsRaw(): SlackTodoCounts {
    const rows = this.getStmt(
      'read_counts',
      `SELECT status, COUNT(*) AS cnt FROM todos GROUP BY status`,
    ).all();
    const counts = createEmptySlackCounts();
    for (const raw of rows) {
      const rec = asSqlRow(raw);
      if (
        !rec ||
        typeof rec.status !== 'string' ||
        !SLACK_TODO_STATUS_SET.has(rec.status) ||
        typeof rec.cnt !== 'number' ||
        !Number.isFinite(rec.cnt)
      ) {
        continue;
      }
      const status = rec.status as SlackTodoStatus;
      counts[status] = rec.cnt;
      counts.total += rec.cnt;
    }
    return counts;
  }

  private selectTodoByIdRaw(todoId: number): SlackTodoItem | null {
    const raw = this.getStmt(
      'select_todo_by_id',
      `${TODO_SELECT_SQL} WHERE t.id = ?`,
    ).get(todoId);
    if (raw === undefined) {
      return null;
    }
    return mapRawTodoRow(raw);
  }

  private readTodosListRaw(filter: SlackTodoFilter, boundedLimit: number): SlackTodoItem[] {
    const rows =
      filter === 'all'
        ? this.getStmt(
            'list_todos_all',
            `${TODO_SELECT_SQL}
             ORDER BY t.message_created_at DESC
             LIMIT ?`,
          ).all(boundedLimit)
        : this.getStmt(
            'list_todos_by_status',
            `${TODO_SELECT_SQL}
             WHERE t.status = ?
             ORDER BY t.message_created_at DESC
             LIMIT ?`,
          ).all(filter, boundedLimit);

    const items: SlackTodoItem[] = [];
    for (const raw of rows) {
      const mapped = mapRawTodoRow(raw);
      if (mapped) {
        items.push(mapped);
      }
    }
    return items;
  }

  private hasRepliedAfterRaw(params: {
    channelId: string;
    channelType: string;
    messageTs: string;
    threadTs: string | null;
  }): boolean {
    const candidateMicros = parseSlackTsToMicros(params.messageTs);
    if (candidateMicros <= 0) {
      return false;
    }
    const scopeKeys = resolveCandidateReplyScopeKeys(params);
    const stmt = this.getStmt(
      'select_watermark_micros',
      `SELECT last_reply_micros FROM reply_watermarks WHERE scope_key = ?`,
    );
    for (const key of scopeKeys) {
      const raw = stmt.get(key);
      if (raw === undefined) continue;
      const parsed = WatermarkMicrosOnlyRowSchema.safeParse(raw);
      if (parsed.success && parsed.data.last_reply_micros > candidateMicros) {
        return true;
      }
    }
    return false;
  }

  /**
   * Inserts a todo inside BEGIN IMMEDIATE using SELECT-before-INSERT so duplicate dedup_keys
   * NEVER advance SQLite's AUTOINCREMENT sequence counter, and atomically checks reply
   * watermarks inside the same transaction to eliminate TOCTOU races with concurrent replies.
   */
  insertTodoIfNew(input: InsertTodoInput): InsertTodoResult {
    const nowMs = input.nowMs ?? Date.now();
    const dedupKey = `${input.channelId}:${input.messageTs}`;
    const needsBackfill = needsTodoDisplayBackfill(input.senderName, input.displayText) ? 1 : 0;

    return this.withImmediateTx<InsertTodoResult>(() => {
      const existing = this.getStmt(
        'select_dedup_key',
        `SELECT id FROM todos WHERE dedup_key = ?`,
      ).get(dedupKey);
      if (existing !== undefined) {
        const parsedId = IdRowSchema.parse(existing);
        return { inserted: false, id: parsedId.id };
      }

      if (
        this.hasRepliedAfterRaw({
          channelId: input.channelId,
          channelType: input.channelType,
          messageTs: input.messageTs,
          threadTs: input.threadTs,
        })
      ) {
        return { inserted: false, id: 0, skippedByWatermark: true };
      }

      const filesJson =
        input.files && input.files.length > 0 ? JSON.stringify(input.files) : null;
      const reactionsJson =
        input.reactions && input.reactions.length > 0 ? JSON.stringify(input.reactions) : null;
      const hasFilesFlag = input.hasFiles || (input.files !== undefined && input.files.length > 0);

      const conversationKey = buildSlackConversationKey({
        channelId: input.channelId,
        channelType: input.channelType,
        source: input.source,
        messageTs: input.messageTs,
        threadTs: input.threadTs,
      });

      const info = this.getStmt(
        'insert_todo',
        `INSERT INTO todos (
          dedup_key, event_id, source, channel_id, channel_name, channel_type,
          message_ts, thread_ts, conversation_key, sender_id, sender_name, bot_id, text, display_text,
          permalink, has_files, files_json, reactions_json, is_deleted, edited_at,
          status, snoozed_until, reply_ts, reply_text, note,
          message_created_at, received_at, updated_at, needs_display_backfill
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 'pending', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
      ).run(
        dedupKey,
        input.eventId ?? null,
        input.source,
        input.channelId,
        input.channelName,
        input.channelType,
        input.messageTs,
        input.threadTs,
        conversationKey,
        input.senderId,
        input.senderName,
        input.botId ?? null,
        input.text,
        input.displayText,
        input.permalink,
        hasFilesFlag ? 1 : 0,
        filesJson,
        reactionsJson,
        input.messageCreatedAt,
        nowMs,
        nowMs,
        needsBackfill,
      );

      const insertedId = Number(info.lastInsertRowid);
      const todo = this.selectTodoByIdRaw(insertedId);
      if (todo === null) {
        throw new Error(`Failed to reload inserted todo #${insertedId}`);
      }
      return { inserted: true, id: insertedId, todo };
    });
  }

  /**
   * Returns counts + matching todos. Only enters a BEGIN IMMEDIATE write transaction
   * when an in-memory snooze watermark indicates due snoozed items need waking.
   */
  listTodos(
    filter: SlackTodoFilter,
    limit: number = 100,
    nowMs: number = Date.now(),
  ): { counts: SlackTodoCounts; items: SlackTodoItem[] } {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    if (this.needsSnoozeWake(nowMs)) {
      const txResult = this.withImmediateTx(() => {
        this.wakeDueSnoozedRaw(nowMs);
        const nextDue = this.queryNextSnoozeDueAtMsRaw();
        const counts = this.readCountsRaw();
        const items = this.readTodosListRaw(filter, boundedLimit);
        return { nextDue, counts, items };
      });
      this.nextSnoozeDueAtMs = txResult.nextDue;
      return { counts: txResult.counts, items: txResult.items };
    }
    return {
      counts: this.readCountsRaw(),
      items: this.readTodosListRaw(filter, boundedLimit),
    };
  }

  getCounts(nowMs: number = Date.now()): SlackTodoCounts {
    if (this.needsSnoozeWake(nowMs)) {
      const txResult = this.withImmediateTx(() => {
        this.wakeDueSnoozedRaw(nowMs);
        const nextDue = this.queryNextSnoozeDueAtMsRaw();
        return { nextDue, counts: this.readCountsRaw() };
      });
      this.nextSnoozeDueAtMs = txResult.nextDue;
      return txResult.counts;
    }
    return this.readCountsRaw();
  }

  getTodoById(todoId: number, nowMs: number = Date.now()): SlackTodoItem | null {
    if (this.needsSnoozeWake(nowMs)) {
      const txResult = this.withImmediateTx(() => {
        this.wakeDueSnoozedRaw(nowMs);
        const nextDue = this.queryNextSnoozeDueAtMsRaw();
        return { nextDue, todo: this.selectTodoByIdRaw(todoId) };
      });
      this.nextSnoozeDueAtMs = txResult.nextDue;
      return txResult.todo;
    }
    return this.selectTodoByIdRaw(todoId);
  }

  /**
   * Finds the highest-priority local Slack Todo matching a Slack permalink reference:
   * exact `(channel_id, message_ts)` match first, then same-thread match (`thread_ts` or root),
   * prioritizing `pending > snoozed > replied > done > ignored`.
   */
  findTodoBySlackRef(
    channelId: string,
    messageTs: string,
    threadTs?: string | null,
  ): { id: number; status: SlackTodoStatus } | null {
    const cleanChannelId = channelId.trim();
    const cleanMessageTs = messageTs.trim();
    if (!cleanChannelId || !cleanMessageTs) {
      return null;
    }

    const exactRow = this.getStmt(
      'find_todo_by_exact_ref',
      `SELECT id, status
       FROM todos
       WHERE channel_id = ? AND message_ts = ?
       ORDER BY
         CASE status
           WHEN 'pending' THEN 0
           WHEN 'snoozed' THEN 1
           WHEN 'replied' THEN 2
           WHEN 'done' THEN 3
           ELSE 4
         END ASC,
         updated_at DESC
       LIMIT 1`,
    ).get(cleanChannelId, cleanMessageTs);
    const parsedExact = TodoRefMatchRowSchema.safeParse(exactRow);
    if (parsedExact.success) {
      return parsedExact.data;
    }

    const effectiveThreadRoot = threadTs?.trim() || cleanMessageTs;
    const threadRow = this.getStmt(
      'find_todo_by_thread_ref',
      `SELECT id, status
       FROM todos
       WHERE channel_id = ? AND (thread_ts = ? OR message_ts = ?)
       ORDER BY
         CASE status
           WHEN 'pending' THEN 0
           WHEN 'snoozed' THEN 1
           WHEN 'replied' THEN 2
           WHEN 'done' THEN 3
           ELSE 4
         END ASC,
         updated_at DESC
       LIMIT 1`,
    ).get(cleanChannelId, effectiveThreadRoot, effectiveThreadRoot);
    const parsedThread = TodoRefMatchRowSchema.safeParse(threadRow);
    if (parsedThread.success) {
      return parsedThread.data;
    }

    return null;
  }

  updateStatus(
    todoId: number,
    status: SlackTodoStatus,
    options: { until?: string; note?: string; nowMs?: number } = {},
  ): { ok: true; todo: SlackTodoItem; counts: SlackTodoCounts } | { ok: false; message: string } {
    const nowMs = options.nowMs ?? Date.now();
    let snoozedUntil: number | null = null;
    if (status === 'snoozed') {
      snoozedUntil = parseSnoozeUntil(options.until, nowMs);
      if (snoozedUntil === null) {
        return { ok: false, message: `无效的延后时间格式: ${options.until ?? ''}` };
      }
    }

    const txResult = this.withImmediateTx((): {
      res: { ok: true; todo: SlackTodoItem; counts: SlackTodoCounts } | { ok: false; message: string };
      updateDue: boolean;
      nextDue: number | null;
    } => {
      const existing = this.selectTodoByIdRaw(todoId);
      if (existing === null) {
        return {
          res: { ok: false, message: `未找到待办 #${todoId}` },
          updateDue: false,
          nextDue: null,
        };
      }

      const nextNote = options.note !== undefined ? options.note : existing.note;
      this.getStmt(
        'update_status',
        `UPDATE todos
         SET status = ?, snoozed_until = ?, note = ?, updated_at = ?
         WHERE id = ?`,
      ).run(status, snoozedUntil, nextNote, nowMs, todoId);

      const shouldRefreshDue = status === 'snoozed' || existing.status === 'snoozed';
      const nextDue = shouldRefreshDue ? this.queryNextSnoozeDueAtMsRaw() : null;

      const updated = this.selectTodoByIdRaw(todoId);
      if (updated === null) {
        return {
          res: { ok: false, message: `更新待办 #${todoId} 后读取失败` },
          updateDue: shouldRefreshDue,
          nextDue,
        };
      }
      return {
        res: {
          ok: true,
          todo: updated,
          counts: this.readCountsRaw(),
        },
        updateDue: shouldRefreshDue,
        nextDue,
      };
    });

    if (txResult.updateDue) {
      this.nextSnoozeDueAtMs = txResult.nextDue;
    }
    return txResult.res;
  }

  markReplied(
    todoId: number,
    replyTs: string | null,
    replyText: string,
    nowMs: number = Date.now(),
  ): { ok: true; todo: SlackTodoItem; counts: SlackTodoCounts } | { ok: false; message: string } {
    const txResult = this.withImmediateTx((): {
      res: { ok: true; todo: SlackTodoItem; counts: SlackTodoCounts } | { ok: false; message: string };
      updateDue: boolean;
      nextDue: number | null;
    } => {
      const existing = this.selectTodoByIdRaw(todoId);
      if (existing === null) {
        return {
          res: { ok: false, message: `未找到待办 #${todoId}` },
          updateDue: false,
          nextDue: null,
        };
      }
      const enrichedReplyText = enrichSlackMentionLabelsLocally(replyText, this);
      const nextNeedsBackfill = needsTodoDisplayBackfill(
        existing.senderName,
        existing.displayText,
        enrichedReplyText,
      )
        ? 1
        : 0;
      this.getStmt(
        'mark_replied',
        `UPDATE todos
         SET status = 'replied', snoozed_until = NULL, reply_ts = ?, reply_text = ?, needs_display_backfill = ?, updated_at = ?
         WHERE id = ?`,
      ).run(replyTs, enrichedReplyText, nextNeedsBackfill, nowMs, todoId);

      // Clear any persisted draft for this todo inside the same transaction
      this.getStmt('delete_todo_draft', `DELETE FROM todo_drafts WHERE todo_id = ?`).run(todoId);

      const shouldRefreshDue = existing.status === 'snoozed';
      const nextDue = shouldRefreshDue ? this.queryNextSnoozeDueAtMsRaw() : null;

      const updated = this.selectTodoByIdRaw(todoId);
      if (updated === null) {
        return {
          res: { ok: false, message: `更新待办 #${todoId} 失败` },
          updateDue: shouldRefreshDue,
          nextDue,
        };
      }
      return {
        res: { ok: true, todo: updated, counts: this.readCountsRaw() },
        updateDue: shouldRefreshDue,
        nextDue,
      };
    });

    if (txResult.updateDue) {
      this.nextSnoozeDueAtMs = txResult.nextDue;
    }
    return txResult.res;
  }

  markDone(
    todoId: number,
    note?: string,
    nowMs: number = Date.now(),
  ): { ok: true; todo: SlackTodoItem; counts: SlackTodoCounts } | { ok: false; message: string } {
    return this.updateStatus(todoId, 'done', { note, nowMs });
  }

  /**
   * Batch updates status for multiple todos inside a single BEGIN IMMEDIATE transaction
   * and maintains the in-memory `nextSnoozeDueAtMs` watermark.
   */
  batchUpdateStatus(
    todoIds: readonly number[],
    status: SlackTodoStatus,
    options: { until?: string; note?: string; nowMs?: number } = {},
  ): { ok: true; updatedCount: number; counts: SlackTodoCounts } | { ok: false; message: string } {
    const uniqueIds = Array.from(
      new Set(todoIds.filter((id) => Number.isInteger(id) && id > 0)),
    );
    if (uniqueIds.length === 0) {
      return { ok: false, message: '未提供有效的待办 ID 列表' };
    }

    const nowMs = options.nowMs ?? Date.now();
    let snoozedUntil: number | null = null;
    if (status === 'snoozed') {
      snoozedUntil = parseSnoozeUntil(options.until, nowMs);
      if (snoozedUntil === null) {
        return { ok: false, message: `无效的延后时间格式: ${options.until ?? ''}` };
      }
    }

    const txResult = this.withImmediateTx(() => {
      let updatedCount = 0;
      for (let i = 0; i < uniqueIds.length; i += SQL_IN_CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + SQL_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const info =
          options.note !== undefined
            ? this.db
                .prepare(
                  `UPDATE todos
                   SET status = ?, snoozed_until = ?, note = ?, updated_at = ?
                   WHERE id IN (${placeholders})`,
                )
                .run(status, snoozedUntil, options.note, nowMs, ...chunk)
            : this.db
                .prepare(
                  `UPDATE todos
                   SET status = ?, snoozed_until = ?, updated_at = ?
                   WHERE id IN (${placeholders})`,
                )
                .run(status, snoozedUntil, nowMs, ...chunk);
        updatedCount += Number(info.changes);
      }

      const shouldRefreshDue =
        updatedCount > 0 && (status === 'snoozed' || this.nextSnoozeDueAtMs !== null);
      const nextDue = shouldRefreshDue ? this.queryNextSnoozeDueAtMsRaw() : null;
      return {
        updatedCount,
        counts: this.readCountsRaw(),
        shouldRefreshDue,
        nextDue,
      };
    });

    if (txResult.shouldRefreshDue) {
      this.nextSnoozeDueAtMs = txResult.nextDue;
    }

    return {
      ok: true,
      updatedCount: txResult.updatedCount,
      counts: txResult.counts,
    };
  }

  /**
   * Server-only lookup returning full stored file attachment metadata (including `urlPrivate` / `thumbUrl`)
   * for secure main-process image proxying. NEVER expose this object directly to Renderer/Mobile clients.
   */
  getStoredFileAttachment(todoId: number, fileId: string): StoredSlackFileAttachment | null {
    const cleanFileId = fileId.trim();
    if (!Number.isInteger(todoId) || todoId <= 0 || cleanFileId.length === 0) {
      return null;
    }
    const raw = this.getStmt(
      'select_todo_files_json',
      `SELECT files_json FROM todos WHERE id = ?`,
    ).get(todoId);
    if (raw === undefined) {
      return null;
    }
    const parsed = FilesJsonRowSchema.safeParse(raw);
    if (!parsed.success) {
      return null;
    }
    const files = parseStoredFilesJson(parsed.data.files_json);
    return files.find((f) => f.id === cleanFileId) ?? null;
  }

  updateTodoFiles(
    todoId: number,
    files: readonly StoredSlackFileAttachment[],
    nowMs: number = Date.now(),
  ): boolean {
    const filesJson = files.length > 0 ? JSON.stringify(files) : null;
    const hasFiles = files.length > 0 ? 1 : 0;
    const info = this.getStmt(
      'update_todo_files',
      `UPDATE todos SET files_json = ?, has_files = CASE WHEN ? = 1 THEN 1 ELSE has_files END, updated_at = ? WHERE id = ?`,
    ).run(filesJson, hasFiles, nowMs, todoId);
    return Number(info.changes) > 0;
  }

  /**
   * Applies an incoming Slack `message_changed` event to an existing todo matched by `(channelId, messageTs)`.
   */
  updateTodoFromMessageChanged(
    channelId: string,
    messageTs: string,
    patch: {
      text: string;
      displayText: string;
      files?: StoredSlackFileAttachment[];
      hasFiles?: boolean;
      editedAt: number;
      nowMs?: number;
    },
  ): { updated: boolean; todoId?: number } {
    const dedupKey = `${channelId}:${messageTs}`;
    const nowMs = patch.nowMs ?? Date.now();
    return this.withImmediateTx(() => {
      const existingRaw = this.getStmt(
        'select_todo_for_message_changed',
        `SELECT id, sender_name, reply_text, has_files, files_json FROM todos WHERE dedup_key = ?`,
      ).get(dedupKey);
      if (existingRaw === undefined) {
        return { updated: false };
      }
      const existing = MessageChangedLookupRowSchema.parse(existingRaw);
      const nextFilesJson =
        patch.files !== undefined
          ? patch.files.length > 0
            ? JSON.stringify(patch.files)
            : null
          : existing.files_json;
      const nextHasFiles =
        patch.hasFiles !== undefined
          ? patch.hasFiles
            ? 1
            : 0
          : patch.files !== undefined
            ? patch.files.length > 0
              ? 1
              : 0
            : existing.has_files;
      const needsBackfill = needsTodoDisplayBackfill(
        existing.sender_name,
        patch.displayText,
        existing.reply_text,
      )
        ? 1
        : 0;

      this.getStmt(
        'update_todo_message_changed',
        `UPDATE todos
         SET text = ?, display_text = ?, files_json = ?, has_files = ?, edited_at = ?, updated_at = ?, needs_display_backfill = ?
         WHERE id = ?`,
      ).run(
        patch.text,
        patch.displayText,
        nextFilesJson,
        nextHasFiles,
        patch.editedAt,
        nowMs,
        needsBackfill,
        existing.id,
      );
      return { updated: true, todoId: existing.id };
    });
  }

  /**
   * Marks an existing todo as deleted (`is_deleted = 1`) when Slack emits `message_deleted`.
   */
  markTodoDeletedByTs(
    channelId: string,
    messageTs: string,
    nowMs: number = Date.now(),
  ): { updated: boolean; todoId?: number } {
    const dedupKey = `${channelId}:${messageTs}`;
    return this.withImmediateTx(() => {
      const existingRaw = this.getStmt(
        'select_dedup_key',
        `SELECT id FROM todos WHERE dedup_key = ?`,
      ).get(dedupKey);
      if (existingRaw === undefined) {
        return { updated: false };
      }
      const parsedId = IdRowSchema.parse(existingRaw);
      this.getStmt(
        'mark_todo_deleted',
        `UPDATE todos SET is_deleted = 1, updated_at = ? WHERE id = ?`,
      ).run(nowMs, parsedId.id);
      return { updated: true, todoId: parsedId.id };
    });
  }

  /**
   * Persists the latest normalized reaction list for a todo's target message.
   */
  updateTodoReactions(
    todoId: number,
    reactions: readonly SlackMessageReaction[],
    nowMs: number = Date.now(),
  ): boolean {
    const reactionsJson = reactions.length > 0 ? JSON.stringify(reactions) : null;
    const info = this.getStmt(
      'update_todo_reactions',
      `UPDATE todos SET reactions_json = ?, updated_at = ? WHERE id = ?`,
    ).run(reactionsJson, nowMs, todoId);
    return Number(info.changes) > 0;
  }

  /**
   * Atomically re-reads the latest reactions inside BEGIN IMMEDIATE, applies `transform`,
   * and persists the result so concurrent reaction clicks never overwrite each other.
   */
  updateTodoReactionsWith(
    todoId: number,
    transform: (
      current: readonly SlackMessageReaction[] | undefined,
    ) => readonly SlackMessageReaction[],
    nowMs: number = Date.now(),
  ): SlackTodoItem | null {
    return this.withImmediateTx(() => {
      const latest = this.selectTodoByIdRaw(todoId);
      if (!latest) {
        return null;
      }
      const nextReactions = transform(latest.reactions);
      const reactionsJson = nextReactions.length > 0 ? JSON.stringify(nextReactions) : null;
      this.getStmt(
        'update_todo_reactions',
        `UPDATE todos SET reactions_json = ?, updated_at = ? WHERE id = ?`,
      ).run(reactionsJson, nowMs, todoId);
      return this.selectTodoByIdRaw(todoId);
    });
  }

  listDrafts(): SlackTodoDraft[] {
    const rows = this.getStmt(
      'list_todo_drafts',
      `SELECT todo_id, draft_text, picked_mentions_json, updated_at
       FROM todo_drafts
       ORDER BY updated_at DESC
       LIMIT 500`,
    ).all();
    const out: SlackTodoDraft[] = [];
    for (const raw of rows) {
      const parsed = TodoDraftRowSchema.safeParse(raw);
      if (!parsed.success) continue;
      let pickedMentions: SlackTodoDraft['pickedMentions'] = [];
      try {
        const jsonVal: unknown = JSON.parse(parsed.data.picked_mentions_json);
        const mentionsParsed = z.array(SlackPickedMentionSchema).safeParse(jsonVal);
        if (mentionsParsed.success) {
          pickedMentions = mentionsParsed.data;
        }
      } catch {
        pickedMentions = [];
      }
      out.push({
        todoId: parsed.data.todo_id,
        draftText: parsed.data.draft_text,
        pickedMentions,
        updatedAt: parsed.data.updated_at,
      });
    }
    return out;
  }

  saveDraft(input: SlackSaveDraftInput, nowMs: number = Date.now()): SlackTodoDraft | null {
    const pickedMentions = input.pickedMentions ?? [];
    if (input.draftText.trim() === '' && pickedMentions.length === 0) {
      this.deleteDraft(input.todoId);
      return null;
    }
    this.getStmt(
      'upsert_todo_draft',
      `INSERT INTO todo_drafts (todo_id, draft_text, picked_mentions_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(todo_id) DO UPDATE SET
         draft_text = excluded.draft_text,
         picked_mentions_json = excluded.picked_mentions_json,
         updated_at = excluded.updated_at`,
    ).run(input.todoId, input.draftText, JSON.stringify(pickedMentions), nowMs);
    return {
      todoId: input.todoId,
      draftText: input.draftText,
      pickedMentions,
      updatedAt: nowMs,
    };
  }

  deleteDraft(todoId: number): boolean {
    const info = this.getStmt(
      'delete_todo_draft',
      `DELETE FROM todo_drafts WHERE todo_id = ?`,
    ).run(todoId);
    return Number(info.changes) > 0;
  }

  /**
   * Lists non-deleted todos that still have empty `text` and `display_text` and no files
   * (e.g. historical Block Kit messages or streaming placeholders) for bounded repair.
   */
  listEmptyTextTodos(limit: number = 20): SlackTodoItem[] {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.getStmt(
      'list_empty_text_todos',
      `${TODO_SELECT_SQL}
       WHERE t.is_deleted = 0
         AND trim(COALESCE(t.text, '')) = ''
         AND trim(COALESCE(t.display_text, '')) = ''
         AND t.has_files = 0
       ORDER BY t.message_created_at DESC
       LIMIT ?`,
    ).all(bounded);
    const items: SlackTodoItem[] = [];
    for (const raw of rows) {
      const mapped = mapRawTodoRow(raw);
      if (mapped) {
        items.push(mapped);
      }
    }
    return items;
  }

  /**
   * Batch checks which already-stored `channelId:messageTs` dedup keys currently have empty
   * `text` and `display_text` so sync can pass through non-empty updates for backfill.
   */
  getEmptyTextDedupKeys(keys: readonly string[]): Set<string> {
    const emptyKeys = new Set<string>();
    if (keys.length === 0) {
      return emptyKeys;
    }
    const unique = Array.from(new Set(keys));
    for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT dedup_key FROM todos
           WHERE dedup_key IN (${placeholders})
             AND is_deleted = 0
             AND trim(COALESCE(text, '')) = ''
             AND trim(COALESCE(display_text, '')) = ''`,
        )
        .all(...chunk);
      for (const raw of rows) {
        const parsed = DedupKeyRowSchema.safeParse(raw);
        if (parsed.success) {
          emptyKeys.add(parsed.data.dedup_key);
        }
      }
    }
    return emptyKeys;
  }

  /**
   * Heals an existing empty-text todo in place (`text`, `display_text`, `files_json`, `has_files`,
   * `updated_at`, `needs_display_backfill`) ONLY when the stored row still has empty `text` and
   * `display_text` and is not deleted. NEVER mutates `status`.
   */
  backfillEmptyTodoText(
    channelId: string,
    messageTs: string,
    patch: {
      text: string;
      displayText: string;
      files?: StoredSlackFileAttachment[];
      hasFiles?: boolean;
      nowMs?: number;
    },
  ): boolean {
    const hasIncomingText =
      patch.text.trim().length > 0 || patch.displayText.trim().length > 0;
    const hasIncomingFiles =
      Boolean(patch.hasFiles) || (patch.files !== undefined && patch.files.length > 0);
    if (!hasIncomingText && !hasIncomingFiles) {
      return false;
    }

    const dedupKey = `${channelId}:${messageTs}`;
    const nowMs = patch.nowMs ?? Date.now();

    return this.withImmediateTx(() => {
      const existingRaw = this.getStmt(
        'select_todo_for_empty_backfill',
        `SELECT id, sender_name, text, display_text, reply_text, has_files, files_json, is_deleted
         FROM todos
         WHERE dedup_key = ?`,
      ).get(dedupKey);
      if (existingRaw === undefined) {
        return false;
      }
      const existing = EmptyTodoBackfillLookupRowSchema.parse(existingRaw);
      if (
        existing.is_deleted !== 0 ||
        existing.text.trim().length > 0 ||
        existing.display_text.trim().length > 0
      ) {
        return false;
      }

      const nextFilesJson =
        patch.files !== undefined && patch.files.length > 0
          ? JSON.stringify(patch.files)
          : existing.files_json;
      const nextHasFiles = existing.has_files !== 0 || hasIncomingFiles ? 1 : 0;
      const changedFiles =
        nextHasFiles !== existing.has_files || nextFilesJson !== existing.files_json;
      if (!hasIncomingText && !changedFiles) {
        return false;
      }
      const needsBackfill = needsTodoDisplayBackfill(
        existing.sender_name,
        patch.displayText,
        existing.reply_text,
      )
        ? 1
        : 0;

      const info = this.getStmt(
        'backfill_empty_todo_text',
        `UPDATE todos
         SET text = ?,
             display_text = ?,
             files_json = ?,
             has_files = ?,
             updated_at = ?,
             needs_display_backfill = ?
         WHERE id = ?
           AND is_deleted = 0
           AND trim(COALESCE(text, '')) = ''
           AND trim(COALESCE(display_text, '')) = ''`,
      ).run(
        patch.text,
        patch.displayText,
        nextFilesJson,
        nextHasFiles,
        nowMs,
        needsBackfill,
        existing.id,
      );
      return Number(info.changes) > 0;
    });
  }

  /**
   * Batch checks which `channelId:messageTs` dedup keys already exist in SQLite
   * so sync can skip Slack API enrichment for already-ingested messages in O(1).
   */
  getExistingDedupKeys(keys: readonly string[]): Set<string> {
    const existing = new Set<string>();
    if (keys.length === 0) {
      return existing;
    }
    const unique = Array.from(new Set(keys));
    for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(`SELECT dedup_key FROM todos WHERE dedup_key IN (${placeholders})`)
        .all(...chunk);
      for (const raw of rows) {
        const parsed = DedupKeyRowSchema.safeParse(raw);
        if (parsed.success) {
          existing.add(parsed.data.dedup_key);
        }
      }
    }
    return existing;
  }

  /**
   * Batch reads persisted self-reply watermarks (`scope_key -> last_reply_micros`).
   */
  getReplyWatermarkMap(scopeKeys: readonly string[]): Map<string, number> {
    const map = new Map<string, number>();
    if (scopeKeys.length === 0) {
      return map;
    }
    const unique = Array.from(new Set(scopeKeys));
    for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT scope_key, last_reply_micros FROM reply_watermarks WHERE scope_key IN (${placeholders})`,
        )
        .all(...chunk);
      for (const raw of rows) {
        const parsed = WatermarkRowSchema.safeParse(raw);
        if (parsed.success) {
          map.set(parsed.data.scope_key, parsed.data.last_reply_micros);
        }
      }
    }
    return map;
  }

  hasRepliedAfter(params: {
    channelId: string;
    channelType: string;
    messageTs: string;
    threadTs: string | null;
  }): boolean {
    return this.hasRepliedAfterRaw(params);
  }

  private upsertWatermarkAndReconcileRaw(
    input: MyReplyWatermarkInput,
    nowMs: number,
  ): { updated: boolean; resolvedIds: number[] } {
    if (input.replyMicros <= 0) {
      return { updated: false, resolvedIds: [] };
    }

    const existingRaw = this.getStmt(
      'select_watermark',
      `SELECT last_reply_micros, last_reply_text FROM reply_watermarks WHERE scope_key = ?`,
    ).get(input.scopeKey);

    let updated = false;
    const rawTrimmedText = input.replyText.trim();
    const trimmedText =
      rawTrimmedText.length > 0 ? enrichSlackMentionLabelsLocally(rawTrimmedText, this) : '';
    const replyNeedsBackfill = hasUnresolvedSlackMentionTag(trimmedText) ? 1 : 0;
    if (existingRaw === undefined) {
      this.getStmt(
        'insert_watermark',
        `INSERT INTO reply_watermarks (
          scope_key, scope_kind, channel_id, channel_type, thread_ts,
          last_reply_ts, last_reply_micros, last_reply_text, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.scopeKey,
        input.scopeKind,
        input.channelId,
        input.channelType,
        input.threadTs,
        input.replyTs,
        input.replyMicros,
        trimmedText.length > 0 ? trimmedText : null,
        nowMs,
      );
      updated = true;
    } else {
      const existing = ExistingWatermarkRowSchema.parse(existingRaw);
      const shouldAdvance =
        input.replyMicros > existing.last_reply_micros ||
        (input.replyMicros === existing.last_reply_micros &&
          (!existing.last_reply_text || existing.last_reply_text.length === 0) &&
          trimmedText.length > 0);
      if (shouldAdvance) {
        this.getStmt(
          'update_watermark',
          `UPDATE reply_watermarks
           SET last_reply_ts = ?, last_reply_micros = ?, last_reply_text = COALESCE(NULLIF(?, ''), last_reply_text), updated_at = ?
           WHERE scope_key = ?`,
        ).run(input.replyTs, input.replyMicros, trimmedText, nowMs, input.scopeKey);
        updated = true;
      }
    }

    // Reconcile any active pending/snoozed todos strictly older than this reply in the exact scope
    const candidateRows =
      input.scopeKind === 'dm'
        ? this.getStmt(
            'select_reconcile_dm',
            `SELECT id, message_ts
             FROM todos
             WHERE channel_id = ?
               AND channel_type = 'im'
               AND thread_ts IS NULL
               AND status IN ('pending', 'snoozed')`,
          ).all(input.channelId)
        : input.threadTs !== null
          ? this.getStmt(
              'select_reconcile_thread',
              `SELECT id, message_ts
               FROM todos
               WHERE channel_id = ?
                 AND (thread_ts = ? OR (thread_ts IS NULL AND message_ts = ?))
                 AND status IN ('pending', 'snoozed')`,
            ).all(input.channelId, input.threadTs, input.threadTs)
          : [];

    const resolvedIds: number[] = [];
    const resolveStmt = this.getStmt(
      'resolve_todo_replied',
      `UPDATE todos
       SET status = 'replied',
           snoozed_until = NULL,
           reply_ts = ?,
           reply_text = COALESCE(NULLIF(?, ''), reply_text),
           needs_display_backfill = CASE WHEN ? = 1 THEN 1 ELSE needs_display_backfill END,
           updated_at = ?
       WHERE id = ?`,
    );

    for (const rawRow of candidateRows) {
      const parsed = PendingReconcileRowSchema.safeParse(rawRow);
      if (!parsed.success) continue;
      const msgMicros = parseSlackTsToMicros(parsed.data.message_ts);
      if (msgMicros > 0 && msgMicros < input.replyMicros) {
        resolveStmt.run(input.replyTs, trimmedText, replyNeedsBackfill, nowMs, parsed.data.id);
        resolvedIds.push(parsed.data.id);
      }
    }

    return { updated, resolvedIds };
  }

  /**
   * Atomically persists a monotonic self-reply watermark and auto-resolves matching
   * `pending` / `snoozed` todos in that exact DM or thread.
   */
  recordMyReplyWatermark(
    input: MyReplyWatermarkInput,
    nowMs: number = Date.now(),
  ): { updated: boolean; resolvedIds: number[]; counts: SlackTodoCounts } {
    const txResult = this.withImmediateTx(() => {
      const { updated, resolvedIds } = this.upsertWatermarkAndReconcileRaw(input, nowMs);
      const shouldRefreshDue = resolvedIds.length > 0 && this.nextSnoozeDueAtMs !== null;
      const nextDue = shouldRefreshDue ? this.queryNextSnoozeDueAtMsRaw() : null;
      return {
        updated,
        resolvedIds,
        counts: this.readCountsRaw(),
        shouldRefreshDue,
        nextDue,
      };
    });
    if (txResult.shouldRefreshDue) {
      this.nextSnoozeDueAtMs = txResult.nextDue;
    }
    return {
      updated: txResult.updated,
      resolvedIds: txResult.resolvedIds,
      counts: txResult.counts,
    };
  }

  /**
   * Atomically persists a batch of self-reply watermarks discovered during sync
   * and auto-resolves any matching `pending` / `snoozed` todos in one transaction.
   */
  recordMyReplyWatermarksBatch(
    inputs: readonly MyReplyWatermarkInput[],
    nowMs: number = Date.now(),
  ): { resolvedIds: number[]; counts: SlackTodoCounts } {
    if (inputs.length === 0) {
      return { resolvedIds: [], counts: this.getCounts(nowMs) };
    }
    const txResult = this.withImmediateTx(() => {
      const allResolved: number[] = [];
      for (const item of inputs) {
        const { resolvedIds } = this.upsertWatermarkAndReconcileRaw(item, nowMs);
        allResolved.push(...resolvedIds);
      }
      const shouldRefreshDue = allResolved.length > 0 && this.nextSnoozeDueAtMs !== null;
      const nextDue = shouldRefreshDue ? this.queryNextSnoozeDueAtMsRaw() : null;
      return {
        resolvedIds: allResolved,
        counts: this.readCountsRaw(),
        shouldRefreshDue,
        nextDue,
      };
    });
    if (txResult.shouldRefreshDue) {
      this.nextSnoozeDueAtMs = txResult.nextDue;
    }
    return {
      resolvedIds: txResult.resolvedIds,
      counts: txResult.counts,
    };
  }

  getCachedEntity(cacheKey: string, nowMs: number = Date.now()): unknown {
    const raw = this.getStmt(
      'get_cached_entity',
      `SELECT value_json, expires_at FROM entity_cache WHERE cache_key = ?`,
    ).get(cacheKey);
    if (raw === undefined) {
      return undefined;
    }
    const parsed = EntityCacheRowSchema.safeParse(raw);
    if (!parsed.success || parsed.data.expires_at <= nowMs) {
      return undefined;
    }
    try {
      const parsedJson: unknown = JSON.parse(parsed.data.value_json);
      return parsedJson;
    } catch {
      return undefined;
    }
  }

  setCachedEntity(
    cacheKey: string,
    value: unknown,
    ttlMs: number,
    nowMs: number = Date.now(),
  ): void {
    const expiresAt = nowMs + Math.max(1000, ttlMs);
    const serialized = JSON.stringify(value);
    this.getStmt(
      'set_cached_entity',
      `INSERT INTO entity_cache (cache_key, value_json, expires_at)
       VALUES (?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET value_json = excluded.value_json, expires_at = excluded.expires_at`,
    ).run(cacheKey, serialized, expiresAt);

    this.entityCacheWritesSincePrune += 1;
    if (this.entityCacheWritesSincePrune >= ENTITY_CACHE_PRUNE_EVERY_WRITES) {
      this.entityCacheWritesSincePrune = 0;
      this.getStmt(
        'prune_entity_cache_expired',
        `DELETE FROM entity_cache WHERE expires_at <= ?`,
      ).run(nowMs);
      this.getStmt(
        'prune_entity_cache_overflow',
        `DELETE FROM entity_cache
         WHERE cache_key IN (
           SELECT cache_key FROM entity_cache
           ORDER BY expires_at DESC
           LIMIT -1 OFFSET ?
         )`,
      ).run(ENTITY_CACHE_MAX_ENTRIES);
    }
  }

  getUser(userId: string): SlackDirectoryUser | null {
    const raw = this.getStmt(
      'get_user',
      `SELECT user_id, display_name, real_name, username, avatar_url, is_bot, updated_at
       FROM slack_users
       WHERE user_id = ?`,
    ).get(userId);
    if (raw === undefined) {
      return null;
    }
    return mapRawUserRow(raw);
  }

  private runUpsertUser(
    stmt: StatementSync,
    user: SlackDirectoryUser,
    nowMs: number,
  ): boolean {
    const userId = user.userId.trim();
    const displayName = user.displayName.trim();
    if (!userId || !displayName) {
      return false;
    }
    stmt.run(
      userId,
      displayName,
      user.realName,
      user.username,
      user.avatarUrl ?? null,
      user.isBot ? 1 : 0,
      user.updatedAt || nowMs,
    );
    return true;
  }

  upsertUser(user: SlackDirectoryUser, nowMs: number = Date.now()): void {
    const stmt = this.getStmt('upsert_user', UPSERT_USER_SQL);
    this.runUpsertUser(stmt, user, nowMs);
  }

  upsertUsersBatch(users: readonly SlackDirectoryUser[], nowMs: number = Date.now()): number {
    if (users.length === 0) {
      return 0;
    }
    return this.withImmediateTx(() => {
      const stmt = this.getStmt('upsert_user', UPSERT_USER_SQL);
      let count = 0;
      for (const user of users) {
        if (this.runUpsertUser(stmt, user, nowMs)) {
          count += 1;
        }
      }
      return count;
    });
  }

  countUsers(): number {
    const raw = this.getStmt('count_users', `SELECT COUNT(*) AS cnt FROM slack_users`).get();
    const parsed = CountOnlyRowSchema.safeParse(raw);
    return parsed.success ? parsed.data.cnt : 0;
  }

  countUsersMissingAvatar(): number {
    const raw = this.getStmt(
      'count_users_missing_avatar',
      `SELECT COUNT(*) AS cnt FROM slack_users WHERE avatar_url IS NULL`,
    ).get();
    const parsed = CountOnlyRowSchema.safeParse(raw);
    return parsed.success ? parsed.data.cnt : 0;
  }

  listUsers(limit: number = 600): SlackDirectoryUser[] {
    const bounded = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.getStmt(
      'list_users',
      `SELECT user_id, display_name, real_name, username, avatar_url, is_bot, updated_at
       FROM slack_users
       WHERE TRIM(display_name) <> ''
       ORDER BY is_bot ASC, display_name COLLATE NOCASE ASC
       LIMIT ?`,
    ).all(bounded);
    const out: SlackDirectoryUser[] = [];
    for (const raw of rows) {
      const mapped = mapRawUserRow(raw);
      if (mapped) {
        out.push(mapped);
      }
    }
    return out;
  }

  getUserGroup(groupId: string): SlackDirectoryUserGroup | null {
    const raw = this.getStmt(
      'get_user_group',
      `SELECT group_id, handle, name, updated_at
       FROM slack_usergroups
       WHERE group_id = ?`,
    ).get(groupId);
    if (raw === undefined) {
      return null;
    }
    return mapRawUserGroupRow(raw);
  }

  private runUpsertUserGroup(
    stmt: StatementSync,
    group: SlackDirectoryUserGroup,
    nowMs: number,
  ): boolean {
    const groupId = group.groupId.trim();
    if (!groupId || (!group.handle.trim() && !group.name.trim())) {
      return false;
    }
    const cleanHandle = group.handle.trim().replace(/^@+/, '') || group.name.trim();
    const cleanName = group.name.trim() || cleanHandle;
    stmt.run(groupId, cleanHandle, cleanName, group.updatedAt || nowMs);
    return true;
  }

  upsertUserGroup(group: SlackDirectoryUserGroup, nowMs: number = Date.now()): void {
    const stmt = this.getStmt('upsert_user_group', UPSERT_USERGROUP_SQL);
    this.runUpsertUserGroup(stmt, group, nowMs);
  }

  upsertUserGroupsBatch(
    groups: readonly SlackDirectoryUserGroup[],
    nowMs: number = Date.now(),
  ): number {
    if (groups.length === 0) {
      return 0;
    }
    return this.withImmediateTx(() => {
      const stmt = this.getStmt('upsert_user_group', UPSERT_USERGROUP_SQL);
      let count = 0;
      for (const group of groups) {
        if (this.runUpsertUserGroup(stmt, group, nowMs)) {
          count += 1;
        }
      }
      return count;
    });
  }

  countUserGroups(): number {
    const raw = this.getStmt(
      'count_user_groups',
      `SELECT COUNT(*) AS cnt FROM slack_usergroups`,
    ).get();
    const parsed = CountOnlyRowSchema.safeParse(raw);
    return parsed.success ? parsed.data.cnt : 0;
  }

  listUserGroups(limit: number = 200): SlackDirectoryUserGroup[] {
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.getStmt(
      'list_user_groups',
      `SELECT group_id, handle, name, updated_at
       FROM slack_usergroups
       WHERE TRIM(handle) <> '' OR TRIM(name) <> ''
       ORDER BY handle COLLATE NOCASE ASC, name COLLATE NOCASE ASC
       LIMIT ?`,
    ).all(bounded);
    const out: SlackDirectoryUserGroup[] = [];
    for (const raw of rows) {
      const mapped = mapRawUserGroupRow(raw);
      if (mapped) {
        out.push(mapped);
      }
    }
    return out;
  }

  listTodosForDisplayBackfill(limit: number = 120): TodoDisplayBackfillRow[] {
    const bounded = Math.max(1, Math.min(300, Math.floor(limit)));
    const rows = this.getStmt(
      'list_todos_backfill',
      `SELECT id, sender_id, sender_name, text, display_text, reply_text
       FROM todos
       WHERE needs_display_backfill = 1
         AND (
           display_text LIKE '%<@%'
           OR display_text LIKE '%<!subteam^%'
           OR display_text LIKE '%<#%'
           OR COALESCE(reply_text, '') LIKE '%<@%'
           OR COALESCE(reply_text, '') LIKE '%<!subteam^%'
           OR COALESCE(reply_text, '') LIKE '%<#%'
           OR sender_name GLOB '[UW][A-Z0-9]*'
         )
       ORDER BY message_created_at DESC
       LIMIT ?`,
    ).all(bounded);
    const out: TodoDisplayBackfillRow[] = [];
    const alreadyEnrichedIds: number[] = [];
    for (const raw of rows) {
      const parsed = BackfillTodoRowSchema.safeParse(raw);
      if (!parsed.success) continue;
      const replyText = parsed.data.reply_text ?? null;
      if (needsTodoDisplayBackfill(parsed.data.sender_name, parsed.data.display_text, replyText)) {
        out.push({
          id: parsed.data.id,
          senderId: parsed.data.sender_id,
          senderName: parsed.data.sender_name,
          text: parsed.data.text,
          displayText: parsed.data.display_text,
          replyText,
        });
      } else {
        alreadyEnrichedIds.push(parsed.data.id);
      }
    }
    if (alreadyEnrichedIds.length > 0) {
      this.withImmediateTx(() => {
        const clearStmt = this.getStmt(
          'clear_todo_backfill_flag',
          `UPDATE todos SET needs_display_backfill = 0 WHERE id = ?`,
        );
        for (const id of alreadyEnrichedIds) {
          clearStmt.run(id);
        }
      });
    }
    return out;
  }

  updateTodoDisplay(
    todoId: number,
    fields: { senderName?: string; displayText?: string; replyText?: string | null },
  ): void {
    if (
      fields.senderName === undefined &&
      fields.displayText === undefined &&
      fields.replyText === undefined
    ) {
      return;
    }
    this.withImmediateTx(() => {
      const currentRaw = this.getStmt(
        'select_todo_display_state',
        `SELECT sender_name, display_text, reply_text FROM todos WHERE id = ?`,
      ).get(todoId);
      if (currentRaw === undefined) {
        return;
      }
      const current = TodoDisplayStateRowSchema.parse(currentRaw);
      const nextSenderName = fields.senderName ?? current.sender_name;
      const nextDisplayText = fields.displayText ?? current.display_text;
      const nextReplyText =
        fields.replyText !== undefined ? fields.replyText : current.reply_text;
      const needsBackfill = needsTodoDisplayBackfill(
        nextSenderName,
        nextDisplayText,
        nextReplyText,
      )
        ? 1
        : 0;

      this.getStmt(
        'update_todo_display_all',
        `UPDATE todos
         SET sender_name = ?, display_text = ?, reply_text = ?, needs_display_backfill = ?
         WHERE id = ?`,
      ).run(nextSenderName, nextDisplayText, nextReplyText, needsBackfill, todoId);
    });
  }

  getMeta(key: string): string | null {
    const raw = this.getStmt('get_meta', `SELECT value FROM meta WHERE key = ?`).get(key);
    if (raw === undefined) {
      return null;
    }
    return MetaRowSchema.parse(raw).value;
  }

  setMeta(key: string, value: string): void {
    this.getStmt(
      'set_meta',
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, value);
  }

  advanceLastEventTs(ts: string): void {
    const candidate = Number(ts);
    if (!Number.isFinite(candidate) || candidate <= 0) {
      return;
    }
    this.withImmediateTx(() => {
      const currentRaw = this.getMeta('last_event_ts');
      const current = currentRaw ? Number(currentRaw) : 0;
      if (!Number.isFinite(current) || candidate > current) {
        this.setMeta('last_event_ts', ts);
      }
    });
  }

  checkWritable(): boolean {
    try {
      this.withImmediateTx(() => {
        this.setMeta('doctor_last_check_at', String(Date.now()));
      });
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.stmtCache.clear();
      this.db.close();
    }
  }
}

export interface SlackMentionLabelLookup {
  getUser(userId: string): SlackDirectoryUser | null;
  getUserGroup(groupId: string): SlackDirectoryUserGroup | null;
}

/**
 * Synchronously enriches bare Slack mention tokens (`<@UID>` and `<!subteam^SID>`) with
 * readable display labels from the local SQLite directory for local `已发送回复` rendering,
 * while leaving already-labeled tokens, `<!here>`, `<!channel>`, and plain text intact.
 */
export function enrichSlackMentionLabelsLocally(
  rawText: string,
  lookup: SlackMentionLabelLookup,
): string {
  if (!rawText.includes('<@') && !rawText.includes('<!subteam^')) {
    return rawText;
  }
  const sanitizeLabel = (value: string): string => value.replace(/[<>|]/g, '').trim();

  return rawText
    .replace(/<@([UW][A-Z0-9_]+)(?:\|([^>]*))?>/g, (full, uid: string, existingLabel?: string) => {
      const trimmedExisting = existingLabel?.trim() ?? '';
      if (trimmedExisting && trimmedExisting !== uid && trimmedExisting !== `@${uid}`) {
        return full;
      }
      const user = lookup.getUser(uid);
      const label = user ? sanitizeLabel(user.displayName) : '';
      return label && label !== uid ? `<@${uid}|${label}>` : `<@${uid}>`;
    })
    .replace(
      /<!subteam\^([A-Z0-9_]+)(?:\|([^>]*))?>/g,
      (full, gid: string, existingLabel?: string) => {
        const trimmedExisting = existingLabel?.trim() ?? '';
        if (trimmedExisting && trimmedExisting !== gid && trimmedExisting !== `@${gid}`) {
          return full;
        }
        const group = lookup.getUserGroup(gid);
        const handle = group
          ? sanitizeLabel((group.handle || group.name).replace(/^@+/, ''))
          : '';
        return handle && handle !== gid ? `<!subteam^${gid}|@${handle}>` : `<!subteam^${gid}>`;
      },
    );
}
