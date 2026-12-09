import { z } from 'zod';
import type { ActionResult } from './types';

// ---------------------------------------------------------------------------
// Maintenance Board Domain (Universal Multi-Repo Backlog, Today & Standup)
// ---------------------------------------------------------------------------

export const MaintenanceTrackerTypeSchema = z.enum(['none', 'github', 'linear']);
export type MaintenanceTrackerType = z.infer<typeof MaintenanceTrackerTypeSchema>;

export const MaintenanceAiRunnerSchema = z.enum(['agy', 'codex', 'claude', 'none']);
export type MaintenanceAiRunner = z.infer<typeof MaintenanceAiRunnerSchema>;

export const MaintenanceSyncStatusSchema = z.enum(['idle', 'syncing', 'ok', 'error']);
export type MaintenanceSyncStatus = z.infer<typeof MaintenanceSyncStatusSchema>;

export const MaintenanceSyncModeSchema = z.enum(['incremental', 'verify_only', 'deep']);
export type MaintenanceSyncMode = z.infer<typeof MaintenanceSyncModeSchema>;

export const MaintenanceDeepAuditLensSchema = z.enum(['balanced', 'defects', 'enhancements']);
export type MaintenanceDeepAuditLens = z.infer<typeof MaintenanceDeepAuditLensSchema>;

export const MaintenanceSyncStageSchema = z.enum([
  'queued',
  'git_fetch',
  'verify_history',
  'tracker_scan',
  'repo_architecture',
  'ai_review',
  'quality_gate',
  'done',
  'error',
  'canceled',
]);
export type MaintenanceSyncStage = z.infer<typeof MaintenanceSyncStageSchema>;

export const MaintenanceSyncActivityKindSchema = z.enum([
  'stage',
  'thought',
  'tool',
  'writing',
  'info',
  'warning',
  'error',
]);
export type MaintenanceSyncActivityKind = z.infer<typeof MaintenanceSyncActivityKindSchema>;

export const MaintenanceSyncActivityEventSchema = z.object({
  id: z.string().min(1),
  timestamp: z.number().int().nonnegative(),
  stage: MaintenanceSyncStageSchema,
  kind: MaintenanceSyncActivityKindSchema,
  state: z.enum(['active', 'done', 'error']).optional(),
  summary: z.string(),
  detail: z.string().optional(),
  toolName: z.string().optional(),
  durationSec: z.number().nonnegative().optional(),
});
export type MaintenanceSyncActivityEvent = z.infer<typeof MaintenanceSyncActivityEventSchema>;

export const MaintenanceCategorySchema = z.enum([
  'security',
  'cost',
  'feature',
  'performance',
  'reliability',
  'structure',
  'bug',
]);
export type MaintenanceCategory = z.infer<typeof MaintenanceCategorySchema>;

export const MaintenancePrioritySchema = z.enum(['P0', 'P1', 'P2']);
export type MaintenancePriority = z.infer<typeof MaintenancePrioritySchema>;

export const MaintenanceEffortSchema = z.enum(['S', 'M', 'L']);
export type MaintenanceEffort = z.infer<typeof MaintenanceEffortSchema>;

export const MaintenanceItemStatusSchema = z.enum([
  'backlog',
  'today',
  'in_progress',
  'done',
  'ignored',
]);
export type MaintenanceItemStatus = z.infer<typeof MaintenanceItemStatusSchema>;

export const MaintenanceResolutionHintSchema = z.enum(['suspected_fixed']).nullable();
export type MaintenanceResolutionHint = z.infer<typeof MaintenanceResolutionHintSchema>;

export const DEFAULT_MAINTENANCE_OPEN_API_PORT = 19489;

export const MaintenanceSourceKindSchema = z.enum([
  'seed',
  'incremental_sync',
  'deep_audit',
  'manual',
  'external_api',
]);
export type MaintenanceSourceKind = z.infer<typeof MaintenanceSourceKindSchema>;

export const MaintenanceImportDedupModeSchema = z.enum(['semantic', 'fingerprint', 'off']);
export type MaintenanceImportDedupMode = z.infer<typeof MaintenanceImportDedupModeSchema>;

export const MaintenanceImportSkippedReasonSchema = z.enum([
  'protected_status',
  'semantic_duplicate',
  'batch_duplicate',
  'invalid',
]);
export type MaintenanceImportSkippedReason = z.infer<typeof MaintenanceImportSkippedReasonSchema>;

export const MaintenanceImportSkippedItemSchema = z.object({
  title: z.string(),
  reason: MaintenanceImportSkippedReasonSchema,
  matchedItemId: z.string().optional(),
  matchedTitle: z.string().optional(),
  matchedStatus: MaintenanceItemStatusSchema.optional(),
});
export type MaintenanceImportSkippedItem = z.infer<typeof MaintenanceImportSkippedItemSchema>;

export const MaintenanceAntigravityMcpStateSchema = z.enum([
  'installed',
  'outdated',
  'not_installed',
  'config_error',
]);
export type MaintenanceAntigravityMcpState = z.infer<typeof MaintenanceAntigravityMcpStateSchema>;

export const MaintenanceOpenApiStatusSchema = z.object({
  enabled: z.boolean(),
  running: z.boolean(),
  host: z.string(),
  port: z.number().int().min(1).max(65535),
  baseUrl: z.string().nullable(),
  mcpUrl: z.string().nullable(),
  token: z.string().nullable(),
  tokenMasked: z.string().nullable(),
  discoveryFilePath: z.string(),
  mcpBridgeScriptPath: z.string().nullable(),
  nodeExecutablePath: z.string().optional(),
  antigravityMcpConfigPath: z.string().nullable().optional(),
  antigravityMcpState: MaintenanceAntigravityMcpStateSchema.optional(),
  antigravityMcpError: z.string().nullable().optional(),
  error: z.string().nullable(),
});
export type MaintenanceOpenApiStatus = z.infer<typeof MaintenanceOpenApiStatusSchema>;

export const MaintenanceStandupFormatSchema = z.enum(['compact', 'detailed', 'markdown']);
export type MaintenanceStandupFormat = z.infer<typeof MaintenanceStandupFormatSchema>;

export const MaintenanceSyncRunStatusSchema = z.enum(['running', 'ok', 'error', 'canceled']);
export type MaintenanceSyncRunStatus = z.infer<typeof MaintenanceSyncRunStatusSchema>;

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const CRON_HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const MaintenanceIdSchema = z
  .string()
  .trim()
  .min(1, 'ID 不能为空')
  .max(128, 'ID 过长')
  .regex(/^[A-Za-z0-9._:-]+$/, 'ID 包含非法字符');

export const MaintenanceCronTimeSchema = z
  .string()
  .trim()
  .regex(CRON_HHMM_RE, '定时同步时间格式须为 HH:MM');

export const MaintenanceCronTimesSchema = z
  .array(MaintenanceCronTimeSchema)
  .min(1, '至少保留一个定时触发时间')
  .max(12, '最多配置 12 个定时触发时间')
  .transform((times) => Array.from(new Set(times)).sort());

/** JS Date.getDay() weekday index: 0 = Sunday, 1 = Monday, ..., 6 = Saturday. */
export const MaintenanceDayOfWeekSchema = z.number().int().min(0).max(6);

export const DEFAULT_SYNC_DAYS_OF_WEEK: readonly number[] = [1, 2, 3, 4, 5];
export const ALL_SYNC_DAYS_OF_WEEK: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

export const MaintenanceDaysOfWeekSchema = z
  .array(MaintenanceDayOfWeekSchema)
  .min(1, '请至少选择一个定时运行日期')
  .max(7, '最多选择 7 天')
  .transform((days) => Array.from(new Set(days)).sort((a, b) => a - b));

export const MaintenanceIsoDateSchema = z
  .string()
  .trim()
  .regex(ISO_DATE_RE, '日期格式须为 YYYY-MM-DD');

export const MaintenanceSafePathSchema = z
  .string()
  .trim()
  .min(1, '路径不能为空')
  .max(2048, '路径过长')
  .refine((v) => !/[\0\r\n]/.test(v), '路径包含非法控制字符');

export const MaintenanceBranchSchema = z
  .string()
  .trim()
  .min(1, '分支名不能为空')
  .max(128, '分支名过长')
  .regex(/^[A-Za-z0-9._/-]+$/, '分支名包含非法字符')
  .refine(
    (v) => !v.startsWith('-') && !v.includes('..') && !v.startsWith('/') && !v.endsWith('/'),
    '分支名格式非法',
  );

export const MaintenanceUrlOrNullSchema = z
  .union([
    z.null(),
    z
      .string()
      .trim()
      .max(2048)
      .refine((v) => {
        if (v.length === 0) return true;
        try {
          const parsed = new URL(v);
          return parsed.protocol === 'https:' || parsed.protocol === 'http:';
        } catch {
          return false;
        }
      }, 'URL 必须使用 http 或 https 协议'),
  ])
  .transform((v) => (v === null || v.length === 0 ? null : v));

// ---------------------------------------------------------------------------
// Core Entities (Shared by Desktop IPC & Mobile Companion Wire Contract)
// ---------------------------------------------------------------------------

export const MaintenanceProjectSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  repoPath: z.string().min(1),
  defaultBranch: z.string().min(1),
  trackerType: MaintenanceTrackerTypeSchema,
  trackerTeamKey: z.string().nullable(),
  aiRunner: MaintenanceAiRunnerSchema,
  aiModel: z.string().nullable(),
  reviewFocus: z.string().nullable(),
  syncEnabled: z.boolean(),
  syncCronTime: z.string(),
  syncCronTimes: z.array(MaintenanceCronTimeSchema).min(1),
  syncWeekdaysOnly: z.boolean(),
  syncDaysOfWeek: z.array(MaintenanceDayOfWeekSchema).min(1).max(7).optional(),
  lastSyncedAt: z.string().nullable(),
  lastSyncedCommit: z.string().nullable(),
  lastSyncStatus: MaintenanceSyncStatusSchema,
  lastSyncError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MaintenanceProject = z.infer<typeof MaintenanceProjectSchema>;

export const ProjectSummarySchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  repoPath: z.string().min(1),
  defaultBranch: z.string().min(1),
  trackerType: MaintenanceTrackerTypeSchema,
  trackerTeamKey: z.string().nullable(),
  aiRunner: MaintenanceAiRunnerSchema,
  aiModel: z.string().nullable().optional(),
  reviewFocus: z.string().nullable().optional(),
  syncEnabled: z.boolean(),
  syncCronTime: z.string(),
  syncCronTimes: z.array(MaintenanceCronTimeSchema).min(1),
  syncWeekdaysOnly: z.boolean(),
  syncDaysOfWeek: z.array(MaintenanceDayOfWeekSchema).min(1).max(7).optional(),
  lastSyncedAt: z.string().nullable(),
  lastSyncedCommit: z.string().nullable(),
  lastSyncStatus: MaintenanceSyncStatusSchema,
  lastSyncError: z.string().nullable(),
  backlogCount: z.number().int().nonnegative(),
  todayCount: z.number().int().nonnegative(),
  todayDoneCount: z.number().int().nonnegative(),
  suspectedFixedCount: z.number().int().nonnegative(),
  p0OpenCount: z.number().int().nonnegative().default(0),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type MaintenanceProjectSummary = ProjectSummary;

export const MaintenanceItemSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  standupLine: z.string(),
  category: MaintenanceCategorySchema,
  priority: MaintenancePrioritySchema,
  effort: MaintenanceEffortSchema,
  status: MaintenanceItemStatusSchema,
  resolutionHint: MaintenanceResolutionHintSchema,
  resolutionCommit: z.string().nullable(),
  resolutionNote: z.string().nullable(),
  todayDate: z.string().nullable(),
  todayOrder: z.number().int(),
  files: z.array(z.string()),
  tags: z.array(z.string()),
  externalIssueKey: z.string().nullable(),
  externalIssueUrl: z.string().nullable(),
  conflictNote: z.string().nullable(),
  prUrl: z.string().nullable(),
  sourceKind: MaintenanceSourceKindSchema,
  notes: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
});
export type MaintenanceItem = z.infer<typeof MaintenanceItemSchema>;

export const MaintenanceSyncRunSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  mode: MaintenanceSyncModeSchema,
  status: MaintenanceSyncRunStatusSchema,
  fromCommit: z.string().nullable(),
  toCommit: z.string().nullable(),
  commitsScanned: z.number().int().nonnegative(),
  itemsAdded: z.number().int().nonnegative(),
  itemsSuspectedFixed: z.number().int().nonnegative(),
  conflictsFound: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
  errorMessage: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  auditLens: MaintenanceDeepAuditLensSchema.nullable().optional(),
  focusOverride: z.string().nullable().optional(),
  parentRunId: z.string().nullable().optional(),
  roundNumber: z.number().int().min(1).optional(),
  aiRunner: MaintenanceAiRunnerSchema.nullable().optional(),
  aiModel: z.string().nullable().optional(),
  agentSessionId: z.string().nullable().optional(),
  addedItemIds: z.array(z.string()).optional(),
  activityLog: z.array(MaintenanceSyncActivityEventSchema).optional(),
});
export type MaintenanceSyncRun = z.infer<typeof MaintenanceSyncRunSchema>;

export const MaintenanceSyncProgressStatsSchema = z.object({
  commitsScanned: z.number().int().nonnegative(),
  itemsAdded: z.number().int().nonnegative(),
  itemsSuspectedFixed: z.number().int().nonnegative(),
  conflictsFound: z.number().int().nonnegative(),
  droppedFabricated: z.number().int().nonnegative().default(0),
  deduplicated: z.number().int().nonnegative().default(0),
});
export type MaintenanceSyncProgressStats = z.infer<typeof MaintenanceSyncProgressStatsSchema>;

export const MaintenanceSyncProgressSchema = z.object({
  runId: z.string().min(1),
  projectId: z.string().min(1),
  mode: MaintenanceSyncModeSchema,
  status: MaintenanceSyncRunStatusSchema,
  auditLens: MaintenanceDeepAuditLensSchema.nullable(),
  focusOverride: z.string().nullable(),
  parentRunId: z.string().nullable(),
  roundNumber: z.number().int().min(1),
  runner: MaintenanceAiRunnerSchema,
  model: z.string().nullable(),
  agentSessionId: z.string().nullable(),
  resumedNativeSession: z.boolean().default(false),
  stage: MaintenanceSyncStageSchema,
  stageLabel: z.string(),
  currentAction: z.string(),
  startedAt: z.string(),
  updatedAt: z.number().int().nonnegative(),
  finishedAt: z.string().nullable(),
  stats: MaintenanceSyncProgressStatsSchema,
  events: z.array(MaintenanceSyncActivityEventSchema),
  addedItemIds: z.array(z.string()),
  warnings: z.array(z.string()),
  errorMessage: z.string().nullable(),
});
export type MaintenanceSyncProgress = z.infer<typeof MaintenanceSyncProgressSchema>;

export const MaintenanceLinearAuthModeSchema = z.enum(['none', 'oauth', 'api_key']);
export type MaintenanceLinearAuthMode = z.infer<typeof MaintenanceLinearAuthModeSchema>;

export const MaintenanceLinearTeamSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  name: z.string().min(1),
});
export type MaintenanceLinearTeam = z.infer<typeof MaintenanceLinearTeamSchema>;

export const MaintenanceLinearAuthStatusSchema = z.object({
  connected: z.boolean(),
  mode: MaintenanceLinearAuthModeSchema,
  accountLabel: z.string().nullable(),
  workspaceName: z.string().nullable(),
  expiresAt: z.string().nullable(),
  pendingOAuth: z.boolean(),
});
export type MaintenanceLinearAuthStatus = z.infer<typeof MaintenanceLinearAuthStatusSchema>;

export const DEFAULT_DISCONNECTED_LINEAR_AUTH_STATUS: MaintenanceLinearAuthStatus = {
  connected: false,
  mode: 'none',
  accountLabel: null,
  workspaceName: null,
  expiresAt: null,
  pendingOAuth: false,
};

export const MaintenanceBoardSnapshotSchema = z.object({
  todayDate: MaintenanceIsoDateSchema,
  projects: z.array(ProjectSummarySchema),
  selectedProjectId: z.string().nullable(),
  items: z.array(MaintenanceItemSchema),
  todayItems: z.array(MaintenanceItemSchema),
  carryoverItems: z.array(MaintenanceItemSchema),
  backlogPreview: z.array(MaintenanceItemSchema),
  syncActiveProjectIds: z.array(z.string()),
  hasLinearApiKey: z.boolean(),
  linearAuthStatus: MaintenanceLinearAuthStatusSchema.optional(),
});
export type MaintenanceBoardSnapshot = z.infer<typeof MaintenanceBoardSnapshotSchema>;

export const MaintenanceMobileSnapshotSchema = z.object({
  ok: z.literal(true),
  todayDate: MaintenanceIsoDateSchema,
  projects: z.array(ProjectSummarySchema),
  selectedProjectId: z.string().nullable(),
  todayItems: z.array(MaintenanceItemSchema),
  carryoverItems: z.array(MaintenanceItemSchema),
  backlogPreview: z.array(MaintenanceItemSchema),
  syncActiveProjectIds: z.array(z.string()),
});
export type MaintenanceMobileSnapshot = z.infer<typeof MaintenanceMobileSnapshotSchema>;

// ---------------------------------------------------------------------------
// Push / SSE Events
// ---------------------------------------------------------------------------

export const MaintenancePushEventKindSchema = z.enum([
  'items_changed',
  'projects_changed',
  'sync_state',
  'sync_progress',
]);
export type MaintenancePushEventKind = z.infer<typeof MaintenancePushEventKindSchema>;

export const MaintenancePushEventSchema = z.object({
  kind: MaintenancePushEventKindSchema,
  projectId: z.string().nullable(),
  syncStatus: MaintenanceSyncStatusSchema.optional(),
  progress: MaintenanceSyncProgressSchema.optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type MaintenancePushEvent = z.infer<typeof MaintenancePushEventSchema>;

// ---------------------------------------------------------------------------
// Input / Output Schemas (Desktop IPC & Mobile Companion)
// ---------------------------------------------------------------------------

export const MaintenanceSnapshotInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128).nullable().optional(),
    todayDate: MaintenanceIsoDateSchema.optional(),
  })
  .optional();
export type MaintenanceSnapshotInput = z.infer<typeof MaintenanceSnapshotInputSchema>;

export const MaintenanceCreateProjectInputSchema = z.object({
  name: z.string().trim().min(1, '项目名称不能为空').max(120, '项目名称过长'),
  repoPath: MaintenanceSafePathSchema,
  slug: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, 'Slug 仅支持小写字母、数字及 ._-')
    .optional(),
  defaultBranch: MaintenanceBranchSchema.default('main'),
  trackerType: MaintenanceTrackerTypeSchema.default('none'),
  trackerTeamKey: z
    .string()
    .trim()
    .max(32)
    .regex(/^[A-Za-z0-9_-]*$/, 'Team Key 包含非法字符')
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null)),
  aiRunner: MaintenanceAiRunnerSchema.default('none'),
  aiModel: z
    .string()
    .trim()
    .max(96)
    .regex(/^(?!-)[A-Za-z0-9._:-]*$/, '模型名包含非法字符')
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null)),
  reviewFocus: z
    .string()
    .max(2000)
    .nullable()
    .optional()
    .transform((v) => {
      const trimmed = v?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : null;
    }),
  syncEnabled: z.boolean().default(true),
  syncCronTime: MaintenanceCronTimeSchema.optional(),
  syncCronTimes: MaintenanceCronTimesSchema.optional(),
  syncWeekdaysOnly: z.boolean().default(true),
  syncDaysOfWeek: MaintenanceDaysOfWeekSchema.optional(),
});
export type MaintenanceCreateProjectInput = z.input<typeof MaintenanceCreateProjectInputSchema>;

export const MaintenanceUpdateProjectInputSchema = z.object({
  projectId: MaintenanceIdSchema,
  name: z.string().trim().min(1, '项目名称不能为空').max(120).optional(),
  repoPath: MaintenanceSafePathSchema.optional(),
  defaultBranch: MaintenanceBranchSchema.optional(),
  trackerType: MaintenanceTrackerTypeSchema.optional(),
  trackerTeamKey: z
    .string()
    .trim()
    .max(32)
    .regex(/^[A-Za-z0-9_-]*$/, 'Team Key 包含非法字符')
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v && v.length > 0 ? v : null)),
  aiRunner: MaintenanceAiRunnerSchema.optional(),
  aiModel: z
    .string()
    .trim()
    .max(96)
    .regex(/^(?!-)[A-Za-z0-9._:-]*$/, '模型名包含非法字符')
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v && v.length > 0 ? v : null)),
  reviewFocus: z
    .string()
    .max(2000)
    .nullable()
    .optional()
    .transform((v) => {
      if (v === undefined) return undefined;
      const trimmed = v?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : null;
    }),
  syncEnabled: z.boolean().optional(),
  syncCronTime: MaintenanceCronTimeSchema.optional(),
  syncCronTimes: MaintenanceCronTimesSchema.optional(),
  syncWeekdaysOnly: z.boolean().optional(),
  syncDaysOfWeek: MaintenanceDaysOfWeekSchema.optional(),
});
export type MaintenanceUpdateProjectInput = z.input<typeof MaintenanceUpdateProjectInputSchema>;

export const MaintenancePickRepoResultSchema = z.discriminatedUnion('canceled', [
  z.object({ canceled: z.literal(true) }),
  z.object({
    canceled: z.literal(false),
    repoPath: z.string().min(1),
    name: z.string().min(1),
    defaultBranch: z.string().min(1),
    remoteUrl: z.string().nullable(),
    suggestedTrackerType: MaintenanceTrackerTypeSchema,
    isGitRepo: z.boolean(),
  }),
]);
export type MaintenancePickRepoResult = z.infer<typeof MaintenancePickRepoResultSchema>;

export const MaintenanceCreateItemInputSchema = z.object({
  projectId: MaintenanceIdSchema,
  title: z.string().trim().min(1, '标题不能为空').max(240, '标题过长'),
  summary: z.string().max(4000).default(''),
  standupLine: z.string().max(500).optional(),
  category: MaintenanceCategorySchema.default('feature'),
  priority: MaintenancePrioritySchema.default('P1'),
  effort: MaintenanceEffortSchema.default('M'),
  status: MaintenanceItemStatusSchema.default('backlog'),
  todayDate: MaintenanceIsoDateSchema.nullable().optional(),
  files: z.array(z.string().trim().min(1).max(512)).max(64).default([]),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
  externalIssueKey: z
    .string()
    .trim()
    .max(64)
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null)),
  externalIssueUrl: MaintenanceUrlOrNullSchema.optional(),
  prUrl: MaintenanceUrlOrNullSchema.optional(),
  notes: z
    .string()
    .max(4000)
    .nullable()
    .optional()
    .transform((v) => {
      const trimmed = v?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : null;
    }),
  sourceKind: MaintenanceSourceKindSchema.default('manual'),
  fingerprint: z.string().trim().min(1).max(128).optional(),
});
export type MaintenanceCreateItemInput = z.input<typeof MaintenanceCreateItemInputSchema>;

export const MaintenancePatchItemBodySchema = z.object({
  title: z.string().trim().min(1, '标题不能为空').max(240).optional(),
  summary: z.string().max(4000).optional(),
  standupLine: z.string().max(500).optional(),
  category: MaintenanceCategorySchema.optional(),
  priority: MaintenancePrioritySchema.optional(),
  effort: MaintenanceEffortSchema.optional(),
  status: MaintenanceItemStatusSchema.optional(),
  resolutionHint: MaintenanceResolutionHintSchema.optional(),
  resolutionCommit: z.string().trim().max(64).nullable().optional(),
  resolutionNote: z.string().max(1000).nullable().optional(),
  todayDate: MaintenanceIsoDateSchema.nullable().optional(),
  todayOrder: z.number().int().min(0).max(100_000).optional(),
  files: z.array(z.string().trim().min(1).max(512)).max(64).optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  externalIssueKey: z
    .string()
    .trim()
    .max(64)
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v && v.length > 0 ? v : null)),
  externalIssueUrl: MaintenanceUrlOrNullSchema.optional(),
  conflictNote: z.string().max(1000).nullable().optional(),
  prUrl: MaintenanceUrlOrNullSchema.optional(),
  notes: z
    .string()
    .max(4000)
    .nullable()
    .optional()
    .transform((v) => {
      if (v === undefined) return undefined;
      const trimmed = v?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : null;
    }),
});
export type MaintenancePatchItemBody = z.input<typeof MaintenancePatchItemBodySchema>;

export const MaintenancePatchItemInputSchema = MaintenancePatchItemBodySchema.extend({
  id: MaintenanceIdSchema,
});
export type MaintenancePatchItemInput = z.input<typeof MaintenancePatchItemInputSchema>;

export const MaintenanceReorderTodayInputSchema = z.object({
  projectId: MaintenanceIdSchema.nullable().optional(),
  orderedItemIds: z.array(MaintenanceIdSchema).min(1).max(500),
  todayDate: MaintenanceIsoDateSchema.optional(),
});
export type MaintenanceReorderTodayInput = z.input<typeof MaintenanceReorderTodayInputSchema>;

export const MaintenanceCarryoverInputSchema = z.object({
  projectId: MaintenanceIdSchema.nullable().optional(),
  itemIds: z.array(MaintenanceIdSchema).max(500).optional(),
  action: z.enum(['carryover', 'return_to_backlog']),
  todayDate: MaintenanceIsoDateSchema.optional(),
});
export type MaintenanceCarryoverInput = z.input<typeof MaintenanceCarryoverInputSchema>;

export const MaintenanceStandupInputSchema = z.object({
  projectId: MaintenanceIdSchema.nullable().optional(),
  format: MaintenanceStandupFormatSchema.default('compact'),
  prefix: z.string().max(500).optional(),
  todayDate: MaintenanceIsoDateSchema.optional(),
});
export type MaintenanceStandupInput = z.input<typeof MaintenanceStandupInputSchema>;

export const MaintenanceImportJsonFileInputSchema = z.union([
  MaintenanceIdSchema.transform((projectId) => ({ projectId })),
  z.object({
    projectId: MaintenanceIdSchema,
    dedupMode: MaintenanceImportDedupModeSchema.optional(),
    addToToday: z.boolean().optional(),
    sourceKind: MaintenanceSourceKindSchema.optional(),
  }),
]);
export type MaintenanceImportJsonFileInput =
  | string
  | {
      readonly projectId: string;
      readonly dedupMode?: MaintenanceImportDedupMode;
      readonly addToToday?: boolean;
      readonly sourceKind?: MaintenanceSourceKind;
    };

export const MaintenanceImportJsonInputSchema = z.object({
  projectId: MaintenanceIdSchema,
  rawJson: z.string().min(2, 'JSON 内容不能为空').max(5 * 1024 * 1024, 'JSON 内容超过 5 MB 上限'),
  dedupMode: MaintenanceImportDedupModeSchema.optional(),
  dryRun: z.boolean().optional(),
  addToToday: z.boolean().optional(),
  sourceKind: MaintenanceSourceKindSchema.optional(),
});
export type MaintenanceImportJsonInput = z.input<typeof MaintenanceImportJsonInputSchema>;

export const MaintenanceBatchPatchItemsInputSchema = z.object({
  itemIds: z.array(MaintenanceIdSchema).min(1, '至少选择一条任务').max(200),
  patch: MaintenancePatchItemBodySchema,
});
export type MaintenanceBatchPatchItemsInput = z.input<typeof MaintenanceBatchPatchItemsInputSchema>;

export const MaintenanceExportJsonInputSchema = z.object({
  projectId: MaintenanceIdSchema,
  includeClosed: z.boolean().default(false),
});
export type MaintenanceExportJsonInput = z.input<typeof MaintenanceExportJsonInputSchema>;

export const MaintenanceSetOpenApiEnabledInputSchema = z.object({
  enabled: z.boolean(),
});
export type MaintenanceSetOpenApiEnabledInput = z.input<
  typeof MaintenanceSetOpenApiEnabledInputSchema
>;

export const MaintenanceSyncAntigravityMcpInputSchema = z.object({
  action: z.enum(['install', 'uninstall']),
});
export type MaintenanceSyncAntigravityMcpInput = z.input<
  typeof MaintenanceSyncAntigravityMcpInputSchema
>;

export const MaintenanceTriggerSyncInputSchema = z.object({
  projectId: MaintenanceIdSchema,
  mode: MaintenanceSyncModeSchema.default('incremental'),
  focusOverride: z.string().trim().max(2000).optional(),
  auditLens: MaintenanceDeepAuditLensSchema.optional(),
  continueFromRunId: MaintenanceIdSchema.optional(),
});
export type MaintenanceTriggerSyncInput = z.input<typeof MaintenanceTriggerSyncInputSchema>;

export const MaintenanceListSyncRunsInputSchema = z.object({
  projectId: MaintenanceIdSchema,
  limit: z.number().int().min(1).max(100).default(20),
});
export type MaintenanceListSyncRunsInput = z.input<typeof MaintenanceListSyncRunsInputSchema>;

export const MaintenanceSetLinearKeyInputSchema = z.object({
  apiKey: z
    .string()
    .max(512, 'API Key 过长')
    .refine((v) => !/[\0\r\n]/.test(v), 'API Key 包含非法控制字符')
    .nullable(),
});
export type MaintenanceSetLinearKeyInput = z.input<typeof MaintenanceSetLinearKeyInputSchema>;

export const MaintenanceOpenRepoFileInputSchema = z.object({
  projectId: MaintenanceIdSchema,
  filePath: MaintenanceSafePathSchema,
  reveal: z.boolean().default(false),
});
export type MaintenanceOpenRepoFileInput = z.input<typeof MaintenanceOpenRepoFileInputSchema>;

export const MaintenanceHandoffAcpInputSchema = z.object({
  projectId: MaintenanceIdSchema,
  itemId: MaintenanceIdSchema.optional(),
  prompt: z.string().trim().min(1, '任务提示词不能为空').max(60_000),
  modelId: z.string().trim().min(1).max(128).optional(),
  modeId: z.string().trim().min(1).max(64).optional(),
});
export type MaintenanceHandoffAcpInput = z.input<typeof MaintenanceHandoffAcpInputSchema>;

// ---------------------------------------------------------------------------
// Discriminated Union IPC Result Types
// ---------------------------------------------------------------------------

export type MaintenanceProjectResult =
  | { readonly ok: true; readonly project: ProjectSummary }
  | { readonly ok: false; readonly message: string };

export type MaintenanceItemResult =
  | { readonly ok: true; readonly item: MaintenanceItem }
  | { readonly ok: false; readonly message: string };

export interface MaintenanceImportPreviewItem {
  readonly title: string;
  readonly standupLine: string;
  readonly priority: MaintenancePriority;
  readonly category: MaintenanceCategory;
  readonly effort: MaintenanceEffort;
  readonly action: 'add' | 'update';
}

export type MaintenanceImportResult =
  | {
      readonly ok: true;
      readonly projectId: string;
      readonly added: number;
      readonly updated: number;
      readonly skipped: number;
      readonly dryRun?: boolean;
      readonly addedItems?: readonly MaintenanceItem[];
      readonly updatedItems?: readonly MaintenanceItem[];
      readonly skippedItems?: readonly MaintenanceImportSkippedItem[];
      readonly previewItems?: readonly MaintenanceImportPreviewItem[];
      readonly canceled?: false;
    }
  | { readonly ok: false; readonly canceled?: boolean; readonly message: string };

export type MaintenanceBatchPatchResult =
  | {
      readonly ok: true;
      readonly updatedCount: number;
      readonly items: readonly MaintenanceItem[];
    }
  | { readonly ok: false; readonly message: string };

export type MaintenanceExportJsonResult =
  | {
      readonly ok: true;
      readonly projectId: string;
      readonly json: string;
      readonly itemCount: number;
    }
  | { readonly ok: false; readonly message: string };

export type MaintenanceOpenApiStatusResult =
  | { readonly ok: true; readonly status: MaintenanceOpenApiStatus }
  | { readonly ok: false; readonly message: string };

export type MaintenanceCarryoverResult =
  | { readonly ok: true; readonly affectedCount: number }
  | { readonly ok: false; readonly message: string };

export type MaintenanceStandupResult =
  | {
      readonly ok: true;
      readonly format: MaintenanceStandupFormat;
      readonly text: string;
      readonly itemCount: number;
    }
  | { readonly ok: false; readonly message: string };

export type MaintenanceTriggerSyncResult =
  | { readonly ok: true; readonly started: boolean; readonly message: string }
  | { readonly ok: false; readonly busy?: boolean; readonly message: string };

export type MaintenanceSyncRunsResult =
  | { readonly ok: true; readonly runs: MaintenanceSyncRun[] }
  | { readonly ok: false; readonly message: string };

export type MaintenanceLinearKeyStatusResult =
  | {
      readonly ok: true;
      readonly hasLinearApiKey: boolean;
      readonly status?: MaintenanceLinearAuthStatus;
    }
  | { readonly ok: false; readonly message: string };

export type MaintenanceLinearAuthResult =
  | {
      readonly ok: true;
      readonly status: MaintenanceLinearAuthStatus;
      readonly teams?: readonly MaintenanceLinearTeam[];
      readonly warning?: string;
    }
  | { readonly ok: false; readonly canceled?: boolean; readonly message: string };

export type MaintenanceLinearTeamsResult =
  | {
      readonly ok: true;
      readonly teams: readonly MaintenanceLinearTeam[];
      readonly warning?: string;
    }
  | { readonly ok: false; readonly message: string };

export type MaintenanceHandoffAcpResult =
  | { readonly ok: true; readonly sessionId: string; readonly promptSent: boolean }
  | { readonly ok: false; readonly message: string };

export type MaintenanceSyncProgressResult =
  | { readonly ok: true; readonly progress: MaintenanceSyncProgress | null }
  | { readonly ok: false; readonly message: string };

export type MaintenanceSnapshotResult =
  | ({ readonly ok: true } & MaintenanceBoardSnapshot)
  | { readonly ok: false; readonly message: string };

// ---------------------------------------------------------------------------
// Preload Bridge Namespace (window.spacefoldDesk.maintenance)
// ---------------------------------------------------------------------------

export interface SpacefoldDeskMaintenanceApi {
  getSnapshot: (input?: MaintenanceSnapshotInput) => Promise<MaintenanceSnapshotResult>;
  listProjects: () => Promise<ProjectSummary[]>;
  createProject: (input: MaintenanceCreateProjectInput) => Promise<MaintenanceProjectResult>;
  updateProject: (input: MaintenanceUpdateProjectInput) => Promise<MaintenanceProjectResult>;
  deleteProject: (projectId: string) => Promise<ActionResult>;
  pickRepoDir: () => Promise<MaintenancePickRepoResult>;
  importJsonFile: (input: MaintenanceImportJsonFileInput) => Promise<MaintenanceImportResult>;
  importJsonText: (input: MaintenanceImportJsonInput) => Promise<MaintenanceImportResult>;
  exportJson: (input: MaintenanceExportJsonInput) => Promise<MaintenanceExportJsonResult>;
  createItem: (input: MaintenanceCreateItemInput) => Promise<MaintenanceItemResult>;
  patchItem: (input: MaintenancePatchItemInput) => Promise<MaintenanceItemResult>;
  batchPatchItems: (
    input: MaintenanceBatchPatchItemsInput,
  ) => Promise<MaintenanceBatchPatchResult>;
  deleteItem: (itemId: string) => Promise<ActionResult>;
  reorderToday: (input: MaintenanceReorderTodayInput) => Promise<ActionResult>;
  carryoverItems: (input: MaintenanceCarryoverInput) => Promise<MaintenanceCarryoverResult>;
  getStandupText: (input?: MaintenanceStandupInput) => Promise<MaintenanceStandupResult>;
  triggerSync: (input: MaintenanceTriggerSyncInput) => Promise<MaintenanceTriggerSyncResult>;
  cancelSync: (projectId: string) => Promise<ActionResult>;
  listSyncRuns: (input: MaintenanceListSyncRunsInput) => Promise<MaintenanceSyncRunsResult>;
  getSyncProgress: (projectId: string) => Promise<MaintenanceSyncProgressResult>;
  getOpenApiStatus: () => Promise<MaintenanceOpenApiStatusResult>;
  setOpenApiEnabled: (
    input: MaintenanceSetOpenApiEnabledInput,
  ) => Promise<MaintenanceOpenApiStatusResult>;
  rotateOpenApiToken: () => Promise<MaintenanceOpenApiStatusResult>;
  syncAntigravityMcp: (
    input: MaintenanceSyncAntigravityMcpInput,
  ) => Promise<MaintenanceOpenApiStatusResult>;
  getLinearKeyStatus: () => Promise<MaintenanceLinearKeyStatusResult>;
  setLinearKey: (input: MaintenanceSetLinearKeyInput) => Promise<MaintenanceLinearKeyStatusResult>;
  getLinearAuthStatus: () => Promise<MaintenanceLinearAuthResult>;
  startLinearOAuth: () => Promise<MaintenanceLinearAuthResult>;
  cancelLinearOAuth: () => Promise<ActionResult>;
  disconnectLinear: () => Promise<MaintenanceLinearAuthResult>;
  listLinearTeams: () => Promise<MaintenanceLinearTeamsResult>;
  openRepoFile: (input: MaintenanceOpenRepoFileInput) => Promise<ActionResult>;
  handoffToAcp: (input: MaintenanceHandoffAcpInput) => Promise<MaintenanceHandoffAcpResult>;
  onEvent: (listener: (event: MaintenancePushEvent) => void) => () => void;
}
