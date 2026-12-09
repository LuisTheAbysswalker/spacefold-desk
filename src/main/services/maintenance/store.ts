import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  ALL_SYNC_DAYS_OF_WEEK,
  DEFAULT_SYNC_DAYS_OF_WEEK,
  MaintenanceAiRunnerSchema,
  MaintenanceCategorySchema,
  MaintenanceCreateItemInputSchema,
  MaintenanceCreateProjectInputSchema,
  MaintenanceDeepAuditLensSchema,
  MaintenanceEffortSchema,
  MaintenanceItemStatusSchema,
  MaintenancePatchItemInputSchema,
  MaintenancePrioritySchema,
  MaintenanceResolutionHintSchema,
  MaintenanceSourceKindSchema,
  MaintenanceStandupFormatSchema,
  MaintenanceSyncActivityEventSchema,
  MaintenanceSyncModeSchema,
  MaintenanceSyncRunStatusSchema,
  MaintenanceSyncStatusSchema,
  MaintenanceTrackerTypeSchema,
  MaintenanceUpdateProjectInputSchema,
  type MaintenanceBoardSnapshot,
  type MaintenanceCarryoverInput,
  type MaintenanceCategory,
  type MaintenanceCreateItemInput,
  type MaintenanceCreateProjectInput,
  type MaintenanceDeepAuditLens,
  type MaintenanceEffort,
  type MaintenanceItem,
  type MaintenanceItemStatus,
  type MaintenanceMobileSnapshot,
  type MaintenancePatchItemInput,
  type MaintenancePriority,
  type MaintenanceProject,
  type MaintenanceReorderTodayInput,
  type MaintenanceResolutionHint,
  type MaintenanceSourceKind,
  type MaintenanceStandupFormat,
  type MaintenanceStandupInput,
  type MaintenanceSyncActivityEvent,
  type MaintenanceSyncMode,
  type MaintenanceSyncRun,
  type MaintenanceSyncRunStatus,
  type MaintenanceSyncStatus,
  type MaintenanceTrackerType,
  type MaintenanceUpdateProjectInput,
  type ProjectSummary,
} from '../../../shared/maintenance-types';

export const MAINTENANCE_DB_FILENAME = 'maintenance-board.sqlite';
export const MAX_SYNC_RUNS_PER_PROJECT = 200;

export function defaultMaintenanceDbPath(userDataPath: string): string {
  return join(userDataPath, MAINTENANCE_DB_FILENAME);
}

export function getLocalTodayDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function computeItemFingerprint(title: string, files: readonly string[] = []): string {
  const normalizedTitle = title.trim().toLowerCase().replace(/\s+/g, ' ');
  const normalizedFiles = Array.from(
    new Set(files.map((f) => f.trim().replace(/\\/g, '/')).filter((f) => f.length > 0)),
  ).sort();
  const hash = createHash('sha256');
  hash.update(normalizedTitle);
  hash.update('\0');
  hash.update(normalizedFiles.join('\n'));
  return `fp_${hash.digest('hex').slice(0, 16)}`;
}

function slugifyName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base.length > 0 && /^[a-z0-9]/.test(base) ? base : `proj-${randomUUID().slice(0, 8)}`;
}

function parseStringArrayJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const checked = z.array(z.string()).safeParse(parsed);
    return checked.success ? checked.data : [];
  } catch {
    return [];
  }
}

const ProjectRowSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  repo_path: z.string(),
  default_branch: z.string(),
  tracker_type: MaintenanceTrackerTypeSchema,
  tracker_team_key: z.string().nullable(),
  ai_runner: MaintenanceAiRunnerSchema,
  ai_model: z.string().nullable(),
  review_focus: z.string().nullable(),
  sync_enabled: z.number(),
  sync_cron_time: z.string(),
  sync_cron_times_json: z.string().nullable().optional(),
  sync_weekdays_only: z.number(),
  sync_days_of_week_json: z.string().nullable().optional(),
  last_synced_at: z.string().nullable(),
  last_synced_commit: z.string().nullable(),
  last_sync_status: MaintenanceSyncStatusSchema,
  last_sync_error: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const ProjectSummaryRowSchema = ProjectRowSchema.extend({
  backlog_count: z.number().int().nonnegative(),
  today_count: z.number().int().nonnegative(),
  today_done_count: z.number().int().nonnegative(),
  suspected_fixed_count: z.number().int().nonnegative(),
  p0_open_count: z.number().int().nonnegative(),
});

const ItemRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  fingerprint: z.string(),
  title: z.string(),
  summary: z.string(),
  standup_line: z.string(),
  category: MaintenanceCategorySchema,
  priority: MaintenancePrioritySchema,
  effort: MaintenanceEffortSchema,
  status: MaintenanceItemStatusSchema,
  resolution_hint: MaintenanceResolutionHintSchema,
  resolution_commit: z.string().nullable(),
  resolution_note: z.string().nullable(),
  dismissed_resolution_commit: z.string().nullable().optional(),
  dismissed_at_head: z.string().nullable().optional(),
  today_date: z.string().nullable(),
  today_order: z.number().int(),
  files_json: z.string(),
  tags_json: z.string(),
  external_issue_key: z.string().nullable(),
  external_issue_url: z.string().nullable(),
  conflict_note: z.string().nullable(),
  pr_url: z.string().nullable(),
  source_kind: MaintenanceSourceKindSchema,
  notes: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  completed_at: z.string().nullable(),
});

const SyncRunRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  mode: MaintenanceSyncModeSchema,
  status: MaintenanceSyncRunStatusSchema,
  from_commit: z.string().nullable(),
  to_commit: z.string().nullable(),
  commits_scanned: z.number().int().nonnegative(),
  items_added: z.number().int().nonnegative(),
  items_suspected_fixed: z.number().int().nonnegative(),
  conflicts_found: z.number().int().nonnegative(),
  warnings_json: z.string(),
  error_message: z.string().nullable(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
  audit_lens: z.string().nullable().optional(),
  focus_override: z.string().nullable().optional(),
  parent_run_id: z.string().nullable().optional(),
  round_number: z.number().int().nullable().optional(),
  ai_runner: z.string().nullable().optional(),
  ai_model: z.string().nullable().optional(),
  agent_session_id: z.string().nullable().optional(),
  added_item_ids_json: z.string().nullable().optional(),
  activity_log_json: z.string().nullable().optional(),
});

const MaxOrderRowSchema = z.object({
  max_order: z.number().nullable(),
});

const RawImportItemSchema = z.object({
  title: z.string().trim().min(1).max(240),
  summary: z.string().max(4000).optional(),
  description: z.string().max(4000).optional(),
  standupLine: z.string().max(500).optional(),
  standup: z.string().max(500).optional(),
  category: z.string().optional(),
  priority: z.string().optional(),
  effort: z.string().optional(),
  status: z.string().optional(),
  files: z.union([z.array(z.string()), z.string()]).optional(),
  tags: z.array(z.string()).optional(),
  fingerprint: z.string().trim().min(1).max(128).optional(),
  externalIssueKey: z.string().trim().max(64).nullable().optional(),
  externalIssueUrl: z.string().trim().max(2048).nullable().optional(),
  // Optional backward-compatible fields normalized into generic externalIssue* fields
  linearIssueKey: z.string().trim().max(64).nullable().optional(),
  linearIssueUrl: z.string().trim().max(2048).nullable().optional(),
  linearUrl: z.string().trim().max(2048).nullable().optional(),
  prUrl: z.string().trim().max(2048).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  sourceKind: z.string().optional(),
});

const RawImportEnvelopeSchema = z.union([
  z.array(RawImportItemSchema),
  z.object({
    items: z.array(RawImportItemSchema),
    trackerType: MaintenanceTrackerTypeSchema.optional(),
    trackerTeamKey: z.string().trim().max(32).nullable().optional(),
    linearTeamKey: z.string().trim().max(32).nullable().optional(),
    project: z
      .object({
        trackerType: MaintenanceTrackerTypeSchema.optional(),
        trackerTeamKey: z.string().trim().max(32).nullable().optional(),
        linearTeamKey: z.string().trim().max(32).nullable().optional(),
      })
      .optional(),
  }),
]);

export interface SyncedFindingCandidate {
  readonly title: string;
  readonly summary: string;
  readonly standupLine?: string;
  readonly category: MaintenanceCategory;
  readonly priority: MaintenancePriority;
  readonly effort: MaintenanceEffort;
  readonly files: readonly string[];
  readonly tags: readonly string[];
  readonly fingerprint?: string;
  readonly sourceKind: MaintenanceSourceKind;
}

export interface UpsertSyncedFindingsResult {
  readonly addedItems: MaintenanceItem[];
  readonly updatedCount: number;
  readonly skippedCount: number;
}

export interface CreateSyncRunInput {
  readonly projectId: string;
  readonly mode: MaintenanceSyncMode;
  readonly fromCommit: string | null;
  readonly startedAt?: string;
  readonly auditLens?: MaintenanceDeepAuditLens | null;
  readonly focusOverride?: string | null;
  readonly parentRunId?: string | null;
  readonly roundNumber?: number;
  readonly aiRunner?: string | null;
  readonly aiModel?: string | null;
}

export interface FinishSyncRunInput {
  readonly runId: string;
  readonly status: MaintenanceSyncRunStatus;
  readonly toCommit: string | null;
  readonly commitsScanned: number;
  readonly itemsAdded: number;
  readonly itemsSuspectedFixed: number;
  readonly conflictsFound: number;
  readonly warnings: readonly string[];
  readonly errorMessage: string | null;
  readonly agentSessionId?: string | null;
  readonly addedItemIds?: readonly string[];
  readonly activityLog?: readonly MaintenanceSyncActivityEvent[];
}

export interface ProjectSyncStatePatch {
  readonly status: MaintenanceSyncStatus;
  readonly error?: string | null;
  readonly lastSyncedAt?: string | null;
  readonly lastSyncedCommit?: string | null;
}

export interface CompleteSyncRunInput {
  readonly projectId: string;
  readonly projectSyncState: ProjectSyncStatePatch;
  readonly syncRun: FinishSyncRunInput;
  readonly maxRunsPerProject?: number;
}

const CRON_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function parseSyncCronTimes(
  jsonRaw: string | null | undefined,
  fallbackSingle: string,
): string[] {
  if (typeof jsonRaw === 'string' && jsonRaw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(jsonRaw);
      if (Array.isArray(parsed)) {
        const valid = parsed
          .filter((entry): entry is string => typeof entry === 'string' && CRON_TIME_RE.test(entry.trim()))
          .map((entry) => entry.trim());
        const uniqueSorted = Array.from(new Set(valid)).sort().slice(0, 12);
        if (uniqueSorted.length > 0) {
          return uniqueSorted;
        }
      }
    } catch {
      // Fallback to legacy single column below
    }
  }
  const cleanFallback = fallbackSingle.trim();
  return [CRON_TIME_RE.test(cleanFallback) ? cleanFallback : '08:30'];
}

function resolveCronTimesInput(
  syncCronTimes: readonly string[] | undefined,
  syncCronTime: string | undefined,
  fallback: readonly string[],
): string[] {
  if (syncCronTimes && syncCronTimes.length > 0) {
    return Array.from(new Set(syncCronTimes)).sort().slice(0, 12);
  }
  if (syncCronTime) {
    return [syncCronTime];
  }
  return fallback.length > 0 ? [...fallback] : ['08:30'];
}

function isExactMonToFri(days: readonly number[]): boolean {
  return (
    days.length === 5 &&
    days[0] === 1 &&
    days[1] === 2 &&
    days[2] === 3 &&
    days[3] === 4 &&
    days[4] === 5
  );
}

function parseSyncDaysOfWeek(
  jsonRaw: string | null | undefined,
  legacyWeekdaysOnly: boolean,
): number[] {
  if (typeof jsonRaw === 'string' && jsonRaw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(jsonRaw);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter(
          (d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6,
        );
        const uniqueSorted = Array.from(new Set(valid)).sort((a, b) => a - b);
        if (uniqueSorted.length > 0) {
          return uniqueSorted;
        }
      }
    } catch {
      // Fallback to legacy boolean column below
    }
  }
  return legacyWeekdaysOnly ? [...DEFAULT_SYNC_DAYS_OF_WEEK] : [...ALL_SYNC_DAYS_OF_WEEK];
}

function resolveSyncDaysInput(
  syncDaysOfWeek: readonly number[] | undefined,
  syncWeekdaysOnly: boolean | undefined,
  fallback: readonly number[],
): number[] {
  if (syncDaysOfWeek && syncDaysOfWeek.length > 0) {
    return Array.from(new Set(syncDaysOfWeek)).sort((a, b) => a - b);
  }
  if (syncWeekdaysOnly !== undefined) {
    return syncWeekdaysOnly ? [...DEFAULT_SYNC_DAYS_OF_WEEK] : [...ALL_SYNC_DAYS_OF_WEEK];
  }
  return fallback.length > 0 ? [...fallback] : [...DEFAULT_SYNC_DAYS_OF_WEEK];
}

function rowToProject(row: z.infer<typeof ProjectRowSchema>): MaintenanceProject {
  const syncCronTimes = parseSyncCronTimes(row.sync_cron_times_json, row.sync_cron_time);
  const syncDaysOfWeek = parseSyncDaysOfWeek(row.sync_days_of_week_json, row.sync_weekdays_only !== 0);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    repoPath: row.repo_path,
    defaultBranch: row.default_branch,
    trackerType: row.tracker_type,
    trackerTeamKey: row.tracker_team_key,
    aiRunner: row.ai_runner,
    aiModel: row.ai_model,
    reviewFocus: row.review_focus,
    syncEnabled: row.sync_enabled !== 0,
    syncCronTime: syncCronTimes[0] ?? '08:30',
    syncCronTimes,
    syncWeekdaysOnly: isExactMonToFri(syncDaysOfWeek),
    syncDaysOfWeek,
    lastSyncedAt: row.last_synced_at,
    lastSyncedCommit: row.last_synced_commit,
    lastSyncStatus: row.last_sync_status,
    lastSyncError: row.last_sync_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToProjectSummary(row: z.infer<typeof ProjectSummaryRowSchema>): ProjectSummary {
  const syncCronTimes = parseSyncCronTimes(row.sync_cron_times_json, row.sync_cron_time);
  const syncDaysOfWeek = parseSyncDaysOfWeek(row.sync_days_of_week_json, row.sync_weekdays_only !== 0);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    repoPath: row.repo_path,
    defaultBranch: row.default_branch,
    trackerType: row.tracker_type,
    trackerTeamKey: row.tracker_team_key,
    aiRunner: row.ai_runner,
    aiModel: row.ai_model,
    reviewFocus: row.review_focus,
    syncEnabled: row.sync_enabled !== 0,
    syncCronTime: syncCronTimes[0] ?? '08:30',
    syncCronTimes,
    syncWeekdaysOnly: isExactMonToFri(syncDaysOfWeek),
    syncDaysOfWeek,
    lastSyncedAt: row.last_synced_at,
    lastSyncedCommit: row.last_synced_commit,
    lastSyncStatus: row.last_sync_status,
    lastSyncError: row.last_sync_error,
    backlogCount: row.backlog_count,
    todayCount: row.today_count,
    todayDoneCount: row.today_done_count,
    suspectedFixedCount: row.suspected_fixed_count,
    p0OpenCount: row.p0_open_count,
  };
}

function rowToItem(row: z.infer<typeof ItemRowSchema>): MaintenanceItem {
  return {
    id: row.id,
    projectId: row.project_id,
    fingerprint: row.fingerprint,
    title: row.title,
    summary: row.summary,
    standupLine: row.standup_line,
    category: row.category,
    priority: row.priority,
    effort: row.effort,
    status: row.status,
    resolutionHint: row.resolution_hint,
    resolutionCommit: row.resolution_commit,
    resolutionNote: row.resolution_note,
    todayDate: row.today_date,
    todayOrder: row.today_order,
    files: parseStringArrayJson(row.files_json),
    tags: parseStringArrayJson(row.tags_json),
    externalIssueKey: row.external_issue_key,
    externalIssueUrl: row.external_issue_url,
    conflictNote: row.conflict_note,
    prUrl: row.pr_url,
    sourceKind: row.source_kind,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function parseActivityLogJson(raw: string | null | undefined): MaintenanceSyncActivityEvent[] {
  if (!raw || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: MaintenanceSyncActivityEvent[] = [];
    for (const entry of parsed.slice(0, 100)) {
      const check = MaintenanceSyncActivityEventSchema.safeParse(entry);
      if (check.success) {
        out.push(check.data);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function rowToSyncRun(row: z.infer<typeof SyncRunRowSchema>): MaintenanceSyncRun {
  const lensCheck = row.audit_lens ? MaintenanceDeepAuditLensSchema.safeParse(row.audit_lens) : null;
  const runnerCheck = row.ai_runner ? MaintenanceAiRunnerSchema.safeParse(row.ai_runner) : null;
  return {
    id: row.id,
    projectId: row.project_id,
    mode: row.mode,
    status: row.status,
    fromCommit: row.from_commit,
    toCommit: row.to_commit,
    commitsScanned: row.commits_scanned,
    itemsAdded: row.items_added,
    itemsSuspectedFixed: row.items_suspected_fixed,
    conflictsFound: row.conflicts_found,
    warnings: parseStringArrayJson(row.warnings_json),
    errorMessage: row.error_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    auditLens: lensCheck?.success ? lensCheck.data : null,
    focusOverride: row.focus_override ?? null,
    parentRunId: row.parent_run_id ?? null,
    roundNumber: row.round_number && row.round_number >= 1 ? row.round_number : 1,
    aiRunner: runnerCheck?.success ? runnerCheck.data : null,
    aiModel: row.ai_model ?? null,
    agentSessionId: row.agent_session_id ?? null,
    addedItemIds: row.added_item_ids_json ? parseStringArrayJson(row.added_item_ids_json) : [],
    activityLog: parseActivityLogJson(row.activity_log_json),
  };
}

function normalizeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? trimmed : null;
  } catch {
    return null;
  }
}

function normalizeImportCategory(raw: string | undefined): MaintenanceCategory {
  const cleaned = raw?.trim().toLowerCase() ?? '';
  const parsed = MaintenanceCategorySchema.safeParse(cleaned);
  return parsed.success ? parsed.data : 'feature';
}

function normalizeImportPriority(raw: string | undefined): MaintenancePriority {
  const cleaned = raw?.trim().toUpperCase() ?? '';
  const parsed = MaintenancePrioritySchema.safeParse(cleaned);
  return parsed.success ? parsed.data : 'P1';
}

function normalizeImportEffort(raw: string | undefined): MaintenanceEffort {
  const cleaned = raw?.trim().toUpperCase() ?? '';
  const parsed = MaintenanceEffortSchema.safeParse(cleaned);
  return parsed.success ? parsed.data : 'M';
}

function normalizeImportStatus(raw: string | undefined): MaintenanceItemStatus {
  const cleaned = raw?.trim().toLowerCase() ?? '';
  const parsed = MaintenanceItemStatusSchema.safeParse(cleaned);
  return parsed.success ? parsed.data : 'backlog';
}

function normalizeImportSourceKind(raw: string | undefined): MaintenanceSourceKind {
  const cleaned = raw?.trim().toLowerCase() ?? '';
  const parsed = MaintenanceSourceKindSchema.safeParse(cleaned);
  return parsed.success ? parsed.data : 'seed';
}

function normalizeFileList(raw: readonly string[] | string | undefined): string[] {
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  return Array.from(
    new Set(
      list
        .map((item) => item.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
        .filter((item) => item.length > 0 && item.length <= 512),
    ),
  ).slice(0, 64);
}

function normalizeTagList(raw: readonly string[] | undefined): string[] {
  if (!raw) return [];
  return Array.from(
    new Set(raw.map((t) => t.trim()).filter((t) => t.length > 0 && t.length <= 64)),
  ).slice(0, 32);
}

const PROTECTED_IMPORT_STATUSES = new Set<MaintenanceItemStatus>([
  'done',
  'ignored',
  'today',
  'in_progress',
]);

const PRIORITY_RANK_SQL = `CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END`;

const PROJECT_SUMMARY_SELECT_SQL = `
  SELECT
    p.*,
    COALESCE(SUM(CASE WHEN i.status = 'backlog' THEN 1 ELSE 0 END), 0) AS backlog_count,
    COALESCE(SUM(CASE WHEN i.today_date = ? AND i.status IN ('today', 'in_progress', 'done') THEN 1 ELSE 0 END), 0) AS today_count,
    COALESCE(SUM(CASE WHEN i.today_date = ? AND i.status = 'done' THEN 1 ELSE 0 END), 0) AS today_done_count,
    COALESCE(SUM(CASE WHEN i.status IN ('backlog', 'today', 'in_progress') AND i.resolution_hint = 'suspected_fixed' THEN 1 ELSE 0 END), 0) AS suspected_fixed_count,
    COALESCE(SUM(CASE WHEN i.status IN ('backlog', 'today', 'in_progress') AND i.priority = 'P0' THEN 1 ELSE 0 END), 0) AS p0_open_count
  FROM maintenance_projects p
  LEFT JOIN maintenance_items i ON i.project_id = p.id
`;

function warnInvalidDbRow(entity: string, err: z.ZodError): void {
  const first = err.issues[0];
  const detail = first ? `${first.path.join('.') || '<root>'}: ${first.message}` : err.message;
  console.warn(`[maintenance-store] dropping invalid ${entity} row (${detail})`);
}

export interface MaintenanceStoreOptions {
  readonly now?: () => Date;
}

export interface ItemResolutionDismissal {
  readonly dismissedCommit: string | null;
  readonly dismissedAtHead: string | null;
}

export class MaintenanceStore {
  private readonly db: DatabaseSync;
  private readonly nowFn: () => Date;
  private closed = false;

  constructor(dbPath: string, options: MaintenanceStoreOptions = {}) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.nowFn = options.now ?? (() => new Date());

    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('MaintenanceStore is closed');
    }
  }

  private nowIso(): string {
    return this.nowFn().toISOString();
  }

  getTodayDate(): string {
    return getLocalTodayDate(this.nowFn());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore close error on teardown
    }
  }

  private runInTransaction<T>(fn: () => T): T {
    this.assertOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err: unknown) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error
      }
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS maintenance_projects (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL UNIQUE,
        default_branch TEXT NOT NULL DEFAULT 'main',
        tracker_type TEXT NOT NULL DEFAULT 'none',
        tracker_team_key TEXT,
        ai_runner TEXT NOT NULL DEFAULT 'none',
        ai_model TEXT,
        review_focus TEXT,
        sync_enabled INTEGER NOT NULL DEFAULT 1,
        sync_cron_time TEXT NOT NULL DEFAULT '08:30',
        sync_cron_times_json TEXT,
        sync_weekdays_only INTEGER NOT NULL DEFAULT 1,
        sync_days_of_week_json TEXT,
        last_synced_at TEXT,
        last_synced_commit TEXT,
        last_sync_status TEXT NOT NULL DEFAULT 'idle',
        last_sync_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS maintenance_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES maintenance_projects(id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        standup_line TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'feature',
        priority TEXT NOT NULL DEFAULT 'P1',
        effort TEXT NOT NULL DEFAULT 'M',
        status TEXT NOT NULL DEFAULT 'backlog',
        resolution_hint TEXT,
        resolution_commit TEXT,
        resolution_note TEXT,
        dismissed_resolution_commit TEXT,
        dismissed_at_head TEXT,
        today_date TEXT,
        today_order INTEGER NOT NULL DEFAULT 0,
        files_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        external_issue_key TEXT,
        external_issue_url TEXT,
        conflict_note TEXT,
        pr_url TEXT,
        source_kind TEXT NOT NULL DEFAULT 'manual',
        notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        UNIQUE(project_id, fingerprint)
      );

      CREATE INDEX IF NOT EXISTS idx_maintenance_items_project_status
        ON maintenance_items(project_id, status);

      CREATE INDEX IF NOT EXISTS idx_maintenance_items_today
        ON maintenance_items(today_date, status, today_order);

      CREATE INDEX IF NOT EXISTS idx_maintenance_items_proj_today_status
        ON maintenance_items(project_id, today_date, status, today_order);

      CREATE INDEX IF NOT EXISTS idx_maintenance_items_resolution
        ON maintenance_items(project_id, resolution_hint);

      CREATE TABLE IF NOT EXISTS maintenance_sync_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES maintenance_projects(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        from_commit TEXT,
        to_commit TEXT,
        commits_scanned INTEGER NOT NULL DEFAULT 0,
        items_added INTEGER NOT NULL DEFAULT 0,
        items_suspected_fixed INTEGER NOT NULL DEFAULT 0,
        conflicts_found INTEGER NOT NULL DEFAULT 0,
        warnings_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_maintenance_sync_runs_project_started
        ON maintenance_sync_runs(project_id, started_at DESC);
    `);

    // Idempotent column migration for existing databases created before multi-slot schedules
    const projectCols = this.db.prepare('PRAGMA table_info(maintenance_projects)').all();
    const hasCronTimesCol = projectCols.some(
      (col) => typeof col === 'object' && col !== null && 'name' in col && col.name === 'sync_cron_times_json',
    );
    if (!hasCronTimesCol) {
      this.db.exec('ALTER TABLE maintenance_projects ADD COLUMN sync_cron_times_json TEXT');
    }
    const hasDaysOfWeekCol = projectCols.some(
      (col) => typeof col === 'object' && col !== null && 'name' in col && col.name === 'sync_days_of_week_json',
    );
    if (!hasDaysOfWeekCol) {
      this.db.exec('ALTER TABLE maintenance_projects ADD COLUMN sync_days_of_week_json TEXT');
    }

    const itemCols = this.db.prepare('PRAGMA table_info(maintenance_items)').all();
    const hasDismissedCommitCol = itemCols.some(
      (col) =>
        typeof col === 'object' &&
        col !== null &&
        'name' in col &&
        col.name === 'dismissed_resolution_commit',
    );
    if (!hasDismissedCommitCol) {
      this.db.exec('ALTER TABLE maintenance_items ADD COLUMN dismissed_resolution_commit TEXT');
    }
    const hasDismissedAtHeadCol = itemCols.some(
      (col) => typeof col === 'object' && col !== null && 'name' in col && col.name === 'dismissed_at_head',
    );
    if (!hasDismissedAtHeadCol) {
      this.db.exec('ALTER TABLE maintenance_items ADD COLUMN dismissed_at_head TEXT');
    }

    const syncRunCols = this.db.prepare('PRAGMA table_info(maintenance_sync_runs)').all();
    const existingSyncRunCols = new Set(
      syncRunCols
        .filter((col): col is { name: string } => typeof col === 'object' && col !== null && 'name' in col && typeof col.name === 'string')
        .map((col) => col.name),
    );
    const syncRunMigrations: ReadonlyArray<readonly [string, string]> = [
      ['audit_lens', 'TEXT'],
      ['focus_override', 'TEXT'],
      ['parent_run_id', 'TEXT'],
      ['round_number', 'INTEGER NOT NULL DEFAULT 1'],
      ['ai_runner', 'TEXT'],
      ['ai_model', 'TEXT'],
      ['agent_session_id', 'TEXT'],
      ['added_item_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['activity_log_json', "TEXT NOT NULL DEFAULT '[]'"],
    ];
    for (const [colName, colType] of syncRunMigrations) {
      if (!existingSyncRunCols.has(colName)) {
        this.db.exec(`ALTER TABLE maintenance_sync_runs ADD COLUMN ${colName} ${colType}`);
      }
    }

    // Recover orphaned syncing/running rows and demote any duplicate in_progress rows before creating partial unique index
    const now = this.nowIso();
    this.runInTransaction(() => {
      this.db
        .prepare(`
          UPDATE maintenance_projects
          SET last_sync_status = 'idle', updated_at = ?
          WHERE last_sync_status = 'syncing'
        `)
        .run(now);
      this.db
        .prepare(`
          UPDATE maintenance_sync_runs
          SET status = 'canceled',
              error_message = COALESCE(error_message, '应用重启中断了上次同步任务'),
              finished_at = COALESCE(finished_at, ?)
          WHERE status = 'running'
        `)
        .run(now);
      this.db
        .prepare(`
          UPDATE maintenance_items
          SET status = 'today', updated_at = ?
          WHERE status = 'in_progress'
            AND today_date IS NOT NULL
            AND id NOT IN (
              SELECT id FROM (
                SELECT id,
                       ROW_NUMBER() OVER (
                         PARTITION BY project_id, today_date
                         ORDER BY updated_at DESC, created_at DESC, id DESC
                       ) AS rn
                FROM maintenance_items
                WHERE status = 'in_progress' AND today_date IS NOT NULL
              )
              WHERE rn = 1
            )
        `)
        .run(now);
    });

    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_maintenance_items_single_in_progress
        ON maintenance_items(project_id, today_date)
        WHERE status = 'in_progress' AND today_date IS NOT NULL;
    `);
  }

  // -------------------------------------------------------------------------
  // Projects CRUD
  // -------------------------------------------------------------------------

  listProjects(todayDate: string = this.getTodayDate()): ProjectSummary[] {
    this.assertOpen();
    const stmt = this.db.prepare(`
      ${PROJECT_SUMMARY_SELECT_SQL}
      GROUP BY p.id
      ORDER BY p.created_at ASC
    `);
    const rows = stmt.all(todayDate, todayDate);
    const summaries: ProjectSummary[] = [];
    for (const raw of rows) {
      const parsed = ProjectSummaryRowSchema.safeParse(raw);
      if (parsed.success) {
        summaries.push(rowToProjectSummary(parsed.data));
      } else {
        warnInvalidDbRow('project_summary', parsed.error);
      }
    }
    return summaries;
  }

  getProjectById(projectId: string): MaintenanceProject | null {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM maintenance_projects WHERE id = ?')
      .get(projectId);
    if (!row) return null;
    const parsed = ProjectRowSchema.safeParse(row);
    if (!parsed.success) {
      warnInvalidDbRow('project', parsed.error);
      return null;
    }
    return rowToProject(parsed.data);
  }

  getProjectSummaryById(
    projectId: string,
    todayDate: string = this.getTodayDate(),
  ): ProjectSummary | null {
    this.assertOpen();
    const row = this.db
      .prepare(`
        ${PROJECT_SUMMARY_SELECT_SQL}
        WHERE p.id = ?
        GROUP BY p.id
      `)
      .get(todayDate, todayDate, projectId);
    if (!row) return null;
    const parsed = ProjectSummaryRowSchema.safeParse(row);
    if (!parsed.success) {
      warnInvalidDbRow('project_summary', parsed.error);
      return null;
    }
    return rowToProjectSummary(parsed.data);
  }

  createProject(rawInput: MaintenanceCreateProjectInput): ProjectSummary {
    this.assertOpen();
    const input = MaintenanceCreateProjectInputSchema.parse(rawInput);
    const now = this.nowIso();
    const id = `proj_${randomUUID().slice(0, 12)}`;

    let slug = input.slug ?? slugifyName(input.name);
    const existingSlug = this.db
      .prepare('SELECT id FROM maintenance_projects WHERE slug = ?')
      .get(slug);
    if (existingSlug) {
      slug = `${slug.slice(0, 50)}-${randomUUID().slice(0, 6)}`;
    }

    const syncCronTimes = resolveCronTimesInput(
      input.syncCronTimes,
      input.syncCronTime,
      ['08:30'],
    );
    const primaryCronTime = syncCronTimes[0] ?? '08:30';
    const syncDaysOfWeek = resolveSyncDaysInput(
      input.syncDaysOfWeek,
      input.syncWeekdaysOnly,
      DEFAULT_SYNC_DAYS_OF_WEEK,
    );

    this.db
      .prepare(`
        INSERT INTO maintenance_projects (
          id, slug, name, repo_path, default_branch,
          tracker_type, tracker_team_key, ai_runner, ai_model, review_focus,
          sync_enabled, sync_cron_time, sync_cron_times_json, sync_weekdays_only, sync_days_of_week_json,
          last_synced_at, last_synced_commit, last_sync_status, last_sync_error,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'idle', NULL, ?, ?)
      `)
      .run(
        id,
        slug,
        input.name,
        input.repoPath,
        input.defaultBranch,
        input.trackerType,
        input.trackerTeamKey ?? null,
        input.aiRunner,
        input.aiModel ?? null,
        input.reviewFocus ?? null,
        input.syncEnabled ? 1 : 0,
        primaryCronTime,
        JSON.stringify(syncCronTimes),
        isExactMonToFri(syncDaysOfWeek) ? 1 : 0,
        JSON.stringify(syncDaysOfWeek),
        now,
        now,
      );

    const created = this.getProjectSummaryById(id);
    if (!created) {
      throw new Error('创建项目后读取失败');
    }
    return created;
  }

  updateProject(rawInput: MaintenanceUpdateProjectInput): ProjectSummary | null {
    this.assertOpen();
    const input = MaintenanceUpdateProjectInputSchema.parse(rawInput);
    const existing = this.getProjectById(input.projectId);
    if (!existing) {
      return null;
    }
    const now = this.nowIso();
    const nextName = input.name ?? existing.name;
    const nextRepoPath = input.repoPath ?? existing.repoPath;
    const nextBranch = input.defaultBranch ?? existing.defaultBranch;
    const nextTrackerType = input.trackerType ?? existing.trackerType;
    const nextTrackerTeamKey =
      input.trackerTeamKey !== undefined ? input.trackerTeamKey : existing.trackerTeamKey;
    const nextAiRunner = input.aiRunner ?? existing.aiRunner;
    const nextAiModel = input.aiModel !== undefined ? input.aiModel : existing.aiModel;
    const nextReviewFocus =
      input.reviewFocus !== undefined ? input.reviewFocus : existing.reviewFocus;
    const nextSyncEnabled = input.syncEnabled ?? existing.syncEnabled;
    const nextSyncCronTimes = resolveCronTimesInput(
      input.syncCronTimes,
      input.syncCronTime,
      existing.syncCronTimes,
    );
    const nextSyncCronTime = nextSyncCronTimes[0] ?? '08:30';
    const existingSyncDays =
      existing.syncDaysOfWeek && existing.syncDaysOfWeek.length > 0
        ? existing.syncDaysOfWeek
        : existing.syncWeekdaysOnly
          ? DEFAULT_SYNC_DAYS_OF_WEEK
          : ALL_SYNC_DAYS_OF_WEEK;
    const nextSyncDaysOfWeek = resolveSyncDaysInput(
      input.syncDaysOfWeek,
      input.syncWeekdaysOnly,
      existingSyncDays,
    );

    this.db
      .prepare(`
        UPDATE maintenance_projects
        SET name = ?,
            repo_path = ?,
            default_branch = ?,
            tracker_type = ?,
            tracker_team_key = ?,
            ai_runner = ?,
            ai_model = ?,
            review_focus = ?,
            sync_enabled = ?,
            sync_cron_time = ?,
            sync_cron_times_json = ?,
            sync_weekdays_only = ?,
            sync_days_of_week_json = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        nextName,
        nextRepoPath,
        nextBranch,
        nextTrackerType,
        nextTrackerTeamKey,
        nextAiRunner,
        nextAiModel,
        nextReviewFocus,
        nextSyncEnabled ? 1 : 0,
        nextSyncCronTime,
        JSON.stringify(nextSyncCronTimes),
        isExactMonToFri(nextSyncDaysOfWeek) ? 1 : 0,
        JSON.stringify(nextSyncDaysOfWeek),
        now,
        input.projectId,
      );

    return this.getProjectSummaryById(input.projectId);
  }

  deleteProject(projectId: string): boolean {
    this.assertOpen();
    const result = this.db
      .prepare('DELETE FROM maintenance_projects WHERE id = ?')
      .run(projectId);
    return Number(result.changes) > 0;
  }

  setProjectSyncState(projectId: string, patch: ProjectSyncStatePatch): void {
    this.assertOpen();
    this.setProjectSyncStateInternal(projectId, patch);
  }

  private setProjectSyncStateInternal(projectId: string, patch: ProjectSyncStatePatch): void {
    const existing = this.getProjectById(projectId);
    if (!existing) return;
    const now = this.nowIso();
    this.db
      .prepare(`
        UPDATE maintenance_projects
        SET last_sync_status = ?,
            last_sync_error = ?,
            last_synced_at = ?,
            last_synced_commit = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.status,
        patch.error !== undefined ? patch.error : existing.lastSyncError,
        patch.lastSyncedAt !== undefined ? patch.lastSyncedAt : existing.lastSyncedAt,
        patch.lastSyncedCommit !== undefined ? patch.lastSyncedCommit : existing.lastSyncedCommit,
        now,
        projectId,
      );
  }

  // -------------------------------------------------------------------------
  // Items CRUD, Single Active In-Progress Invariant, Reorder & Carryover
  // -------------------------------------------------------------------------

  getItemById(itemId: string): MaintenanceItem | null {
    this.assertOpen();
    const row = this.db.prepare('SELECT * FROM maintenance_items WHERE id = ?').get(itemId);
    if (!row) return null;
    const parsed = ItemRowSchema.safeParse(row);
    if (!parsed.success) {
      warnInvalidDbRow('item', parsed.error);
      return null;
    }
    return rowToItem(parsed.data);
  }

  listItems(options?: { readonly projectId?: string | null }): MaintenanceItem[] {
    this.assertOpen();
    const rows =
      options?.projectId !== undefined && options.projectId !== null
        ? this.db
            .prepare(`
              SELECT * FROM maintenance_items
              WHERE project_id = ?
              ORDER BY ${PRIORITY_RANK_SQL} ASC, updated_at DESC, created_at DESC
            `)
            .all(options.projectId)
        : this.db
            .prepare(`
              SELECT * FROM maintenance_items
              ORDER BY ${PRIORITY_RANK_SQL} ASC, updated_at DESC, created_at DESC
            `)
            .all();
    return this.parseItemRows(rows);
  }

  listActiveProjectItems(projectId: string): MaintenanceItem[] {
    this.assertOpen();
    const rows = this.db
      .prepare(`
        SELECT * FROM maintenance_items
        WHERE project_id = ? AND status IN ('backlog', 'today', 'in_progress')
        ORDER BY ${PRIORITY_RANK_SQL} ASC, created_at ASC
      `)
      .all(projectId);
    return this.parseItemRows(rows);
  }

  /**
   * Returns active items plus recent completed and ignored items so AI deep/incremental
   * audits can calibrate quality against shipped work and avoid re-proposing completed
   * or deliberately dismissed ideas.
   */
  listProjectItemsForAuditContext(
    projectId: string,
    options: { readonly doneLimit?: number; readonly ignoredLimit?: number } = {},
  ): {
    readonly active: MaintenanceItem[];
    readonly recentlyDone: MaintenanceItem[];
    readonly recentlyIgnored: MaintenanceItem[];
  } {
    this.assertOpen();
    const doneLimit = Math.max(1, Math.min(100, Math.floor(options.doneLimit ?? 30)));
    const ignoredLimit = Math.max(1, Math.min(100, Math.floor(options.ignoredLimit ?? 30)));
    const active = this.listActiveProjectItems(projectId);
    const doneRows = this.db
      .prepare(`
        SELECT * FROM maintenance_items
        WHERE project_id = ? AND status = 'done'
        ORDER BY COALESCE(completed_at, updated_at) DESC, created_at DESC
        LIMIT ?
      `)
      .all(projectId, doneLimit);
    const ignoredRows = this.db
      .prepare(`
        SELECT * FROM maintenance_items
        WHERE project_id = ? AND status = 'ignored'
        ORDER BY updated_at DESC, created_at DESC
        LIMIT ?
      `)
      .all(projectId, ignoredLimit);
    return {
      active,
      recentlyDone: this.parseItemRows(doneRows),
      recentlyIgnored: this.parseItemRows(ignoredRows),
    };
  }

  listTodayItems(
    projectId: string | null = null,
    todayDate: string = this.getTodayDate(),
  ): MaintenanceItem[] {
    this.assertOpen();
    const rows =
      projectId !== null
        ? this.db
            .prepare(`
              SELECT * FROM maintenance_items
              WHERE project_id = ? AND today_date = ? AND status IN ('today', 'in_progress', 'done')
              ORDER BY today_order ASC, created_at ASC
            `)
            .all(projectId, todayDate)
        : this.db
            .prepare(`
              SELECT * FROM maintenance_items
              WHERE today_date = ? AND status IN ('today', 'in_progress', 'done')
              ORDER BY today_order ASC, created_at ASC
            `)
            .all(todayDate);
    return this.parseItemRows(rows);
  }

  listCarryoverItems(
    projectId: string | null = null,
    todayDate: string = this.getTodayDate(),
  ): MaintenanceItem[] {
    this.assertOpen();
    const rows =
      projectId !== null
        ? this.db
            .prepare(`
              SELECT * FROM maintenance_items
              WHERE project_id = ?
                AND status IN ('today', 'in_progress')
                AND today_date IS NOT NULL
                AND today_date < ?
              ORDER BY today_date DESC, today_order ASC, created_at ASC
            `)
            .all(projectId, todayDate)
        : this.db
            .prepare(`
              SELECT * FROM maintenance_items
              WHERE status IN ('today', 'in_progress')
                AND today_date IS NOT NULL
                AND today_date < ?
              ORDER BY today_date DESC, today_order ASC, created_at ASC
            `)
            .all(todayDate);
    return this.parseItemRows(rows);
  }

  listBacklogPreview(projectId: string | null = null, limit: number = 30): MaintenanceItem[] {
    this.assertOpen();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows =
      projectId !== null
        ? this.db
            .prepare(`
              SELECT * FROM maintenance_items
              WHERE project_id = ? AND status = 'backlog'
              ORDER BY ${PRIORITY_RANK_SQL} ASC,
                       CASE WHEN resolution_hint = 'suspected_fixed' THEN 0 ELSE 1 END ASC,
                       updated_at DESC
              LIMIT ?
            `)
            .all(projectId, safeLimit)
        : this.db
            .prepare(`
              SELECT * FROM maintenance_items
              WHERE status = 'backlog'
              ORDER BY ${PRIORITY_RANK_SQL} ASC,
                       CASE WHEN resolution_hint = 'suspected_fixed' THEN 0 ELSE 1 END ASC,
                       updated_at DESC
              LIMIT ?
            `)
            .all(safeLimit);
    return this.parseItemRows(rows);
  }

  private getNextTodayOrder(projectId: string, todayDate: string): number {
    const raw = this.db
      .prepare(`
        SELECT MAX(today_order) AS max_order
        FROM maintenance_items
        WHERE project_id = ? AND today_date = ?
      `)
      .get(projectId, todayDate);
    const parsed = MaxOrderRowSchema.safeParse(raw);
    if (!parsed.success || parsed.data.max_order === null) {
      return 0;
    }
    return Math.floor(parsed.data.max_order) + 1;
  }

  createItem(rawInput: MaintenanceCreateItemInput): MaintenanceItem {
    this.assertOpen();
    const input = MaintenanceCreateItemInputSchema.parse(rawInput);
    const project = this.getProjectById(input.projectId);
    if (!project) {
      throw new Error('关联项目不存在');
    }

    const now = this.nowIso();
    const todayDateDefault = this.getTodayDate();
    const files = normalizeFileList(input.files);
    const tags = normalizeTagList(input.tags);
    const standupLine = (input.standupLine?.trim() || input.title).slice(0, 500);
    const baseFingerprint = input.fingerprint ?? computeItemFingerprint(input.title, files);

    return this.runInTransaction(() => {
      // Ensure unique fingerprint for manual duplicate creations without crashing
      let fingerprint = baseFingerprint;
      const dup = this.db
        .prepare('SELECT id FROM maintenance_items WHERE project_id = ? AND fingerprint = ?')
        .get(input.projectId, fingerprint);
      if (dup) {
        fingerprint = `${baseFingerprint}_${randomUUID().slice(0, 6)}`;
      }

      const id = `item_${randomUUID().slice(0, 12)}`;
      const isTodayScoped = input.status === 'today' || input.status === 'in_progress';
      let resolvedTodayDate: string | null =
        input.todayDate !== undefined
          ? input.todayDate
          : isTodayScoped
            ? todayDateDefault
            : null;
      if (isTodayScoped && resolvedTodayDate === null) {
        resolvedTodayDate = todayDateDefault;
      }
      const resolvedOrder =
        resolvedTodayDate !== null
          ? this.getNextTodayOrder(input.projectId, resolvedTodayDate)
          : 0;
      const completedAt = input.status === 'done' ? now : null;

      if (input.status === 'in_progress' && resolvedTodayDate !== null) {
        this.db
          .prepare(`
            UPDATE maintenance_items
            SET status = 'today', updated_at = ?
            WHERE project_id = ? AND today_date = ? AND status = 'in_progress'
          `)
          .run(now, input.projectId, resolvedTodayDate);
      }

      this.db
        .prepare(`
          INSERT INTO maintenance_items (
            id, project_id, fingerprint, title, summary, standup_line,
            category, priority, effort, status,
            resolution_hint, resolution_commit, resolution_note,
            today_date, today_order, files_json, tags_json,
            external_issue_key, external_issue_url, conflict_note, pr_url,
            source_kind, notes, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.projectId,
          fingerprint,
          input.title,
          input.summary,
          standupLine,
          input.category,
          input.priority,
          input.effort,
          input.status,
          resolvedTodayDate,
          resolvedOrder,
          JSON.stringify(files),
          JSON.stringify(tags),
          input.externalIssueKey ?? null,
          input.externalIssueUrl ?? null,
          input.prUrl ?? null,
          input.sourceKind,
          input.notes ?? null,
          now,
          now,
          completedAt,
        );

      const created = this.getItemById(id);
      if (!created) {
        throw new Error('创建任务后读取失败');
      }
      return created;
    });
  }

  patchItem(rawInput: MaintenancePatchItemInput): MaintenanceItem | null {
    this.assertOpen();
    const input = MaintenancePatchItemInputSchema.parse(rawInput);
    const now = this.nowIso();
    const todayDateDefault = this.getTodayDate();

    return this.runInTransaction(() => {
      const existing = this.getItemById(input.id);
      if (!existing) {
        return null;
      }

      const nextStatus: MaintenanceItemStatus = input.status ?? existing.status;
      const nextTitle = input.title ?? existing.title;
      const nextSummary = input.summary ?? existing.summary;
      const nextStandupLine =
        input.standupLine !== undefined
          ? input.standupLine.trim() || nextTitle
          : existing.standupLine;
      const nextCategory = input.category ?? existing.category;
      const nextPriority = input.priority ?? existing.priority;
      const nextEffort = input.effort ?? existing.effort;

      let nextTodayDate: string | null =
        input.todayDate !== undefined ? input.todayDate : existing.todayDate;
      let nextTodayOrder: number =
        input.todayOrder !== undefined ? input.todayOrder : existing.todayOrder;

      if (nextStatus === 'today' || nextStatus === 'in_progress') {
        if (nextTodayDate === null) {
          nextTodayDate = todayDateDefault;
        }
        if (
          input.todayOrder === undefined &&
          (existing.todayDate !== nextTodayDate ||
            existing.status === 'backlog' ||
            existing.status === 'ignored')
        ) {
          nextTodayOrder = this.getNextTodayOrder(existing.projectId, nextTodayDate);
        }
      } else if (nextStatus === 'backlog' || nextStatus === 'ignored') {
        if (input.todayDate === undefined) {
          nextTodayDate = null;
        }
        if (input.todayOrder === undefined) {
          nextTodayOrder = 0;
        }
      }

      let nextResolutionHint: MaintenanceResolutionHint =
        input.resolutionHint !== undefined ? input.resolutionHint : existing.resolutionHint;
      let nextResolutionCommit: string | null =
        input.resolutionCommit !== undefined ? input.resolutionCommit : existing.resolutionCommit;
      let nextResolutionNote: string | null =
        input.resolutionNote !== undefined ? input.resolutionNote : existing.resolutionNote;

      const isExplicitDismissal =
        existing.resolutionHint === 'suspected_fixed' &&
        input.resolutionHint === null &&
        nextStatus !== 'done' &&
        nextStatus !== 'ignored';

      const existingDismissalRow = z
        .object({
          dismissed_resolution_commit: z.string().nullable().optional(),
          dismissed_at_head: z.string().nullable().optional(),
        })
        .parse(
          this.db
            .prepare(
              'SELECT dismissed_resolution_commit, dismissed_at_head FROM maintenance_items WHERE id = ?',
            )
            .get(existing.id),
        );
      let nextDismissedCommit: string | null =
        existingDismissalRow.dismissed_resolution_commit ?? null;
      let nextDismissedAtHead: string | null = existingDismissalRow.dismissed_at_head ?? null;

      if (isExplicitDismissal) {
        if (existing.resolutionCommit) {
          nextDismissedCommit = existing.resolutionCommit;
        }
        const projectForDismiss = this.getProjectById(existing.projectId);
        if (projectForDismiss?.lastSyncedCommit) {
          nextDismissedAtHead = projectForDismiss.lastSyncedCommit;
        }
      } else if (input.resolutionHint === 'suspected_fixed') {
        nextDismissedCommit = null;
        nextDismissedAtHead = null;
      }

      if (nextResolutionHint === null && input.resolutionHint === null) {
        if (input.resolutionCommit === undefined) nextResolutionCommit = null;
        if (input.resolutionNote === undefined) nextResolutionNote = null;
      }

      let nextCompletedAt: string | null = existing.completedAt;
      if (nextStatus === 'done') {
        if (existing.status !== 'done' || !existing.completedAt) {
          nextCompletedAt = now;
        }
        if (input.resolutionHint === undefined) {
          nextResolutionHint = null;
        }
      } else if (existing.status === 'done') {
        nextCompletedAt = null;
      }

      const nextFiles =
        input.files !== undefined ? normalizeFileList(input.files) : existing.files;
      const nextTags = input.tags !== undefined ? normalizeTagList(input.tags) : existing.tags;
      const nextExternalIssueKey =
        input.externalIssueKey !== undefined ? input.externalIssueKey : existing.externalIssueKey;
      const nextExternalIssueUrl =
        input.externalIssueUrl !== undefined ? input.externalIssueUrl : existing.externalIssueUrl;
      const nextConflictNote =
        input.conflictNote !== undefined ? input.conflictNote : existing.conflictNote;
      const nextPrUrl = input.prUrl !== undefined ? input.prUrl : existing.prUrl;
      const nextNotes = input.notes !== undefined ? input.notes : existing.notes;

      // Enforce single-active `in_progress` invariant per (project_id, today_date)
      if (nextStatus === 'in_progress' && nextTodayDate !== null) {
        this.db
          .prepare(`
            UPDATE maintenance_items
            SET status = 'today', updated_at = ?
            WHERE project_id = ? AND today_date = ? AND status = 'in_progress' AND id <> ?
          `)
          .run(now, existing.projectId, nextTodayDate, existing.id);
      }

      this.db
        .prepare(`
          UPDATE maintenance_items
          SET title = ?,
              summary = ?,
              standup_line = ?,
              category = ?,
              priority = ?,
              effort = ?,
              status = ?,
              resolution_hint = ?,
              resolution_commit = ?,
              resolution_note = ?,
              dismissed_resolution_commit = ?,
              dismissed_at_head = ?,
              today_date = ?,
              today_order = ?,
              files_json = ?,
              tags_json = ?,
              external_issue_key = ?,
              external_issue_url = ?,
              conflict_note = ?,
              pr_url = ?,
              notes = ?,
              updated_at = ?,
              completed_at = ?
          WHERE id = ?
        `)
        .run(
          nextTitle,
          nextSummary,
          nextStandupLine,
          nextCategory,
          nextPriority,
          nextEffort,
          nextStatus,
          nextResolutionHint,
          nextResolutionCommit,
          nextResolutionNote,
          nextDismissedCommit,
          nextDismissedAtHead,
          nextTodayDate,
          nextTodayOrder,
          JSON.stringify(nextFiles),
          JSON.stringify(nextTags),
          nextExternalIssueKey,
          nextExternalIssueUrl,
          nextConflictNote,
          nextPrUrl,
          nextNotes,
          now,
          nextCompletedAt,
          existing.id,
        );

      return this.getItemById(existing.id);
    });
  }

  deleteItem(itemId: string): { readonly deleted: boolean; readonly projectId: string | null } {
    this.assertOpen();
    const existing = this.getItemById(itemId);
    if (!existing) {
      return { deleted: false, projectId: null };
    }
    const result = this.db.prepare('DELETE FROM maintenance_items WHERE id = ?').run(itemId);
    return { deleted: Number(result.changes) > 0, projectId: existing.projectId };
  }

  reorderTodayItems(input: MaintenanceReorderTodayInput): number {
    this.assertOpen();
    const todayDate = input.todayDate ?? this.getTodayDate();
    const now = this.nowIso();
    return this.runInTransaction(() => {
      let updated = 0;
      const stmt =
        input.projectId !== undefined && input.projectId !== null
          ? this.db.prepare(`
              UPDATE maintenance_items
              SET today_order = ?, updated_at = ?
              WHERE id = ? AND project_id = ? AND today_date = ?
            `)
          : this.db.prepare(`
              UPDATE maintenance_items
              SET today_order = ?, updated_at = ?
              WHERE id = ? AND today_date = ?
            `);

      for (let i = 0; i < input.orderedItemIds.length; i += 1) {
        const itemId = input.orderedItemIds[i];
        if (!itemId) continue;
        const res =
          input.projectId !== undefined && input.projectId !== null
            ? stmt.run(i, now, itemId, input.projectId, todayDate)
            : stmt.run(i, now, itemId, todayDate);
        updated += Number(res.changes);
      }
      return updated;
    });
  }

  applyCarryover(input: MaintenanceCarryoverInput): number {
    this.assertOpen();
    const todayDate = input.todayDate ?? this.getTodayDate();
    const now = this.nowIso();
    const idFilter =
      input.itemIds && input.itemIds.length > 0 ? new Set(input.itemIds) : null;

    return this.runInTransaction(() => {
      const candidates = this.listCarryoverItems(input.projectId ?? null, todayDate);
      const targets = idFilter ? candidates.filter((item) => idFilter.has(item.id)) : candidates;
      if (targets.length === 0) {
        return 0;
      }

      const carryoverStmt = this.db.prepare(`
        UPDATE maintenance_items
        SET status = 'today', today_date = ?, today_order = ?, updated_at = ?
        WHERE id = ?
      `);
      const backlogStmt = this.db.prepare(`
        UPDATE maintenance_items
        SET status = 'backlog', today_date = NULL, today_order = 0, updated_at = ?
        WHERE id = ?
      `);

      let affected = 0;
      const nextOrderByProject = new Map<string, number>();

      for (const item of targets) {
        if (input.action === 'carryover') {
          let nextOrder = nextOrderByProject.get(item.projectId);
          if (nextOrder === undefined) {
            nextOrder = this.getNextTodayOrder(item.projectId, todayDate);
          }
          nextOrderByProject.set(item.projectId, nextOrder + 1);
          const res = carryoverStmt.run(todayDate, nextOrder, now, item.id);
          affected += Number(res.changes);
        } else {
          const res = backlogStmt.run(now, item.id);
          affected += Number(res.changes);
        }
      }
      return affected;
    });
  }

  // -------------------------------------------------------------------------
  // Generic JSON Import (with optional backward-compatible Linear key normalization)
  // -------------------------------------------------------------------------

  importJsonItems(
    projectId: string,
    rawJson: string,
  ): {
    readonly ok: true;
    readonly projectId: string;
    readonly added: number;
    readonly updated: number;
    readonly skipped: number;
  } | { readonly ok: false; readonly message: string } {
    this.assertOpen();
    const project = this.getProjectById(projectId);
    if (!project) {
      return { ok: false, message: '目标项目不存在' };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson);
    } catch {
      return { ok: false, message: 'JSON 格式解析失败，请检查语法是否正确' };
    }

    const validated = RawImportEnvelopeSchema.safeParse(parsedJson);
    if (!validated.success) {
      return {
        ok: false,
        message: `JSON 结构无效：${validated.error.issues[0]?.message ?? '请提供任务数组或 { items: [...] }'}`,
      };
    }

    const rawItems = Array.isArray(validated.data) ? validated.data : validated.data.items;
    const envelopeTrackerTeamKey = Array.isArray(validated.data)
      ? null
      : (validated.data.trackerTeamKey ??
          validated.data.linearTeamKey ??
          validated.data.project?.trackerTeamKey ??
          validated.data.project?.linearTeamKey ??
          null);
    const envelopeTrackerType: MaintenanceTrackerType | undefined = Array.isArray(validated.data)
      ? undefined
      : (validated.data.trackerType ??
          validated.data.project?.trackerType ??
          (validated.data.linearTeamKey || validated.data.project?.linearTeamKey
            ? 'linear'
            : undefined));

    const now = this.nowIso();
    const todayDate = this.getTodayDate();

    const stats = this.runInTransaction(() => {
      // Optional backward-compatible project metadata normalization when project has no tracker set
      if (
        envelopeTrackerTeamKey &&
        envelopeTrackerTeamKey.trim().length > 0 &&
        project.trackerType === 'none' &&
        project.trackerTeamKey === null
      ) {
        this.db
          .prepare(`
            UPDATE maintenance_projects
            SET tracker_type = ?, tracker_team_key = ?, updated_at = ?
            WHERE id = ?
          `)
          .run(envelopeTrackerType ?? 'linear', envelopeTrackerTeamKey.trim(), now, projectId);
      }

      const selectByFingerprintStmt = this.db.prepare(
        'SELECT * FROM maintenance_items WHERE project_id = ? AND fingerprint = ?',
      );
      const updateExistingStmt = this.db.prepare(`
        UPDATE maintenance_items
        SET title = ?,
            summary = ?,
            standup_line = ?,
            category = ?,
            priority = ?,
            effort = ?,
            files_json = ?,
            tags_json = ?,
            external_issue_key = COALESCE(?, external_issue_key),
            external_issue_url = COALESCE(?, external_issue_url),
            pr_url = COALESCE(?, pr_url),
            notes = COALESCE(notes, ?),
            updated_at = ?
        WHERE id = ?
      `);
      const demoteInProgressStmt = this.db.prepare(`
        UPDATE maintenance_items
        SET status = 'today', updated_at = ?
        WHERE project_id = ? AND today_date = ? AND status = 'in_progress'
      `);
      const insertItemStmt = this.db.prepare(`
        INSERT INTO maintenance_items (
          id, project_id, fingerprint, title, summary, standup_line,
          category, priority, effort, status,
          resolution_hint, resolution_commit, resolution_note,
          today_date, today_order, files_json, tags_json,
          external_issue_key, external_issue_url, conflict_note, pr_url,
          source_kind, notes, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
      `);

      let added = 0;
      let updated = 0;
      let skipped = 0;

      for (const raw of rawItems) {
        const files = normalizeFileList(raw.files);
        const tags = normalizeTagList(raw.tags);
        const title = raw.title.trim();
        const summary = (raw.summary ?? raw.description ?? '').trim();
        const standupLine = (raw.standupLine ?? raw.standup ?? title).trim().slice(0, 500);
        const category = normalizeImportCategory(raw.category);
        const priority = normalizeImportPriority(raw.priority);
        const effort = normalizeImportEffort(raw.effort);
        const requestedStatus = normalizeImportStatus(raw.status);
        const sourceKind = normalizeImportSourceKind(raw.sourceKind);
        const externalIssueKey =
          (raw.externalIssueKey ?? raw.linearIssueKey ?? null)?.trim() || null;
        const externalIssueUrl = normalizeHttpUrl(
          raw.externalIssueUrl ?? raw.linearIssueUrl ?? raw.linearUrl ?? null,
        );
        const prUrl = normalizeHttpUrl(raw.prUrl ?? null);
        const notes = raw.notes?.trim() || null;
        const fingerprint = raw.fingerprint ?? computeItemFingerprint(title, files);

        const existingRaw = selectByFingerprintStmt.get(projectId, fingerprint);

        if (existingRaw) {
          const parsedExisting = ItemRowSchema.safeParse(existingRaw);
          if (!parsedExisting.success) {
            warnInvalidDbRow('item', parsedExisting.error);
            skipped += 1;
            continue;
          }
          const existing = rowToItem(parsedExisting.data);
          if (PROTECTED_IMPORT_STATUSES.has(existing.status)) {
            skipped += 1;
            continue;
          }

          updateExistingStmt.run(
            title,
            summary || existing.summary,
            standupLine || existing.standupLine,
            category,
            priority,
            effort,
            JSON.stringify(files.length > 0 ? files : existing.files),
            JSON.stringify(tags.length > 0 ? tags : existing.tags),
            externalIssueKey,
            externalIssueUrl,
            prUrl,
            notes,
            now,
            existing.id,
          );
          updated += 1;
          continue;
        }

        const id = `item_${randomUUID().slice(0, 12)}`;
        const isToday = requestedStatus === 'today' || requestedStatus === 'in_progress';
        const resolvedTodayDate = isToday ? todayDate : null;
        const resolvedOrder =
          resolvedTodayDate !== null ? this.getNextTodayOrder(projectId, resolvedTodayDate) : 0;
        const completedAt = requestedStatus === 'done' ? now : null;

        if (requestedStatus === 'in_progress' && resolvedTodayDate !== null) {
          demoteInProgressStmt.run(now, projectId, resolvedTodayDate);
        }

        insertItemStmt.run(
          id,
          projectId,
          fingerprint,
          title,
          summary,
          standupLine,
          category,
          priority,
          effort,
          requestedStatus,
          resolvedTodayDate,
          resolvedOrder,
          JSON.stringify(files),
          JSON.stringify(tags),
          externalIssueKey,
          externalIssueUrl,
          prUrl,
          sourceKind,
          notes,
          now,
          now,
          completedAt,
        );
        added += 1;
      }

      return { added, updated, skipped };
    });

    return {
      ok: true,
      projectId,
      added: stats.added,
      updated: stats.updated,
      skipped: stats.skipped,
    };
  }

  // -------------------------------------------------------------------------
  // Sync Helpers (Findings Upsert, Suspected-Fixed Marking, Conflict Notes, Runs)
  // -------------------------------------------------------------------------

  upsertSyncedFindings(
    projectId: string,
    candidates: readonly SyncedFindingCandidate[],
  ): UpsertSyncedFindingsResult {
    this.assertOpen();
    const now = this.nowIso();
    return this.runInTransaction(() => {
      const selectByFingerprintStmt = this.db.prepare(
        'SELECT * FROM maintenance_items WHERE project_id = ? AND fingerprint = ?',
      );
      const updateBacklogStmt = this.db.prepare(`
        UPDATE maintenance_items
        SET summary = ?,
            standup_line = ?,
            files_json = ?,
            tags_json = ?,
            updated_at = ?
        WHERE id = ?
      `);
      const insertFindingStmt = this.db.prepare(`
        INSERT INTO maintenance_items (
          id, project_id, fingerprint, title, summary, standup_line,
          category, priority, effort, status,
          resolution_hint, resolution_commit, resolution_note,
          today_date, today_order, files_json, tags_json,
          external_issue_key, external_issue_url, conflict_note, pr_url,
          source_kind, notes, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'backlog', NULL, NULL, NULL, NULL, 0, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, ?, ?, NULL)
      `);
      const selectByIdStmt = this.db.prepare('SELECT * FROM maintenance_items WHERE id = ?');

      const addedItems: MaintenanceItem[] = [];
      let updatedCount = 0;
      let skippedCount = 0;

      for (const candidate of candidates) {
        const files = normalizeFileList(candidate.files);
        const tags = normalizeTagList(candidate.tags);
        const title = candidate.title.trim().slice(0, 240);
        if (title.length === 0) {
          skippedCount += 1;
          continue;
        }
        const summary = candidate.summary.trim().slice(0, 4000);
        const standupLine = (candidate.standupLine?.trim() || title).slice(0, 500);
        const fingerprint =
          candidate.fingerprint?.trim() || computeItemFingerprint(title, files);

        const existingRaw = selectByFingerprintStmt.get(projectId, fingerprint);

        if (existingRaw) {
          const parsed = ItemRowSchema.safeParse(existingRaw);
          if (!parsed.success) {
            warnInvalidDbRow('item', parsed.error);
            skippedCount += 1;
            continue;
          }
          if (PROTECTED_IMPORT_STATUSES.has(parsed.data.status)) {
            skippedCount += 1;
            continue;
          }
          // Existing backlog item: refresh summary/files softly without overwriting user notes,
          // status, or user-customized standupLine (only backfill standupLine when previously uncustomized).
          const existing = rowToItem(parsed.data);
          const existingUncustomized =
            existing.standupLine.trim().length === 0 ||
            existing.standupLine.trim() === existing.title.trim();
          const nextStandupLine =
            existingUncustomized && standupLine !== title ? standupLine : existing.standupLine;
          updateBacklogStmt.run(
            summary || existing.summary,
            nextStandupLine,
            JSON.stringify(files.length > 0 ? files : existing.files),
            JSON.stringify(tags.length > 0 ? tags : existing.tags),
            now,
            existing.id,
          );
          updatedCount += 1;
          continue;
        }

        const id = `item_${randomUUID().slice(0, 12)}`;
        insertFindingStmt.run(
          id,
          projectId,
          fingerprint,
          title,
          summary,
          standupLine,
          candidate.category,
          candidate.priority,
          candidate.effort,
          JSON.stringify(files),
          JSON.stringify(tags),
          candidate.sourceKind,
          now,
          now,
        );
        const insertedRow = selectByIdStmt.get(id);
        if (insertedRow) {
          const parsedInserted = ItemRowSchema.safeParse(insertedRow);
          if (parsedInserted.success) {
            addedItems.push(rowToItem(parsedInserted.data));
          } else {
            warnInvalidDbRow('item', parsedInserted.error);
          }
        }
      }

      return { addedItems, updatedCount, skippedCount };
    });
  }

  getActiveItemDismissals(projectId: string): Map<string, ItemResolutionDismissal> {
    this.assertOpen();
    const rows = this.db
      .prepare(`
        SELECT id, dismissed_resolution_commit, dismissed_at_head
        FROM maintenance_items
        WHERE project_id = ?
          AND status IN ('backlog', 'today', 'in_progress')
          AND (dismissed_resolution_commit IS NOT NULL OR dismissed_at_head IS NOT NULL)
      `)
      .all(projectId);
    const map = new Map<string, ItemResolutionDismissal>();
    const rowSchema = z.object({
      id: z.string(),
      dismissed_resolution_commit: z.string().nullable(),
      dismissed_at_head: z.string().nullable(),
    });
    for (const raw of rows) {
      const parsed = rowSchema.parse(raw);
      map.set(parsed.id, {
        dismissedCommit: parsed.dismissed_resolution_commit,
        dismissedAtHead: parsed.dismissed_at_head,
      });
    }
    return map;
  }

  markItemSuspectedFixed(
    itemId: string,
    resolutionCommit: string,
    resolutionNote: string,
  ): boolean {
    this.assertOpen();
    const now = this.nowIso();
    const res = this.db
      .prepare(`
        UPDATE maintenance_items
        SET resolution_hint = 'suspected_fixed',
            resolution_commit = ?,
            resolution_note = ?,
            updated_at = ?
        WHERE id = ? AND status IN ('backlog', 'today', 'in_progress')
      `)
      .run(resolutionCommit.slice(0, 64), resolutionNote.slice(0, 1000), now, itemId);
    return Number(res.changes) > 0;
  }

  updateItemConflict(
    itemId: string,
    conflictNote: string | null,
    externalIssueUrl?: string | null,
    prUrl?: string | null,
  ): void {
    this.assertOpen();
    const now = this.nowIso();
    this.db
      .prepare(`
        UPDATE maintenance_items
        SET conflict_note = ?,
            external_issue_url = COALESCE(external_issue_url, ?),
            pr_url = COALESCE(pr_url, ?),
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        conflictNote ? conflictNote.slice(0, 1000) : null,
        externalIssueUrl ?? null,
        prUrl ?? null,
        now,
        itemId,
      );
  }

  createSyncRun(input: CreateSyncRunInput): MaintenanceSyncRun {
    this.assertOpen();
    const id = `run_${randomUUID().slice(0, 12)}`;
    const startedAt = input.startedAt ?? this.nowIso();
    const roundNumber = Math.max(1, Math.floor(input.roundNumber ?? 1));
    this.db
      .prepare(`
        INSERT INTO maintenance_sync_runs (
          id, project_id, mode, status, from_commit, to_commit,
          commits_scanned, items_added, items_suspected_fixed, conflicts_found,
          warnings_json, error_message, started_at, finished_at,
          audit_lens, focus_override, parent_run_id, round_number,
          ai_runner, ai_model, agent_session_id, added_item_ids_json, activity_log_json
        ) VALUES (?, ?, ?, 'running', ?, NULL, 0, 0, 0, 0, '[]', NULL, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, '[]', '[]')
      `)
      .run(
        id,
        input.projectId,
        input.mode,
        input.fromCommit,
        startedAt,
        input.auditLens ?? null,
        input.focusOverride ? input.focusOverride.slice(0, 2000) : null,
        input.parentRunId ?? null,
        roundNumber,
        input.aiRunner ?? null,
        input.aiModel ?? null,
      );

    const row = this.db.prepare('SELECT * FROM maintenance_sync_runs WHERE id = ?').get(id);
    const parsed = SyncRunRowSchema.parse(row);
    return rowToSyncRun(parsed);
  }

  finishSyncRun(input: FinishSyncRunInput): MaintenanceSyncRun | null {
    this.assertOpen();
    return this.finishSyncRunInternal(input);
  }

  private finishSyncRunInternal(input: FinishSyncRunInput): MaintenanceSyncRun | null {
    const finishedAt = this.nowIso();
    const addedItemIdsJson = JSON.stringify((input.addedItemIds ?? []).slice(0, 50));
    const activityLogJson = JSON.stringify((input.activityLog ?? []).slice(-80));
    this.db
      .prepare(`
        UPDATE maintenance_sync_runs
        SET status = ?,
            to_commit = ?,
            commits_scanned = ?,
            items_added = ?,
            items_suspected_fixed = ?,
            conflicts_found = ?,
            warnings_json = ?,
            error_message = ?,
            finished_at = ?,
            agent_session_id = COALESCE(?, agent_session_id),
            added_item_ids_json = ?,
            activity_log_json = ?
        WHERE id = ?
      `)
      .run(
        input.status,
        input.toCommit,
        input.commitsScanned,
        input.itemsAdded,
        input.itemsSuspectedFixed,
        input.conflictsFound,
        JSON.stringify(input.warnings.slice(0, 50)),
        input.errorMessage ? input.errorMessage.slice(0, 1000) : null,
        finishedAt,
        input.agentSessionId ?? null,
        addedItemIdsJson,
        activityLogJson,
        input.runId,
      );

    const row = this.db
      .prepare('SELECT * FROM maintenance_sync_runs WHERE id = ?')
      .get(input.runId);
    if (!row) return null;
    const parsed = SyncRunRowSchema.safeParse(row);
    if (!parsed.success) {
      warnInvalidDbRow('sync_run', parsed.error);
      return null;
    }
    return rowToSyncRun(parsed.data);
  }

  private pruneSyncRunsInternal(projectId: string, maxRuns: number): void {
    const safeMax = Math.max(1, Math.floor(maxRuns));
    this.db
      .prepare(`
        DELETE FROM maintenance_sync_runs
        WHERE project_id = ?
          AND id NOT IN (
            SELECT id FROM maintenance_sync_runs
            WHERE project_id = ?
            ORDER BY started_at DESC, rowid DESC
            LIMIT ?
          )
      `)
      .run(projectId, projectId, safeMax);
  }

  completeSyncRun(input: CompleteSyncRunInput): MaintenanceSyncRun | null {
    this.assertOpen();
    const maxRuns = input.maxRunsPerProject ?? MAX_SYNC_RUNS_PER_PROJECT;
    return this.runInTransaction(() => {
      this.setProjectSyncStateInternal(input.projectId, input.projectSyncState);
      const finished = this.finishSyncRunInternal(input.syncRun);
      this.pruneSyncRunsInternal(input.projectId, maxRuns);
      return finished;
    });
  }

  listSyncRuns(projectId: string, limit: number = 20): MaintenanceSyncRun[] {
    this.assertOpen();
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(`
        SELECT * FROM maintenance_sync_runs
        WHERE project_id = ?
        ORDER BY started_at DESC
        LIMIT ?
      `)
      .all(projectId, safeLimit);
    const runs: MaintenanceSyncRun[] = [];
    for (const raw of rows) {
      const parsed = SyncRunRowSchema.safeParse(raw);
      if (parsed.success) {
        runs.push(rowToSyncRun(parsed.data));
      } else {
        warnInvalidDbRow('sync_run', parsed.error);
      }
    }
    return runs;
  }

  getSyncRunById(runId: string): MaintenanceSyncRun | null {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM maintenance_sync_runs WHERE id = ?')
      .get(runId);
    if (!row) return null;
    const parsed = SyncRunRowSchema.safeParse(row);
    if (!parsed.success) {
      warnInvalidDbRow('sync_run', parsed.error);
      return null;
    }
    return rowToSyncRun(parsed.data);
  }

  getLatestSyncRun(projectId: string): MaintenanceSyncRun | null {
    const runs = this.listSyncRuns(projectId, 1);
    return runs[0] ?? null;
  }

  getItemsByIds(itemIds: readonly string[]): MaintenanceItem[] {
    this.assertOpen();
    const uniqueIds = Array.from(new Set(itemIds.map((id) => id.trim()).filter((id) => id.length > 0))).slice(0, 100);
    if (uniqueIds.length === 0) return [];
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM maintenance_items WHERE id IN (${placeholders})`)
      .all(...uniqueIds);
    const parsed = this.parseItemRows(rows);
    const byId = new Map(parsed.map((item) => [item.id, item]));
    const ordered: MaintenanceItem[] = [];
    for (const id of uniqueIds) {
      const hit = byId.get(id);
      if (hit) ordered.push(hit);
    }
    return ordered;
  }

  hasSyncRunSince(projectId: string, sinceIso: string): boolean {
    this.assertOpen();
    const row = this.db
      .prepare(`
        SELECT 1 AS hit
        FROM maintenance_sync_runs
        WHERE project_id = ? AND started_at >= ?
        LIMIT 1
      `)
      .get(projectId, sinceIso);
    return row !== undefined;
  }

  // -------------------------------------------------------------------------
  // Snapshot & Standup Formatter (3 Universal Presets: compact | detailed | markdown)
  // -------------------------------------------------------------------------

  getBoardSnapshot(options: {
    readonly projectId?: string | null;
    readonly todayDate?: string;
    readonly syncActiveProjectIds?: readonly string[];
    readonly hasLinearApiKey?: boolean;
  } = {}): MaintenanceBoardSnapshot {
    this.assertOpen();
    const todayDate = options.todayDate ?? this.getTodayDate();
    const projects = this.listProjects(todayDate);
    let selectedProjectId: string | null = options.projectId ?? null;
    if (
      selectedProjectId !== null &&
      !projects.some((project) => project.id === selectedProjectId)
    ) {
      selectedProjectId = null;
    }

    const items = this.listItems({ projectId: selectedProjectId });
    const todayItems = this.listTodayItems(selectedProjectId, todayDate);
    const carryoverItems = this.listCarryoverItems(selectedProjectId, todayDate);
    const backlogPreview = this.listBacklogPreview(selectedProjectId, 200);

    return {
      todayDate,
      projects,
      selectedProjectId,
      items,
      todayItems,
      carryoverItems,
      backlogPreview,
      syncActiveProjectIds: [...(options.syncActiveProjectIds ?? [])],
      hasLinearApiKey: options.hasLinearApiKey ?? false,
    };
  }

  getMobileBoardSnapshot(options: {
    readonly projectId?: string | null;
    readonly todayDate?: string;
    readonly syncActiveProjectIds?: readonly string[];
  } = {}): Omit<MaintenanceMobileSnapshot, 'ok'> {
    this.assertOpen();
    const todayDate = options.todayDate ?? this.getTodayDate();
    const projects = this.listProjects(todayDate);
    let selectedProjectId: string | null = options.projectId ?? null;
    if (
      selectedProjectId !== null &&
      !projects.some((project) => project.id === selectedProjectId)
    ) {
      selectedProjectId = null;
    }

    const todayItems = this.listTodayItems(selectedProjectId, todayDate);
    const carryoverItems = this.listCarryoverItems(selectedProjectId, todayDate);
    const backlogPreview = this.listBacklogPreview(selectedProjectId, 200);

    return {
      todayDate,
      projects,
      selectedProjectId,
      todayItems,
      carryoverItems,
      backlogPreview,
      syncActiveProjectIds: [...(options.syncActiveProjectIds ?? [])],
    };
  }

  formatStandupText(rawInput: MaintenanceStandupInput = {}): {
    readonly format: MaintenanceStandupFormat;
    readonly text: string;
    readonly itemCount: number;
  } {
    this.assertOpen();
    const format = MaintenanceStandupFormatSchema.parse(rawInput.format ?? 'compact');
    const todayDate = rawInput.todayDate ?? this.getTodayDate();
    const projectId = rawInput.projectId ?? null;
    const prefix = rawInput.prefix?.trim() ?? '';

    const projects = this.listProjects(todayDate);
    const projectNameById = new Map<string, string>();
    for (const project of projects) {
      projectNameById.set(project.id, project.name);
    }

    const items = this.listTodayItems(projectId, todayDate);
    const showProjectTag = projectId === null && projects.length > 1;
    const doneCount = items.filter((i) => i.status === 'done').length;

    const projectPrefix = (item: MaintenanceItem): string => {
      if (!showProjectTag) return '';
      const name = projectNameById.get(item.projectId);
      return name ? `[${name}] ` : '';
    };

    const issueSuffix = (item: MaintenanceItem): string =>
      item.externalIssueKey ? ` (${item.externalIssueKey})` : '';

    if (items.length === 0) {
      const header = prefix.length > 0 ? `${prefix}\n` : '';
      return {
        format,
        text: `${header}${todayDate} 今日暂无安排任务`,
        itemCount: 0,
      };
    }

    const lines: string[] = [];
    if (prefix.length > 0) {
      lines.push(prefix);
    }

    if (format === 'compact') {
      lines.push(`${todayDate} 今日安排（${doneCount}/${items.length} 已完成）`);
      for (const item of items) {
        const badge =
          item.status === 'done'
            ? '[已完成]'
            : item.status === 'in_progress'
              ? '[进行中]'
              : '[计划]';
        const lineText = item.standupLine.trim() || item.title;
        lines.push(`- ${badge} ${projectPrefix(item)}${lineText}${issueSuffix(item)}`);
      }
    } else if (format === 'detailed') {
      lines.push(`${todayDate} 工程进度同步（已完成 ${doneCount}/${items.length}）`);
      const sections: Array<{
        readonly label: string;
        readonly list: readonly MaintenanceItem[];
      }> = [
        { label: '进行中', list: items.filter((i) => i.status === 'in_progress') },
        { label: '今日计划', list: items.filter((i) => i.status === 'today') },
        { label: '已完成', list: items.filter((i) => i.status === 'done') },
      ];
      for (const section of sections) {
        if (section.list.length === 0) continue;
        lines.push('');
        lines.push(`${section.label} (${section.list.length})：`);
        for (const item of section.list) {
          const lineText = item.standupLine.trim() || item.title;
          lines.push(
            `• [${item.priority}/${item.effort}] ${projectPrefix(item)}${lineText}${issueSuffix(item)}`,
          );
          if (item.summary.trim().length > 0 && item.summary.trim() !== lineText) {
            lines.push(`  说明：${item.summary.trim().slice(0, 200)}`);
          }
          if (item.files.length > 0) {
            lines.push(`  文件：${item.files.slice(0, 4).join(', ')}`);
          }
        }
      }
    } else {
      lines.push(`### ${todayDate} Standup (${doneCount}/${items.length})`);
      lines.push('');
      for (const item of items) {
        const checkbox = item.status === 'done' ? '[x]' : '[ ]';
        const activeMark = item.status === 'in_progress' ? ' **(进行中)**' : '';
        const lineText = item.standupLine.trim() || item.title;
        const filesPart =
          item.files.length > 0
            ? ` — ${item.files
                .slice(0, 3)
                .map((f) => `\`${f}\``)
                .join(', ')}`
            : '';
        lines.push(
          `- ${checkbox} **${item.priority}** ${projectPrefix(item)}${lineText}${activeMark}${issueSuffix(item)}${filesPart}`,
        );
      }
    }

    return {
      format,
      text: lines.join('\n').trim(),
      itemCount: items.length,
    };
  }

  private parseItemRows(rows: readonly unknown[]): MaintenanceItem[] {
    const items: MaintenanceItem[] = [];
    for (const raw of rows) {
      const parsed = ItemRowSchema.safeParse(raw);
      if (parsed.success) {
        items.push(rowToItem(parsed.data));
      } else {
        warnInvalidDbRow('item', parsed.error);
      }
    }
    return items;
  }
}
