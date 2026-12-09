import {
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  clampAgyEffortForModel,
  stripAgyEffortSuffix,
  type AgyEffortLevel,
} from '../../../shared/constants';
import type {
  MaintenanceAiRunner,
  MaintenanceBoardSnapshot,
  MaintenanceCategory,
  MaintenanceEffort,
  MaintenanceItem,
  MaintenancePriority,
  MaintenanceStandupFormat,
  MaintenanceTrackerType,
  ProjectSummary,
} from '../../../shared/maintenance-types';
import type { StatusTone } from '../../components/ui';
import { formatRelativeTime } from '../../lib/bridge';

export type BacklogStatusFilter =
  | 'open'
  | 'p0'
  | 'suspected_fixed'
  | 'done'
  | 'ignored';

export interface StatusFilterSpec {
  readonly id: BacklogStatusFilter;
  readonly label: string;
}

export const BACKLOG_STATUS_FILTERS: readonly StatusFilterSpec[] = [
  { id: 'open', label: '全部待选' },
  { id: 'p0', label: 'P0 紧急' },
  { id: 'suspected_fixed', label: '疑似已解决' },
  { id: 'done', label: '已完成' },
  { id: 'ignored', label: '已忽略' },
];

export interface CategorySpec {
  readonly id: MaintenanceCategory;
  readonly label: string;
  readonly tone: StatusTone;
}

export const MAINTENANCE_CATEGORIES: readonly CategorySpec[] = [
  { id: 'security', label: '安全', tone: 'crimson' },
  { id: 'cost', label: '降本', tone: 'amber' },
  { id: 'feature', label: '功能体验', tone: 'neutral' },
  { id: 'performance', label: '性能', tone: 'amber' },
  { id: 'reliability', label: '稳定性', tone: 'emerald' },
  { id: 'structure', label: '结构', tone: 'neutral' },
  { id: 'bug', label: '缺陷', tone: 'crimson' },
];

export const CATEGORY_LABEL_MAP: Readonly<Record<MaintenanceCategory, string>> = {
  security: '安全',
  cost: '降本',
  feature: '功能体验',
  performance: '性能',
  reliability: '稳定性',
  structure: '结构',
  bug: '缺陷',
};

export const CATEGORY_TONE_MAP: Readonly<Record<MaintenanceCategory, StatusTone>> = {
  security: 'crimson',
  cost: 'amber',
  feature: 'neutral',
  performance: 'amber',
  reliability: 'emerald',
  structure: 'neutral',
  bug: 'crimson',
};

export const PRIORITY_ORDER: Readonly<Record<MaintenancePriority, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

export const EFFORT_LABELS: Readonly<Record<MaintenanceEffort, string>> = {
  S: 'S · 短平快',
  M: 'M · 中等',
  L: 'L · 较复杂',
};

export const SOURCE_KIND_LABELS: Readonly<Record<MaintenanceItem['sourceKind'], string>> = {
  seed: '清单导入',
  incremental_sync: '增量同步',
  deep_audit: '全仓深挖',
  manual: '手动创建',
};

export interface StandupPresetSpec {
  readonly id: MaintenanceStandupFormat;
  readonly label: string;
  readonly desc: string;
}

export const STANDUP_PRESETS: readonly StandupPresetSpec[] = [
  { id: 'compact', label: '简明早会版', desc: '单行编号清单，适合口头/群聊同步' },
  { id: 'detailed', label: '详细进度版', desc: '按状态分组（进行中/待办/已完成）' },
  { id: 'markdown', label: 'Markdown 清单版', desc: '带复选框与优先级标记，适合文档留档' },
];

export const AI_RUNNER_OPTIONS: readonly {
  readonly id: MaintenanceAiRunner;
  readonly label: string;
  readonly desc: string;
}[] = [
  { id: 'none', label: '关闭 AI（零 Token）', desc: '仅做 Git 核销提示与外部工单冲突检测' },
  { id: 'agy', label: 'Antigravity (agy)', desc: '只读沙盒增量审阅新增 commit diff' },
  { id: 'codex', label: 'Codex CLI', desc: '使用本地 codex 只读模式审阅' },
  { id: 'claude', label: 'Claude Code', desc: '使用本地 claude CLI 无头模式审阅' },
];

export const TRACKER_OPTIONS: readonly {
  readonly id: MaintenanceTrackerType;
  readonly label: string;
  readonly desc: string;
}[] = [
  { id: 'none', label: '不连接外部工单', desc: '仅维护本地看板，不执行外部工单探测' },
  { id: 'github', label: 'GitHub PR（零配置 gh）', desc: '复用本机 gh CLI 探测开放 PR 冲突' },
  { id: 'linear', label: 'Linear（一键授权 / Key）', desc: '浏览器 OAuth 一键登录或 API Key，探测团队活跃工单' },
];

export function getLocalIsoDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatIsoRelativeTime(iso: string | null | undefined): string {
  if (!iso) {
    return '尚未同步';
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return '尚未同步';
  }
  return formatRelativeTime(ms);
}

export function formatLocalizedTodayHeading(todayDate: string): string {
  const parts = todayDate.split('-').map((n) => Number(n));
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) {
    return todayDate;
  }
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) {
    return todayDate;
  }
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
  const weekday = weekdays[date.getDay()] ?? '';
  return `${month}月${day}日 · ${weekday}`;
}

export function parseAgyModelAndEffort(rawAiModel: string | null | undefined): {
  readonly model: string;
  readonly effort: AgyEffortLevel;
} {
  if (!rawAiModel || rawAiModel.trim().length === 0) {
    return { model: DEFAULT_SLACK_AGY_MODEL, effort: DEFAULT_SLACK_AGY_EFFORT };
  }
  const trimmed = rawAiModel.trim();
  const match = /-(low|medium|high|xhigh)$/i.exec(trimmed);
  const baseModel = stripAgyEffortSuffix(trimmed);
  const rawEffort = match?.[1]?.toLowerCase();
  const effortCandidate: AgyEffortLevel =
    rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' || rawEffort === 'xhigh'
      ? rawEffort
      : DEFAULT_SLACK_AGY_EFFORT;
  return {
    model: baseModel,
    effort: clampAgyEffortForModel(baseModel, effortCandidate),
  };
}

export function encodeAgyModelAndEffort(model: string, effort: AgyEffortLevel): string {
  const cleanModel = stripAgyEffortSuffix(model);
  const clamped = clampAgyEffortForModel(cleanModel, effort);
  return `${cleanModel}-${clamped}`;
}

export function buildMaintenanceHandoffPrompt(
  project: ProjectSummary | null,
  item: MaintenanceItem,
): string {
  const lines: string[] = [];
  lines.push(`请协助处理以下工程维护任务：`);
  if (project) {
    lines.push(`- 仓库：${project.name}（分支：${project.defaultBranch}）`);
    lines.push(`- 路径：${project.repoPath}`);
  }
  lines.push(`- 标题：[${item.priority} / ${CATEGORY_LABEL_MAP[item.category]} / ${item.effort}] ${item.title}`);
  if (item.summary.trim().length > 0) {
    lines.push(`- 背景说明：\n${item.summary.trim()}`);
  }
  if (item.files.length > 0) {
    lines.push(`- 关联文件：\n${item.files.map((f) => `  - ${f}`).join('\n')}`);
  }
  if (item.externalIssueKey) {
    lines.push(
      `- 关联工单：${item.externalIssueKey}${item.externalIssueUrl ? ` (${item.externalIssueUrl})` : ''}`,
    );
  }
  if (item.conflictNote) {
    lines.push(`- 协作提示：${item.conflictNote}`);
  }
  if (item.notes && item.notes.trim().length > 0) {
    lines.push(`- 个人备注：${item.notes.trim()}`);
  }
  lines.push(`\n请先核实上述文件与当前代码状态，再给出简洁方案并推进修复与验证。`);
  return lines.join('\n');
}

export function sortTodayItemsForDisplay(items: readonly MaintenanceItem[]): MaintenanceItem[] {
  return [...items].sort((a, b) => {
    const aDone = a.status === 'done' ? 1 : 0;
    const bDone = b.status === 'done' ? 1 : 0;
    if (aDone !== bDone) {
      return aDone - bDone;
    }
    if (a.todayOrder !== b.todayOrder) {
      return a.todayOrder - b.todayOrder;
    }
    return PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
  });
}

export function sortBacklogItems(items: readonly MaintenanceItem[]): MaintenanceItem[] {
  return [...items].sort((a, b) => {
    const prioDiff = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
    if (prioDiff !== 0) {
      return prioDiff;
    }
    const hintA = a.resolutionHint === 'suspected_fixed' ? 0 : 1;
    const hintB = b.resolutionHint === 'suspected_fixed' ? 0 : 1;
    if (hintA !== hintB) {
      return hintA - hintB;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function computeAttentionBadgeCount(snapshot: MaintenanceBoardSnapshot | null): number {
  if (!snapshot) {
    return 0;
  }
  const suspected = snapshot.projects.reduce((acc, p) => acc + p.suspectedFixedCount, 0);
  const p0Open = snapshot.projects.reduce((acc, p) => acc + (p.p0OpenCount ?? 0), 0);
  const carryover = snapshot.carryoverItems.length;
  return suspected + p0Open + carryover;
}

export interface MaintenanceHandoffPayload {
  readonly project: ProjectSummary | null;
  readonly item: MaintenanceItem;
  readonly prompt: string;
}
