import { createReadStream, statSync } from 'node:fs';
import { copyFile, lstat, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  MAX_AGY_FORK_CONTEXT_CHARS,
  type AgyDesktopMessage,
  type AgyDesktopMessagesPage,
  type AgyDesktopSessionSummary,
  type AgyDesktopToolSummary,
  type AgyWorkspaceOption,
} from '../../shared/types';

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LIST_LIMIT = 30;
const MAX_LIST_LIMIT = 100;
const DEFAULT_MESSAGES_LIMIT = 40;
const MAX_MESSAGES_LIMIT = 100;
const MAX_JSONL_LINE_CHARS = 2 * 1024 * 1024;
const MAX_MESSAGE_TEXT_CHARS = 48_000;
const MAX_THINKING_CHARS = 20_000;
const MAX_TOOL_SUMMARY_CHARS = 240;
const MAX_ERROR_CHARS = 2_000;
const MAX_ANNOTATION_BYTES = 32 * 1024;
const MAX_ANNOTATION_FILES = 2_000;
const SQLITE_IN_CHUNK_LIMIT = 400;

export interface DesktopConversationAnnotation {
  readonly title: string | null;
  readonly pinned: boolean;
  readonly archived: boolean;
}

/**
 * Decodes a protobuf text-format (`pbtxt`) double-quoted string literal, handling
 * standard escapes (`\"`, `\\`, `\n`, `\r`, `\t`) as well as octal byte escapes (`\346\265\213`).
 */
function decodePbtxtString(escaped: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < escaped.length; i += 1) {
    const ch = escaped[i];
    if (ch !== '\\' || i + 1 >= escaped.length) {
      const encoded = Buffer.from(ch ?? '', 'utf8');
      for (const b of encoded) bytes.push(b);
      continue;
    }
    const next = escaped[i + 1] ?? '';
    if (next >= '0' && next <= '7') {
      let oct = next;
      if (i + 2 < escaped.length && (escaped[i + 2] ?? '') >= '0' && (escaped[i + 2] ?? '') <= '7') {
        oct += escaped[i + 2];
        if (i + 3 < escaped.length && (escaped[i + 3] ?? '') >= '0' && (escaped[i + 3] ?? '') <= '7') {
          oct += escaped[i + 3];
        }
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i += oct.length;
      continue;
    }
    i += 1;
    switch (next) {
      case 'n':
        bytes.push(0x0a);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case 't':
        bytes.push(0x09);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case "'":
        bytes.push(0x27);
        break;
      case '\\':
        bytes.push(0x5c);
        break;
      default: {
        const encoded = Buffer.from(next, 'utf8');
        for (const b of encoded) bytes.push(b);
        break;
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export function parseDesktopAnnotationPbtxt(raw: string): DesktopConversationAnnotation {
  const pinned = /\bpinned\s*:\s*true\b/i.test(raw);
  const archived = /\barchived\s*:\s*true\b/i.test(raw);
  let title: string | null = null;
  const titleMatch = /(?:^|[\s{])title\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
  if (titleMatch && titleMatch[1] !== undefined) {
    const decoded = decodePbtxtString(titleMatch[1]).trim();
    if (decoded.length > 0) {
      title = decoded;
    }
  }
  return { title, pinned, archived };
}

export function isDesktopStatusRunning(status: string): boolean {
  const upper = status.trim().toUpperCase();
  return upper.includes('RUNNING') || upper === 'ACTIVE' || upper === 'IN_PROGRESS';
}

const ConversationSummaryRowSchema = z.object({
  conversation_id: z.string(),
  title: z.string().default(''),
  preview: z.string().default(''),
  step_count: z.number().int().nonnegative().default(0),
  last_modified_time: z.union([z.string(), z.number()]).nullable().optional(),
  workspace_uris: z.string().default('[]'),
  status: z.string().default(''),
  source: z.string().default(''),
  parent_conversation_id: z.string().default(''),
  fts_archived: z.union([z.number(), z.string()]).nullable().optional(),
});

const TableInfoColumnSchema = z.object({
  name: z.string(),
});

const FtsArchivedSingleRowSchema = z.object({
  archived: z.union([z.number(), z.string()]).nullable().optional(),
});

const CountRowSchema = z.object({
  cnt: z.number().int().nonnegative(),
});

const WorkspaceUriRowSchema = z.object({
  workspace_uris: z.string().default('[]'),
});

const TranscriptToolCallSchema = z.object({
  name: z.string().optional(),
  args: z.unknown().optional(),
});

const TranscriptLineSchema = z.object({
  step_index: z.number().int().nonnegative().optional(),
  source: z.string().optional(),
  type: z.string().optional(),
  status: z.string().optional(),
  created_at: z.union([z.string(), z.number()]).optional(),
  model: z.string().optional(),
  content: z.string().optional(),
  response: z.string().optional(),
  thinking: z.string().optional(),
  error: z.string().optional(),
  tool_calls: z.array(TranscriptToolCallSchema).optional(),
});

export interface AgyDesktopHistoryServiceOptions {
  readonly baseDir?: string;
  readonly tempRootDir?: string;
  readonly directoryExists?: (dirPath: string) => boolean;
}

export interface ListDesktopSessionsOptions {
  readonly q?: string;
  readonly workspace?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly includeChildren?: boolean;
  readonly includeArchived?: boolean;
}

export interface ListDesktopSessionsResult {
  readonly sessions: AgyDesktopSessionSummary[];
  readonly total: number;
}

export type GetDesktopMessagesResult =
  | { readonly ok: true; readonly page: AgyDesktopMessagesPage }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly message: string;
    };

export type BuildDesktopForkContextResult =
  | {
      readonly ok: true;
      readonly conversationId: string;
      readonly title: string;
      readonly workspacePath: string | null;
      readonly contextSummary: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly message: string;
    };

export function isValidDesktopConversationId(id: string): boolean {
  return STRICT_UUID_RE.test(id);
}

function toReadOnlySqliteUri(dbPath: string): string {
  const fileUrl = pathToFileURL(resolve(dbPath));
  return `${fileUrl.href}?mode=ro`;
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function isTruthyArchiveValue(val: string | number | null | undefined): boolean {
  return val === 1 || val === '1' || val === 'true';
}

function parseTimestampMs(raw: string | number | null | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  if (typeof raw !== 'string') {
    return 0;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseWorkspaceUris(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const results: string[] = [];
  for (const entry of parsed) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith('file://')) {
      try {
        results.push(fileURLToPath(trimmed));
      } catch {
        // Skip malformed file:// URI
      }
    } else if (trimmed.startsWith('/')) {
      results.push(trimmed);
    }
  }
  return Array.from(new Set(results));
}

function deriveWorkspaceName(paths: readonly string[]): string {
  const first = paths[0];
  if (!first) return '';
  const name = basename(first);
  return name.length > 0 ? name : first;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function summarizeToolArgs(args: unknown): string {
  if (args === undefined || args === null) {
    return '';
  }
  if (typeof args === 'string') {
    return truncateText(args.replace(/\s+/g, ' ').trim(), MAX_TOOL_SUMMARY_CHARS);
  }
  if (typeof args === 'object' && !Array.isArray(args)) {
    const record = Object.entries(args);
    const priorityKeys = [
      'CommandLine',
      'command',
      'Path',
      'AbsolutePath',
      'TargetFile',
      'file_path',
      'path',
      'Query',
      'query',
      'Url',
      'url',
      'toolSummary',
    ];
    for (const key of priorityKeys) {
      const found = record.find(([k]) => k === key);
      if (found && typeof found[1] === 'string' && found[1].trim().length > 0) {
        return truncateText(found[1].replace(/\s+/g, ' ').trim(), MAX_TOOL_SUMMARY_CHARS);
      }
    }
  }
  try {
    const serialized = JSON.stringify(args);
    return truncateText(serialized.replace(/\s+/g, ' ').trim(), MAX_TOOL_SUMMARY_CHARS);
  } catch {
    return '';
  }
}

/**
 * Strips Antigravity Desktop internal prompt wrappers (`<USER_REQUEST>`, `<ADDITIONAL_METADATA>`,
 * `<USER_SETTINGS>`, `<USER_SETTINGS_CHANGE>`, `<CONTEXT_SUMMARY>`, `<SYSTEM_MESSAGE>`,
 * `<EPHEMERAL_MESSAGE>`) so mobile users see only the clean user message text.
 */
export function stripDesktopUserBoilerplate(raw: string): string {
  const userRequestBlocks: string[] = [];
  const userRequestRe = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi;
  let match = userRequestRe.exec(raw);
  while (match !== null) {
    const inner = (match[1] ?? '').trim();
    if (inner.length > 0) {
      userRequestBlocks.push(inner);
    }
    match = userRequestRe.exec(raw);
  }

  let cleaned =
    userRequestBlocks.length > 0
      ? userRequestBlocks.join('\n\n')
      : raw.replace(/<\/?USER_REQUEST>/gi, '');

  const boilerplateTags = [
    'ADDITIONAL_METADATA',
    'USER_SETTINGS_CHANGE',
    'USER_SETTINGS',
    'CONTEXT_SUMMARY',
    'EPHEMERAL_MESSAGE',
    'SYSTEM_MESSAGE',
  ];
  for (const tag of boilerplateTags) {
    const pairedRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi');
    const unclosedRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`, 'gi');
    cleaned = cleaned.replace(pairedRe, '').replace(unclosedRe, '');
  }

  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

function defaultDirectoryExists(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function mapTranscriptStepToMessage(
  rawLine: string,
  fallbackIndex: number,
): AgyDesktopMessage | null {
  if (rawLine.length === 0 || rawLine.length > MAX_JSONL_LINE_CHARS) {
    return null;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawLine);
  } catch {
    return null;
  }

  const parsed = TranscriptLineSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return null;
  }

  const entry = parsed.data;
  const stepIndex = entry.step_index ?? fallbackIndex;
  const stepType = (entry.type ?? '').toUpperCase();
  const createdAtRaw = parseTimestampMs(entry.created_at);
  const createdAt = createdAtRaw > 0 ? createdAtRaw : null;

  if (stepType === 'USER_INPUT') {
    const cleaned = stripDesktopUserBoilerplate(entry.content ?? '');
    if (cleaned.length === 0) {
      return null;
    }
    return {
      stepIndex,
      role: 'user',
      text: truncateText(cleaned, MAX_MESSAGE_TEXT_CHARS),
      thinking: '',
      toolCalls: [],
      error: null,
      model: null,
      createdAt,
    };
  }

  if (stepType === 'PLANNER_RESPONSE') {
    const rawText = (entry.content ?? entry.response ?? '').trim();
    const thinking = (entry.thinking ?? '').trim();
    const errorText = entry.error?.trim() ?? '';
    const toolCalls: AgyDesktopToolSummary[] = [];
    if (entry.tool_calls) {
      for (const tc of entry.tool_calls) {
        const name = tc.name?.trim();
        if (!name) continue;
        toolCalls.push({
          name,
          summary: summarizeToolArgs(tc.args),
        });
      }
    }

    if (
      rawText.length === 0 &&
      thinking.length === 0 &&
      toolCalls.length === 0 &&
      errorText.length === 0
    ) {
      return null;
    }

    return {
      stepIndex,
      role: 'assistant',
      text: truncateText(rawText, MAX_MESSAGE_TEXT_CHARS),
      thinking: truncateText(thinking, MAX_THINKING_CHARS),
      toolCalls,
      error: errorText.length > 0 ? truncateText(errorText, MAX_ERROR_CHARS) : null,
      model: entry.model?.trim() || null,
      createdAt,
    };
  }

  const isErrorStep =
    (entry.status ?? '').toUpperCase() === 'ERROR' ||
    (entry.error !== undefined && entry.error.trim().length > 0);
  if (isErrorStep) {
    const errMessage = (entry.error ?? entry.content ?? '').trim();
    if (errMessage.length === 0) {
      return null;
    }
    return {
      stepIndex,
      role: 'system',
      text: '',
      thinking: '',
      toolCalls: [],
      error: truncateText(errMessage, MAX_ERROR_CHARS),
      model: null,
      createdAt,
    };
  }

  return null;
}

interface CachedAnnotationEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly annotation: DesktopConversationAnnotation;
}

/**
 * Strictly read-only, lock-free reader for Antigravity Desktop App history stored under
 * `~/.gemini/antigravity/`. NEVER opens Desktop SQLite in read-write mode and NEVER writes
 * to `~/.gemini/antigravity/`.
 */
export class AgyDesktopHistoryService {
  private readonly baseDir: string;
  private readonly dbPath: string;
  private readonly brainDir: string;
  private readonly annotationsDir: string;
  private readonly tempRootDir: string;
  private readonly directoryExists: (dirPath: string) => boolean;
  private readonly annotationCache = new Map<string, CachedAnnotationEntry>();
  private lastListCacheKey: string | null = null;
  private lastListCacheResult: ListDesktopSessionsResult | null = null;

  constructor(options: AgyDesktopHistoryServiceOptions = {}) {
    this.baseDir = options.baseDir ?? join(homedir(), '.gemini', 'antigravity');
    this.dbPath = join(this.baseDir, 'conversation_summaries.db');
    this.brainDir = join(this.baseDir, 'brain');
    this.annotationsDir = join(this.baseDir, 'annotations');
    this.tempRootDir = options.tempRootDir ?? tmpdir();
    this.directoryExists = options.directoryExists ?? defaultDirectoryExists;
  }

  private async readAnnotationFileAsync(
    conversationId: string,
  ): Promise<DesktopConversationAnnotation | null> {
    if (!isValidDesktopConversationId(conversationId)) {
      return null;
    }
    const filePath = join(this.annotationsDir, `${conversationId}.pbtxt`);
    try {
      const info = await lstat(filePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_ANNOTATION_BYTES) {
        this.annotationCache.delete(conversationId);
        return null;
      }
      const cached = this.annotationCache.get(conversationId);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached.annotation;
      }
      const raw = await readFile(filePath, 'utf8');
      const parsed = parseDesktopAnnotationPbtxt(raw);
      this.annotationCache.set(conversationId, {
        mtimeMs: info.mtimeMs,
        size: info.size,
        annotation: parsed,
      });
      return parsed;
    } catch {
      this.annotationCache.delete(conversationId);
      return null;
    }
  }

  private async loadAnnotationsMapAsync(): Promise<{
    readonly map: Map<string, DesktopConversationAnnotation>;
    readonly stamp: string;
  }> {
    let dirStat;
    try {
      dirStat = await stat(this.annotationsDir);
    } catch {
      this.annotationCache.clear();
      return { map: new Map(), stamp: 'none' };
    }
    if (!dirStat.isDirectory()) {
      this.annotationCache.clear();
      return { map: new Map(), stamp: 'none' };
    }

    let entries: string[];
    try {
      entries = await readdir(this.annotationsDir);
    } catch {
      return { map: new Map(), stamp: 'err' };
    }

    const seenIds = new Set<string>();
    const map = new Map<string, DesktopConversationAnnotation>();
    let maxMtime = dirStat.mtimeMs;
    let scanned = 0;

    for (const fileName of entries) {
      if (scanned >= MAX_ANNOTATION_FILES) break;
      if (!fileName.endsWith('.pbtxt')) continue;
      const conversationId = fileName.slice(0, -'.pbtxt'.length);
      if (!isValidDesktopConversationId(conversationId)) continue;
      scanned += 1;
      seenIds.add(conversationId);
      const parsed = await this.readAnnotationFileAsync(conversationId);
      if (parsed) {
        map.set(conversationId, parsed);
        const cached = this.annotationCache.get(conversationId);
        if (cached && cached.mtimeMs > maxMtime) {
          maxMtime = cached.mtimeMs;
        }
      }
    }

    for (const cachedId of Array.from(this.annotationCache.keys())) {
      if (!seenIds.has(cachedId)) {
        this.annotationCache.delete(cachedId);
      }
    }

    const stamp = `${dirStat.mtimeMs}:${scanned}:${maxMtime}`;
    return { map, stamp };
  }

  private async computeDbWalStamp(): Promise<string | null> {
    let dbStat;
    try {
      dbStat = await stat(this.dbPath);
    } catch {
      return null;
    }
    if (!dbStat.isFile()) {
      return null;
    }
    let walMtime = 0;
    let walSize = 0;
    try {
      const walStat = await stat(`${this.dbPath}-wal`);
      if (walStat.isFile()) {
        walMtime = walStat.mtimeMs;
        walSize = walStat.size;
      }
    } catch {
      // No active WAL file
    }
    return `${dbStat.mtimeMs}:${dbStat.size}:${walMtime}:${walSize}`;
  }

  /**
   * Executes a read-only SQLite callback against `conversation_summaries.db` using
   * `file:<path>?mode=ro` (WAL-aware, zero write mutations). If read-only direct open fails
   * (for example during an active Desktop checkpoint or restricted `-shm` creation), falls back
   * to querying an isolated read-only temp copy (with `-wal`/`-shm`) and cleans up immediately.
   */
  private async withReadOnlyDb<T>(operation: (db: DatabaseSync) => T): Promise<T | null> {
    const dbStamp = await this.computeDbWalStamp();
    if (dbStamp === null) {
      return null;
    }

    let primaryDb: DatabaseSync | null = null;
    try {
      primaryDb = new DatabaseSync(toReadOnlySqliteUri(this.dbPath), { readOnly: true });
      return operation(primaryDb);
    } catch {
      if (primaryDb !== null) {
        try {
          primaryDb.close();
        } catch {
          // Ignore close error on failed handle
        }
        primaryDb = null;
      }
    } finally {
      if (primaryDb !== null) {
        try {
          primaryDb.close();
        } catch {
          // Ignore close error
        }
      }
    }

    // Fallback: copy DB (+ optional WAL/SHM) to a private temporary directory and query there
    const snapshotDir = await mkdtemp(join(this.tempRootDir, 'spacefold-agy-hist-'));
    const snapshotDbPath = join(snapshotDir, 'conversation_summaries.db');
    let fallbackDb: DatabaseSync | null = null;
    try {
      await copyFile(this.dbPath, snapshotDbPath);
      const walSource = `${this.dbPath}-wal`;
      const shmSource = `${this.dbPath}-shm`;
      await copyFile(walSource, `${snapshotDbPath}-wal`).catch(() => undefined);
      await copyFile(shmSource, `${snapshotDbPath}-shm`).catch(() => undefined);
      fallbackDb = new DatabaseSync(snapshotDbPath, { readOnly: true });
      return operation(fallbackDb);
    } catch {
      return null;
    } finally {
      if (fallbackDb !== null) {
        try {
          fallbackDb.close();
        } catch {
          // Ignore close error
        }
      }
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private hasTable(db: DatabaseSync, tableName: string): boolean {
    try {
      const row = db
        .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1`)
        .get(tableName);
      return row !== undefined;
    } catch {
      return false;
    }
  }

  private getTableColumnNames(db: DatabaseSync, tableName: string): Set<string> {
    const names = new Set<string>();
    try {
      const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
      for (const raw of rows) {
        const parsed = TableInfoColumnSchema.safeParse(raw);
        if (parsed.success) {
          names.add(parsed.data.name.toLowerCase());
        }
      }
    } catch {
      // Ignore PRAGMA failure
    }
    return names;
  }

  private isConversationFtsArchived(db: DatabaseSync, conversationId: string): boolean {
    try {
      const raw = db
        .prepare(
          `SELECT MAX(archived) AS archived
           FROM conversations_fts
           WHERE conversation_id = ?`,
        )
        .get(conversationId);
      if (!raw) return false;
      const parsed = FtsArchivedSingleRowSchema.safeParse(raw);
      return parsed.success && isTruthyArchiveValue(parsed.data.archived);
    } catch {
      return false;
    }
  }

  private isCliOriginSource(source: string): boolean {
    const upper = source.trim().toUpperCase();
    return upper.length > 0 && upper.includes('CLI');
  }

  private matchesWorkspaceFilter(
    workspacePaths: readonly string[],
    workspaceName: string,
    workspaceFilter: string,
  ): boolean {
    const normalizedFilter = workspaceFilter.trim();
    if (normalizedFilter.length === 0) {
      return true;
    }
    if (normalizedFilter.startsWith('/')) {
      const target = resolve(normalizedFilter);
      return workspacePaths.some((p) => resolve(p) === target);
    }
    const lower = normalizedFilter.toLowerCase();
    if (workspaceName.toLowerCase() === lower) {
      return true;
    }
    return workspacePaths.some((p) => basename(p).toLowerCase() === lower);
  }

  async listSessions(options: ListDesktopSessionsOptions = {}): Promise<ListDesktopSessionsResult> {
    const limit = Math.min(
      MAX_LIST_LIMIT,
      Math.max(1, Math.trunc(options.limit ?? DEFAULT_LIST_LIMIT)),
    );
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const query = (options.q ?? '').trim();
    const workspace = (options.workspace ?? '').trim();
    const includeChildren = options.includeChildren === true;
    const includeArchived = options.includeArchived === true;

    const dbStamp = await this.computeDbWalStamp();
    if (dbStamp === null) {
      return { sessions: [], total: 0 };
    }

    const { map: annotations, stamp: annStamp } = await this.loadAnnotationsMapAsync();
    const cacheKey = JSON.stringify([
      dbStamp,
      annStamp,
      limit,
      offset,
      query,
      workspace,
      includeChildren,
      includeArchived,
    ]);
    if (this.lastListCacheKey === cacheKey && this.lastListCacheResult !== null) {
      return {
        sessions: this.lastListCacheResult.sessions.map((s) => ({
          ...s,
          workspacePaths: [...s.workspacePaths],
        })),
        total: this.lastListCacheResult.total,
      };
    }

    const queryLower = query.toLowerCase();
    const annArchivedIds: string[] = [];
    const annUnarchivedIds: string[] = [];
    const annPinnedIds: string[] = [];
    const annTitleMatchIds: string[] = [];
    for (const [id, ann] of annotations.entries()) {
      if (ann.archived) {
        annArchivedIds.push(id);
      } else {
        annUnarchivedIds.push(id);
      }
      if (ann.pinned) {
        annPinnedIds.push(id);
      }
      if (queryLower.length > 0 && ann.title && ann.title.toLowerCase().includes(queryLower)) {
        annTitleMatchIds.push(id);
      }
    }

    const result = await this.withReadOnlyDb((db) => {
      const cols = this.getTableColumnNames(db, 'conversation_summaries');
      const hasSource = cols.has('source');
      const hasKilled = cols.has('killed');
      const hasFts = this.hasTable(db, 'conversations_fts');

      const conditions: string[] = [];
      const params: Array<string | number> = [];

      if (!includeChildren) {
        conditions.push(`parent_conversation_id = ''`);
      }
      if (hasSource) {
        // Desktop's conversation_summaries.db also indexes CLI/Slack one-shot rows
        // (`CORTEX_TRAJECTORY_SOURCE_CLI`) which are not shown in Desktop UI and lack
        // desktop brain transcripts; exclude them so mobile matches Desktop sidebar 1:1.
        conditions.push(`UPPER(COALESCE(source, '')) NOT LIKE '%CLI%'`);
      }
      if (hasKilled) {
        conditions.push(`COALESCE(killed, 0) = 0`);
      }

      // SQL-level archive filtering (combining pbtxt annotations + conversations_fts)
      if (!includeArchived) {
        if (annArchivedIds.length > 0 && annArchivedIds.length <= SQLITE_IN_CHUNK_LIMIT) {
          const placeholders = annArchivedIds.map(() => '?').join(',');
          conditions.push(`conversation_id NOT IN (${placeholders})`);
          params.push(...annArchivedIds);
        }
        if (hasFts) {
          if (annUnarchivedIds.length > 0 && annUnarchivedIds.length <= SQLITE_IN_CHUNK_LIMIT) {
            const placeholders = annUnarchivedIds.map(() => '?').join(',');
            conditions.push(
              `(conversation_id IN (${placeholders}) OR NOT EXISTS (SELECT 1 FROM conversations_fts f WHERE f.conversation_id = conversation_summaries.conversation_id AND f.archived IN (1, '1', 'true')))`,
            );
            params.push(...annUnarchivedIds);
          } else if (annUnarchivedIds.length === 0) {
            conditions.push(
              `NOT EXISTS (SELECT 1 FROM conversations_fts f WHERE f.conversation_id = conversation_summaries.conversation_id AND f.archived IN (1, '1', 'true'))`,
            );
          }
        }
      }

      // SQL-level search filtering with escaped LIKE wildcards + annotation title overrides
      if (queryLower.length > 0) {
        const likeArg = `%${escapeSqlLikePattern(queryLower)}%`;
        const qClauses = [
          `LOWER(COALESCE(title, '')) LIKE ? ESCAPE '\\'`,
          `LOWER(COALESCE(preview, '')) LIKE ? ESCAPE '\\'`,
          `LOWER(COALESCE(workspace_uris, '')) LIKE ? ESCAPE '\\'`,
        ];
        params.push(likeArg, likeArg, likeArg);
        if (annTitleMatchIds.length > 0 && annTitleMatchIds.length <= SQLITE_IN_CHUNK_LIMIT) {
          const placeholders = annTitleMatchIds.map(() => '?').join(',');
          qClauses.push(`conversation_id IN (${placeholders})`);
          params.push(...annTitleMatchIds);
        }
        conditions.push(`(${qClauses.join(' OR ')})`);
      }

      // SQL-level workspace narrowing (verified precisely after JSON/URI decoding below)
      if (workspace.length > 0) {
        if (workspace.startsWith('/')) {
          const resolvedWs = resolve(workspace);
          const fileUri = pathToFileURL(resolvedWs).href;
          conditions.push(
            `(workspace_uris LIKE ? ESCAPE '\\' OR workspace_uris LIKE ? ESCAPE '\\')`,
          );
          params.push(
            `%${escapeSqlLikePattern(fileUri)}%`,
            `%${escapeSqlLikePattern(resolvedWs)}%`,
          );
        } else {
          const wsLike = `%${escapeSqlLikePattern(workspace.toLowerCase())}%`;
          conditions.push(`LOWER(COALESCE(workspace_uris, '')) LIKE ? ESCAPE '\\'`);
          params.push(wsLike);
        }
      }

      const selectSource = hasSource ? 'source' : `'' AS source`;
      const selectFtsArchived = hasFts
        ? `EXISTS (SELECT 1 FROM conversations_fts f WHERE f.conversation_id = conversation_summaries.conversation_id AND f.archived IN (1, '1', 'true')) AS fts_archived`
        : `0 AS fts_archived`;
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const pinnedOrderParams: string[] = [];
      const runningOrderExpr = `CASE WHEN UPPER(TRIM(COALESCE(status, ''))) LIKE '%RUNNING%' OR UPPER(TRIM(COALESCE(status, ''))) IN ('ACTIVE', 'IN_PROGRESS') THEN 1 ELSE 0 END`;
      const orderByTerms: string[] = [`${runningOrderExpr} DESC`];
      if (annPinnedIds.length > 0 && annPinnedIds.length <= SQLITE_IN_CHUNK_LIMIT) {
        orderByTerms.push(
          `CASE WHEN conversation_id IN (${annPinnedIds.map(() => '?').join(',')}) THEN 1 ELSE 0 END DESC`,
        );
        pinnedOrderParams.push(...annPinnedIds);
      }
      orderByTerms.push(`last_modified_time DESC`);
      const orderByClause = orderByTerms.join(', ');

      // Fast path: when all annotation sets fit in SQL parameters and no workspace/post-filter
      // ambiguity exists, run exact COUNT + LIMIT/OFFSET directly in SQL.
      const canPaginateInSql =
        workspace.length === 0 &&
        annArchivedIds.length <= SQLITE_IN_CHUNK_LIMIT &&
        annUnarchivedIds.length <= SQLITE_IN_CHUNK_LIMIT &&
        annPinnedIds.length <= SQLITE_IN_CHUNK_LIMIT &&
        annTitleMatchIds.length <= SQLITE_IN_CHUNK_LIMIT &&
        queryLower.length === 0;

      if (canPaginateInSql) {
        const countRaw = db
          .prepare(`SELECT COUNT(*) AS cnt FROM conversation_summaries ${whereClause}`)
          .get(...params);
        const parsedCount = CountRowSchema.safeParse(countRaw);
        const sqlTotal = parsedCount.success ? parsedCount.data.cnt : 0;

        const rowsRaw = db
          .prepare(
            `SELECT conversation_id, title, preview, step_count, last_modified_time,
                    workspace_uris, status, ${selectSource}, parent_conversation_id, ${selectFtsArchived}
             FROM conversation_summaries
             ${whereClause}
             ORDER BY ${orderByClause}
             LIMIT ? OFFSET ?`,
          )
          .all(...params, ...pinnedOrderParams, limit, offset);

        const sessions: AgyDesktopSessionSummary[] = [];
        for (const rawRow of rowsRaw) {
          const parsedRow = ConversationSummaryRowSchema.safeParse(rawRow);
          if (!parsedRow.success) continue;
          const row = parsedRow.data;
          if (!isValidDesktopConversationId(row.conversation_id)) continue;
          if (this.isCliOriginSource(row.source)) continue;
          const ann = annotations.get(row.conversation_id);
          const ftsArchived = isTruthyArchiveValue(row.fts_archived);
          const archived = ann ? ann.archived : ftsArchived;
          const pinned = ann?.pinned ?? false;
          const isRunning = isDesktopStatusRunning(row.status);
          const workspacePaths = parseWorkspaceUris(row.workspace_uris);
          const workspaceName = deriveWorkspaceName(workspacePaths);
          const title =
            ann?.title?.trim() || row.title.trim() || row.preview.trim() || '未命名桌面会话';
          sessions.push({
            conversationId: row.conversation_id,
            title: truncateText(title, 200),
            preview: truncateText(row.preview.trim(), 240),
            stepCount: row.step_count,
            lastModifiedAt: parseTimestampMs(row.last_modified_time),
            workspacePaths,
            workspaceName,
            status: row.status,
            pinned,
            archived,
            isRunning,
            readOnly: true,
          });
        }
        return { sessions, total: sqlTotal };
      }

      const rowsRaw = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time,
                  workspace_uris, status, ${selectSource}, parent_conversation_id, ${selectFtsArchived}
           FROM conversation_summaries
           ${whereClause}
           ORDER BY ${orderByClause}`,
        )
        .all(...params, ...pinnedOrderParams);

      const sessions: AgyDesktopSessionSummary[] = [];
      for (const rawRow of rowsRaw) {
        const parsedRow = ConversationSummaryRowSchema.safeParse(rawRow);
        if (!parsedRow.success) continue;
        const row = parsedRow.data;
        if (!isValidDesktopConversationId(row.conversation_id)) continue;
        if (this.isCliOriginSource(row.source)) continue;
        const ann = annotations.get(row.conversation_id);
        const ftsArchived = isTruthyArchiveValue(row.fts_archived);
        const archived = ann ? ann.archived : ftsArchived;
        if (archived && !includeArchived) {
          continue;
        }
        const pinned = ann?.pinned ?? false;
        const isRunning = isDesktopStatusRunning(row.status);
        const workspacePaths = parseWorkspaceUris(row.workspace_uris);
        const workspaceName = deriveWorkspaceName(workspacePaths);
        if (workspace.length > 0 && !this.matchesWorkspaceFilter(workspacePaths, workspaceName, workspace)) {
          continue;
        }
        const title =
          ann?.title?.trim() || row.title.trim() || row.preview.trim() || '未命名桌面会话';
        const preview = row.preview.trim();

        if (queryLower.length > 0) {
          const haystack = `${title}\n${preview}\n${workspaceName}\n${row.workspace_uris}`.toLowerCase();
          if (!haystack.includes(queryLower)) {
            continue;
          }
        }

        sessions.push({
          conversationId: row.conversation_id,
          title: truncateText(title, 200),
          preview: truncateText(preview, 240),
          stepCount: row.step_count,
          lastModifiedAt: parseTimestampMs(row.last_modified_time),
          workspacePaths,
          workspaceName,
          status: row.status,
          pinned,
          archived,
          isRunning,
          readOnly: true,
        });
      }

      // Deterministic priority: Running first -> Pinned second -> Most recently modified
      sessions.sort((a, b) => {
        if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.lastModifiedAt - a.lastModifiedAt;
      });

      const total = sessions.length;
      return {
        sessions: sessions.slice(offset, offset + limit),
        total,
      };
    });

    const finalResult = result ?? { sessions: [], total: 0 };
    this.lastListCacheKey = cacheKey;
    this.lastListCacheResult = finalResult;
    return finalResult;
  }

  async getSessionSummary(conversationId: string): Promise<AgyDesktopSessionSummary | null> {
    if (!isValidDesktopConversationId(conversationId)) {
      return null;
    }
    const ann = await this.readAnnotationFileAsync(conversationId);
    const found = await this.withReadOnlyDb((db) => {
      const rawRow = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time,
                  workspace_uris, status, parent_conversation_id
           FROM conversation_summaries
           WHERE conversation_id = ?
           LIMIT 1`,
        )
        .get(conversationId);
      if (!rawRow) return null;
      const parsed = ConversationSummaryRowSchema.safeParse(rawRow);
      if (!parsed.success) return null;
      const row = parsed.data;
      const workspacePaths = parseWorkspaceUris(row.workspace_uris);
      const title =
        ann?.title?.trim() || row.title.trim() || row.preview.trim() || '未命名桌面会话';
      const archived = ann ? ann.archived : this.isConversationFtsArchived(db, conversationId);
      return {
        conversationId: row.conversation_id,
        title: truncateText(title, 200),
        preview: truncateText(row.preview.trim(), 240),
        stepCount: row.step_count,
        lastModifiedAt: parseTimestampMs(row.last_modified_time),
        workspacePaths,
        workspaceName: deriveWorkspaceName(workspacePaths),
        status: row.status,
        pinned: ann?.pinned ?? false,
        archived,
        isRunning: isDesktopStatusRunning(row.status),
        readOnly: true as const,
      };
    });
    return found ?? null;
  }

  async listRecentWorkspaces(limit: number = 12): Promise<AgyWorkspaceOption[]> {
    const safeLimit = Math.min(30, Math.max(1, Math.trunc(limit)));
    const rows = await this.withReadOnlyDb((db) => {
      const cols = this.getTableColumnNames(db, 'conversation_summaries');
      const sourceGuard = cols.has('source')
        ? `AND UPPER(COALESCE(source, '')) NOT LIKE '%CLI%'`
        : '';
      return db
        .prepare(
          `SELECT workspace_uris
           FROM conversation_summaries
           WHERE parent_conversation_id = ''
             AND workspace_uris != '[]'
             AND workspace_uris != ''
             ${sourceGuard}
           ORDER BY last_modified_time DESC
           LIMIT 80`,
        )
        .all();
    });

    if (!rows) {
      return [];
    }

    const seen = new Set<string>();
    const workspaces: AgyWorkspaceOption[] = [];
    for (const raw of rows) {
      const parsed = WorkspaceUriRowSchema.safeParse(raw);
      if (!parsed.success) continue;
      for (const dirPath of parseWorkspaceUris(parsed.data.workspace_uris)) {
        const normalized = resolve(dirPath);
        if (seen.has(normalized)) continue;
        if (!this.directoryExists(normalized)) continue;
        seen.add(normalized);
        workspaces.push({
          path: normalized,
          name: basename(normalized) || normalized,
          source: 'desktop',
        });
        if (workspaces.length >= safeLimit) {
          return workspaces;
        }
      }
    }

    return workspaces;
  }

  private async resolveContainedTranscriptPath(
    conversationId: string,
  ): Promise<
    | { readonly ok: true; readonly filePath: string }
    | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string }
  > {
    if (!isValidDesktopConversationId(conversationId)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_conversation_id',
        message: '桌面会话 ID 必须为合法 UUID',
      };
    }

    let realBrainRoot: string;
    try {
      realBrainRoot = await realpath(this.brainDir);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '未找到 Antigravity 桌面会话记录目录',
      };
    }

    const candidatePath = join(
      realBrainRoot,
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );

    let realTranscriptPath: string;
    try {
      realTranscriptPath = await realpath(candidatePath);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '未找到该桌面会话的对话记录文件',
      };
    }

    const normalizedRoot = realBrainRoot.endsWith(sep) ? realBrainRoot : `${realBrainRoot}${sep}`;
    if (!realTranscriptPath.startsWith(normalizedRoot)) {
      return {
        ok: false,
        status: 403,
        error: 'path_traversal_rejected',
        message: '会话文件路径超出允许目录范围',
      };
    }

    try {
      const fileStat = await stat(realTranscriptPath);
      if (!fileStat.isFile()) {
        return {
          ok: false,
          status: 404,
          error: 'not_found',
          message: '对话记录路径不是常规文件',
        };
      }
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '无法读取对话记录文件',
      };
    }

    return { ok: true, filePath: realTranscriptPath };
  }

  /**
   * Streams `transcript.jsonl` line-by-line with O(limit) memory usage so even 30MB+
   * desktop transcripts paginate cleanly without ever loading the whole file into RAM.
   */
  async getSessionMessages(
    conversationId: string,
    options: { readonly limit?: number; readonly beforeStep?: number } = {},
  ): Promise<GetDesktopMessagesResult> {
    const resolved = await this.resolveContainedTranscriptPath(conversationId);
    if (!resolved.ok) {
      return resolved;
    }

    const limit = Math.min(
      MAX_MESSAGES_LIMIT,
      Math.max(1, Math.trunc(options.limit ?? DEFAULT_MESSAGES_LIMIT)),
    );
    const beforeStep =
      options.beforeStep !== undefined && Number.isInteger(options.beforeStep) && options.beforeStep >= 0
        ? options.beforeStep
        : undefined;

    const summary = await this.getSessionSummary(conversationId);

    const windowBuffer: AgyDesktopMessage[] = [];
    let hasMore = false;
    let lineIndex = 0;

    const stream = createReadStream(resolved.filePath, {
      encoding: 'utf8',
      highWaterMark: 64 * 1024,
    });
    const rl = createInterface({
      input: stream,
      crlfDelay: Infinity,
    });

    try {
      for await (const rawLine of rl) {
        const currentIndex = lineIndex;
        lineIndex += 1;
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) continue;

        const mapped = mapTranscriptStepToMessage(trimmed, currentIndex);
        if (!mapped) continue;

        if (beforeStep !== undefined && mapped.stepIndex >= beforeStep) {
          break;
        }

        windowBuffer.push(mapped);
        if (windowBuffer.length > limit + 1) {
          windowBuffer.shift();
          hasMore = true;
        }
      }
    } catch {
      return {
        ok: false,
        status: 500,
        error: 'transcript_read_failed',
        message: '流式读取桌面会话记录失败',
      };
    } finally {
      rl.close();
      if (!stream.destroyed) {
        stream.destroy();
      }
    }

    if (windowBuffer.length > limit) {
      windowBuffer.shift();
      hasMore = true;
    }

    const firstMessage = windowBuffer[0];
    const nextBeforeStep = hasMore && firstMessage !== undefined ? firstMessage.stepIndex : null;

    return {
      ok: true,
      page: {
        conversationId,
        title: summary?.title ?? '桌面会话记录',
        workspacePaths: summary?.workspacePaths ?? [],
        workspaceName: summary?.workspaceName ?? '',
        stepCount: summary?.stepCount ?? lineIndex,
        messages: windowBuffer,
        hasMore,
        nextBeforeStep,
      },
    };
  }

  /**
   * Builds a bounded context summary (strictly <= MAX_AGY_FORK_CONTEXT_CHARS = 6000 chars)
   * from a read-only desktop conversation for cleanly forking into a fresh interactive ACP session.
   */
  async buildForkContext(conversationId: string): Promise<BuildDesktopForkContextResult> {
    if (!isValidDesktopConversationId(conversationId)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_conversation_id',
        message: '桌面会话 ID 必须为合法 UUID',
      };
    }

    const summary = await this.getSessionSummary(conversationId);
    const messagesResult = await this.getSessionMessages(conversationId, { limit: 24 });

    if (!messagesResult.ok && (messagesResult.status === 403 || !summary)) {
      return messagesResult;
    }

    const title = summary?.title ?? (messagesResult.ok ? messagesResult.page.title : '桌面会话');
    const workspacePaths = summary?.workspacePaths ?? (messagesResult.ok ? messagesResult.page.workspacePaths : []);
    const workspacePath =
      workspacePaths.find((candidate) => this.directoryExists(candidate)) ??
      workspacePaths[0] ??
      null;

    const headerLines = [
      `[桌面会话续聊上下文]`,
      `原会话标题：${title}`,
      ...(workspacePath ? [`工作区：${workspacePath}`] : []),
      '',
      '最近对话摘录（按时间从早到晚）：',
    ];
    const header = `${headerLines.join('\n')}\n`;

    const messages = messagesResult.ok ? messagesResult.page.messages : [];
    const formattedEntries: string[] = [];
    for (const msg of messages) {
      const roleLabel =
        msg.role === 'user' ? '用户' : msg.role === 'assistant' ? '助手' : '系统';
      const parts: string[] = [];
      if (msg.text.trim().length > 0) {
        parts.push(truncateText(msg.text.trim(), 900));
      }
      if (msg.toolCalls.length > 0) {
        const tools = msg.toolCalls
          .slice(0, 4)
          .map((t) => (t.summary.length > 0 ? `${t.name}(${truncateText(t.summary, 80)})` : t.name))
          .join(', ');
        parts.push(`[工具: ${tools}]`);
      }
      if (msg.error) {
        parts.push(`[错误: ${truncateText(msg.error, 200)}]`);
      }
      if (parts.length > 0) {
        formattedEntries.push(`${roleLabel}: ${parts.join(' ')}`);
      }
    }

    // Prefer the most recent turns when fitting inside MAX_AGY_FORK_CONTEXT_CHARS
    const budget = Math.max(0, MAX_AGY_FORK_CONTEXT_CHARS - header.length);
    const selectedFromEnd: string[] = [];
    let usedChars = 0;

    for (let i = formattedEntries.length - 1; i >= 0; i -= 1) {
      const entry = formattedEntries[i];
      if (entry === undefined) continue;
      const separatorLen = selectedFromEnd.length > 0 ? 2 : 0;
      if (usedChars + separatorLen + entry.length <= budget) {
        selectedFromEnd.push(entry);
        usedChars += separatorLen + entry.length;
      } else if (selectedFromEnd.length === 0 && budget > 16) {
        selectedFromEnd.push(truncateText(entry, budget));
        usedChars = budget;
        break;
      } else {
        break;
      }
    }

    selectedFromEnd.reverse();
    const body =
      selectedFromEnd.length > 0
        ? selectedFromEnd.join('\n\n')
        : summary?.preview
          ? truncateText(summary.preview, budget)
          : '（无可用历史正文）';

    const combined = truncateText(`${header}${body}`, MAX_AGY_FORK_CONTEXT_CHARS);

    return {
      ok: true,
      conversationId,
      title,
      workspacePath,
      contextSummary: combined,
    };
  }
}
