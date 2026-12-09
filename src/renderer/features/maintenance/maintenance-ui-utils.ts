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
  MaintenanceOpenApiStatus,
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
  external_api: '外部接入',
};

export type BacklogSortMode = 'priority' | 'recent';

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
  options: { readonly openApiRunning?: boolean; readonly discoveryFilePath?: string } = {},
): string {
  const lines: string[] = [];
  lines.push(`请协助处理以下工程维护任务：`);
  if (project) {
    lines.push(`- 仓库：${project.name}（分支：${project.defaultBranch}）`);
    lines.push(`- 路径：${project.repoPath}`);
  }
  lines.push(`- 任务 ID：${item.id}`);
  lines.push(`- 标题：[${item.priority} / ${CATEGORY_LABEL_MAP[item.category]} / ${item.effort}] ${item.title}`);
  const standupInfo = resolveStandupDisplay(item);
  if (standupInfo.isCustomized) {
    lines.push(`- 早会口径：${standupInfo.text}`);
  }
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
  if (item.prUrl) {
    lines.push(`- 关联 PR：${item.prUrl}`);
  }
  if (item.conflictNote) {
    lines.push(`- 协作提示：${item.conflictNote}`);
  }
  if (item.notes && item.notes.trim().length > 0) {
    lines.push(`- 个人备注：${item.notes.trim()}`);
  }
  lines.push(`\n请先核实上述文件与当前代码状态，再给出简洁方案并推进修复与验证。`);
  if (options.openApiRunning) {
    const discoveryPath = options.discoveryFilePath || '~/.config/spacefold-desk/maintenance-api.json';
    lines.push(
      `如已接入 Spacefold Maintenance MCP（调用 maintenance_update_item，或通过本地开放接口 ${discoveryPath}），开始处理时请将任务 ${item.id} 更新为 in_progress，修复验证完成后标记为 done 并回写 resolutionCommit / prUrl / resolutionNote。`,
    );
  }
  return lines.join('\n');
}

export function buildMcpStdioConfigSnippet(
  bridgeScriptPath: string | null,
  nodeExecutablePath?: string | null,
): string {
  const scriptPath =
    bridgeScriptPath || '/Applications/Spacefold Desk.app/Contents/Resources/scripts/maintenance-mcp-bridge.mjs';
  const nodeCommand = nodeExecutablePath?.trim() || 'node';
  return JSON.stringify(
    {
      mcpServers: {
        'spacefold-maintenance': {
          command: nodeCommand,
          args: [scriptPath],
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpHttpConfigSnippet(
  openApiStatus: MaintenanceOpenApiStatus | null,
  includeToken: boolean = false,
): string {
  const mcpUrl = openApiStatus?.mcpUrl ?? 'http://127.0.0.1:19489/mcp';
  const tokenVal =
    includeToken && openApiStatus?.token ? openApiStatus.token : '<YOUR_SPACEFOLD_MAINTENANCE_TOKEN>';
  return JSON.stringify(
    {
      mcpServers: {
        'spacefold-maintenance': {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenVal}`,
          },
        },
      },
    },
    null,
    2,
  );
}

export function buildAntigravitySyncPrompt(
  project: ProjectSummary | null,
  openApiStatus: MaintenanceOpenApiStatus | null,
): string {
  const repoHint = project
    ? `目标仓库：${project.name}（slug: ${project.slug}，repoPath: ${project.repoPath}）`
    : '目标仓库：当前工作区仓库（传入 repoPath 自动匹配）';
  const discoveryPath =
    openApiStatus?.discoveryFilePath || '~/.config/spacefold-desk/maintenance-api.json';
  const baseUrl = openApiStatus?.baseUrl || 'http://127.0.0.1:19489';

  return [
    '请把我们刚才排查发现的问题/优化点，增量同步到 Spacefold Desk 维护看板：',
    `- ${repoHint}`,
    '- 如已连接 `spacefold-maintenance` MCP：先调用 `maintenance_list_items` 检查已有条目避免重复，再调用 `maintenance_ingest_issues` 增量入库。',
    `- 如未配置 MCP：直接读取本机 ${discoveryPath} 中的 \`url\` 与 \`token\`，向 \`POST ${baseUrl}/api/v1/open/maintenance/ingest\` 发送 Bearer 鉴权请求。`,
    '- 字段要求：每条包含技术向 `title`、Markdown 3 要点 `summary`（现状与证据/缺口或风险/建议方案）、`category`、`priority`（P0/P1/P2）、`effort`（S/M/L）、真实存在的 `files`，以及面向产品/用户的 15~30 字 `standupLine`（禁止出现文件名、函数名、变量名或代码标识符）。',
  ].join('\n');
}

function shellDoubleQuote(value: string): string {
  return `"${value.replace(/([\\"$`])/g, '\\$1')}"`;
}

export function buildOpenApiCurlSnippet(
  project: ProjectSummary | null,
  openApiStatus: MaintenanceOpenApiStatus | null,
): string {
  const discoveryPath =
    openApiStatus?.discoveryFilePath || '~/.config/spacefold-desk/maintenance-api.json';
  const nodeBin = openApiStatus?.nodeExecutablePath?.trim() || 'node';
  const repoAssign = project
    ? `REPO_PATH=${shellDoubleQuote(project.repoPath)}`
    : 'REPO_PATH="$(pwd)"';

  return [
    `# 自动读取本机 0600 发现文件（免硬编码端口与 Token，安全转义仓库路径）`,
    `API_CFG=${shellDoubleQuote(discoveryPath)}`,
    `API_URL=$(${shellDoubleQuote(nodeBin)} -pe "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).url" "$API_CFG")`,
    `API_TOKEN=$(${shellDoubleQuote(nodeBin)} -pe "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).token" "$API_CFG")`,
    repoAssign,
    '',
    `PAYLOAD=$(${shellDoubleQuote(nodeBin)} -e 'console.log(JSON.stringify({`,
    `  repoPath: process.argv[1],`,
    `  dedupMode: "semantic",`,
    `  verifyFiles: true,`,
    `  items: [{`,
    `    title: "为 Webhook 回调增加幂等键校验",`,
    `    standupLine: "保障外部回调幂等处理，避免并发重试触发重复入账",`,
    `    summary: "- **现状与证据**：入口缺少幂等键去重\\n- **缺口或风险**：网络超时重试可能双写\\n- **建议方案**：增加唯一键约束与幂等缓存",`,
    `    category: "reliability",`,
    `    priority: "P1",`,
    `    effort: "M",`,
    `    files: ["src/server/webhook.ts"],`,
    `    tags: ["idempotency"]`,
    `  }]`,
    `}))' "$REPO_PATH")`,
    '',
    `curl -sS -X POST "$API_URL/api/v1/open/maintenance/ingest" \\`,
    `  -H "Authorization: Bearer $API_TOKEN" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  --data-binary "$PAYLOAD"`,
  ].join('\n');
}

export function buildAgentJsonFormatPrompt(): string {
  return [
    '请把你刚才发现的代码问题或增强建议整理为一个严格 JSON 数组，方便增量导入 Spacefold 维护看板：',
    '```json',
    '[',
    '  {',
    '    "title": "简明技术标题（面向工程师）",',
    '    "standupLine": "15-30字产品/用户价值早会口径（禁止文件名、函数名、代码标识符）",',
    '    "summary": "- **现状与证据**：...\\n- **缺口或风险**：...\\n- **建议方案**：...",',
    '    "category": "security | cost | feature | performance | reliability | structure | bug",',
    '    "priority": "P0 | P1 | P2",',
    '    "effort": "S | M | L",',
    '    "files": ["relative/path/to/file.ts"],',
    '    "tags": ["tag"]',
    '  }',
    ']',
    '```',
  ].join('\n');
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

export function sortBacklogItems(
  items: readonly MaintenanceItem[],
  mode: BacklogSortMode = 'priority',
): MaintenanceItem[] {
  return [...items].sort((a, b) => {
    if (mode === 'recent') {
      const updatedDiff = b.updatedAt.localeCompare(a.updatedAt);
      if (updatedDiff !== 0) {
        return updatedDiff;
      }
      return PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
    }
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

export interface ScheduleHistoryDayGroup {
  readonly date: string;
  readonly heading: string;
  readonly isToday: boolean;
  readonly items: readonly MaintenanceItem[];
  readonly doneCount: number;
  readonly totalCount: number;
}

function resolveItemHistoryDate(item: MaintenanceItem): string | null {
  if (
    item.todayDate &&
    (item.status === 'today' || item.status === 'in_progress' || item.status === 'done')
  ) {
    return item.todayDate;
  }
  if (item.status === 'done' && item.completedAt) {
    const parsed = new Date(item.completedAt);
    if (!Number.isNaN(parsed.getTime())) {
      return getLocalIsoDate(parsed);
    }
  }
  return null;
}

export function groupScheduleHistoryByDate(
  items: readonly MaintenanceItem[],
  todayDate: string,
): ScheduleHistoryDayGroup[] {
  const byDate = new Map<string, MaintenanceItem[]>();
  for (const item of items) {
    const dateKey = resolveItemHistoryDate(item);
    if (!dateKey) continue;
    const bucket = byDate.get(dateKey);
    if (bucket) {
      bucket.push(item);
    } else {
      byDate.set(dateKey, [item]);
    }
  }

  return Array.from(byDate.entries())
    .sort(([dateA], [dateB]) => dateB.localeCompare(dateA))
    .map(([date, bucket]) => {
      const sorted = sortTodayItemsForDisplay(bucket);
      const doneCount = sorted.filter((i) => i.status === 'done').length;
      return {
        date,
        heading: formatLocalizedTodayHeading(date),
        isToday: date === todayDate,
        items: sorted,
        doneCount,
        totalCount: sorted.length,
      };
    });
}

export function formatDayStandupText(
  day: ScheduleHistoryDayGroup,
  format: MaintenanceStandupFormat,
): string {
  const issueSuffix = (item: MaintenanceItem): string =>
    item.externalIssueKey ? ` (${item.externalIssueKey})` : '';
  const lineOf = (item: MaintenanceItem): string => item.standupLine.trim() || item.title;

  if (day.items.length === 0) {
    return day.isToday ? `${day.date} 今日暂无安排任务` : `${day.date} 暂无安排任务`;
  }

  if (format === 'compact') {
    const label = day.isToday ? '今日安排' : '安排';
    const lines = [`${day.date} ${label}（${day.doneCount}/${day.totalCount} 已完成）`];
    for (const item of day.items) {
      const badge =
        item.status === 'done'
          ? '[已完成]'
          : item.status === 'in_progress'
            ? '[进行中]'
            : '[计划]';
      lines.push(`- ${badge} ${lineOf(item)}${issueSuffix(item)}`);
    }
    return lines.join('\n');
  }

  if (format === 'detailed') {
    const lines = [`${day.date} 工程进度同步（已完成 ${day.doneCount}/${day.totalCount}）`];
    const sections = [
      { label: '进行中', list: day.items.filter((i) => i.status === 'in_progress') },
      { label: day.isToday ? '今日计划' : '计划中', list: day.items.filter((i) => i.status === 'today') },
      { label: '已完成', list: day.items.filter((i) => i.status === 'done') },
    ] as const;
    for (const section of sections) {
      if (section.list.length === 0) continue;
      lines.push('', `${section.label} (${section.list.length})：`);
      for (const item of section.list) {
        const lineText = lineOf(item);
        lines.push(`• [${item.priority}/${item.effort}] ${lineText}${issueSuffix(item)}`);
        if (item.summary.trim().length > 0 && item.summary.trim() !== lineText) {
          lines.push(`  说明：${item.summary.trim().slice(0, 200)}`);
        }
        if (item.files.length > 0) {
          lines.push(`  文件：${item.files.slice(0, 4).join(', ')}`);
        }
      }
    }
    return lines.join('\n');
  }

  const lines = [`### ${day.date} Standup (${day.doneCount}/${day.totalCount})`, ''];
  for (const item of day.items) {
    const checkbox = item.status === 'done' ? '[x]' : '[ ]';
    const activeMark = item.status === 'in_progress' ? ' **(进行中)**' : '';
    const filesPart =
      item.files.length > 0
        ? ` — ${item.files
            .slice(0, 3)
            .map((f) => `\`${f}\``)
            .join(', ')}`
        : '';
    lines.push(
      `- ${checkbox} **${item.priority}** ${lineOf(item)}${activeMark}${issueSuffix(item)}${filesPart}`,
    );
  }
  return lines.join('\n');
}

export interface StandupDisplayInfo {
  readonly text: string;
  readonly isCustomized: boolean;
}

export function resolveStandupDisplay(
  item: Pick<MaintenanceItem, 'title' | 'standupLine'>,
): StandupDisplayInfo {
  const title = item.title.trim();
  const standup = item.standupLine.trim();
  const isCustomized = standup.length > 0 && standup !== title;
  return {
    text: isCustomized ? standup : title,
    isCustomized,
  };
}

export function formatMultiDayStandupAuditMarkdown(
  days: readonly ScheduleHistoryDayGroup[],
  projectName?: string | null,
): string {
  const recent = days.slice(0, 14);
  const title = projectName ? `# ${projectName} 历史安排与早会口径复盘` : '# 历史安排与早会口径复盘';
  const lines: string[] = [
    title,
    '',
    '用于对比原始技术任务标题与早会汇报口径，便于优化后续早会表达（去技术行话、突出业务与结果价值）：',
  ];

  for (const day of recent) {
    lines.push(
      '',
      `## ${day.date}（${day.heading}${day.isToday ? ' · 今天' : ''}，已完成 ${day.doneCount}/${day.totalCount}）`,
    );
    for (const item of day.items) {
      const badge =
        item.status === 'done'
          ? '已完成'
          : item.status === 'in_progress'
            ? '进行中'
            : '计划中';
      const standupInfo = resolveStandupDisplay(item);
      lines.push(`- [${badge}][${item.priority}] **早会口径**：${standupInfo.text}`);
      if (standupInfo.isCustomized) {
        lines.push(`  - 技术原标题：${item.title}`);
      } else {
        lines.push(`  - （当前直接沿用技术标题，可考虑润色为结果导向的早会口径）`);
      }
    }
  }
  return lines.join('\n');
}
