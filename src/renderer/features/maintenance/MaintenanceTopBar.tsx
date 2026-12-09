import { memo, type ReactElement } from 'react';
import type {
  MaintenanceCategory,
  MaintenanceSyncProgress,
  ProjectSummary,
} from '../../../shared/maintenance-types';
import { CosmicIcon, SpacefoldButton, SpacefoldProgressBar } from '../../components/ui';
import {
  BACKLOG_STATUS_FILTERS,
  MAINTENANCE_CATEGORIES,
  formatIsoRelativeTime,
  type BacklogStatusFilter,
} from './maintenance-ui-utils';

export interface BacklogFilterCounts {
  readonly open: number;
  readonly p0: number;
  readonly suspected_fixed: number;
  readonly done: number;
  readonly ignored: number;
}

export interface MaintenanceTopBarProps {
  readonly projects: readonly ProjectSummary[];
  readonly selectedProject: ProjectSummary | null;
  readonly statusFilter: BacklogStatusFilter;
  readonly categoryFilter: MaintenanceCategory | null;
  readonly searchQuery: string;
  readonly counts: BacklogFilterCounts;
  readonly syncing: boolean;
  readonly syncBusy: boolean;
  readonly syncProgress: MaintenanceSyncProgress | null;
  readonly openApiRunning?: boolean;
  readonly onSelectProject: (projectId: string) => void;
  readonly onSelectStatusFilter: (filter: BacklogStatusFilter) => void;
  readonly onSelectCategoryFilter: (category: MaintenanceCategory | null) => void;
  readonly onChangeSearchQuery: (query: string) => void;
  readonly onTriggerSync: () => void;
  readonly onTriggerDeepSync: () => void;
  readonly onCancelSync: () => void;
  readonly onOpenSyncProgress: () => void;
  readonly onOpenImportModal: () => void;
  readonly onOpenOpenApiModal: () => void;
  readonly onOpenAddProjectModal: () => void;
  readonly onOpenSettingsModal: () => void;
}

export const MaintenanceTopBar = memo(function MaintenanceTopBar({
  projects,
  selectedProject,
  statusFilter,
  categoryFilter,
  searchQuery,
  counts,
  syncing,
  syncBusy,
  syncProgress,
  openApiRunning = false,
  onSelectProject,
  onSelectStatusFilter,
  onSelectCategoryFilter,
  onChangeSearchQuery,
  onTriggerSync,
  onTriggerDeepSync,
  onCancelSync,
  onOpenSyncProgress,
  onOpenImportModal,
  onOpenOpenApiModal,
  onOpenAddProjectModal,
  onOpenSettingsModal,
}: MaintenanceTopBarProps): ReactElement {
  const shortCommit = selectedProject?.lastSyncedCommit
    ? selectedProject.lastSyncedCommit.slice(0, 7)
    : null;
  const syncTimeLabel = formatIsoRelativeTime(selectedProject?.lastSyncedAt);

  return (
    <header className="relative shrink-0 border-b border-[var(--sf-border-subtle)] bg-[var(--sf-topbar)]">
      {/* Row 1: Project switcher / repo meta + primary actions */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
          {projects.length === 1 && selectedProject ? (
            <div className="inline-flex min-w-0 items-center gap-2 rounded-xl border border-[var(--sf-border)] bg-sf-elevated px-2.5 py-1 text-xs">
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  selectedProject.lastSyncStatus === 'error'
                    ? 'bg-sf-crimson'
                    : syncing
                      ? 'bg-sf-amber sf-orb-pulse'
                      : 'bg-sf-emerald'
                }`}
              />
              <span className="truncate font-semibold text-sf-text">{selectedProject.name}</span>
              <span className="rounded-md bg-sf-recessed px-1.5 py-0.5 font-mono text-[10.5px] text-sf-muted">
                {selectedProject.defaultBranch}
              </span>
              {shortCommit ? (
                <span className="font-mono text-[10.5px] text-sf-muted/85">{shortCommit}</span>
              ) : null}
              <span className="text-[11px] text-sf-muted whitespace-nowrap">· {syncTimeLabel}</span>
            </div>
          ) : projects.length >= 2 ? (
            <div className="flex min-w-0 items-center gap-2">
              <div
                role="tablist"
                aria-label="维护仓库切换"
                className="flex items-center gap-1 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-0.5"
              >
                {projects.map((project) => {
                  const active = selectedProject?.id === project.id;
                  return (
                    <button
                      key={project.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => onSelectProject(project.id)}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-sf-elevated text-sf-text shadow-sm border border-[var(--sf-border-strong)]'
                          : 'border border-transparent text-sf-muted hover:text-sf-text'
                      }`}
                    >
                      <span className="max-w-[140px] truncate">{project.name}</span>
                      {project.suspectedFixedCount > 0 ? (
                        <span className="rounded-full bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-sf-amber sf-tabular">
                          {project.suspectedFixedCount}
                        </span>
                      ) : project.backlogCount > 0 ? (
                        <span className="rounded-full bg-sf-recessed px-1.5 py-0.5 text-[10px] leading-none text-sf-muted sf-tabular">
                          {project.backlogCount}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              {selectedProject ? (
                <span className="hidden items-center gap-1.5 text-[11px] text-sf-muted lg:inline-flex whitespace-nowrap">
                  <span className="font-mono">{selectedProject.defaultBranch}</span>
                  {shortCommit ? <span className="font-mono opacity-75">@{shortCommit}</span> : null}
                  <span>· {syncTimeLabel}</span>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap shrink-0 items-center gap-1.5">
          {selectedProject ? (
            syncing || syncProgress?.status === 'running' ? (
              <>
                <button
                  type="button"
                  onClick={onOpenSyncProgress}
                  title={syncProgress?.currentAction || '查看实时同步与 Agent 深挖处理进度'}
                  className="inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-lg border border-sf-amber/35 bg-[var(--sf-amber-soft)] px-2.5 text-[11.5px] font-medium text-sf-amber transition-colors hover:border-sf-amber/60"
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-sf-amber sf-orb-pulse" />
                  <span className="truncate">
                    {syncProgress?.currentAction
                      ? `进度 · ${syncProgress.currentAction}`
                      : '查看审阅进度'}
                  </span>
                </button>
                <SpacefoldButton
                  variant="danger"
                  size="xs"
                  icon="closeX"
                  disabled={syncBusy}
                  onClick={onCancelSync}
                >
                  取消同步
                </SpacefoldButton>
              </>
            ) : (
              <>
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="orbitalSync"
                  loading={syncBusy}
                  title="拉取远端增量提交、核销疑似已解决条目并扫描外部工单冲突"
                  onClick={onTriggerSync}
                >
                  立即同步
                </SpacefoldButton>
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="sparkle"
                  disabled={syncBusy}
                  title="打开全仓深挖确认框，可指定本次关注方向与 AI 审阅工具"
                  onClick={onTriggerDeepSync}
                >
                  全仓深挖
                </SpacefoldButton>
                {syncProgress ? (
                  <button
                    type="button"
                    onClick={onOpenSyncProgress}
                    title="查看最近一轮 Agent 处理日志与结果，并可基于本轮继续深挖"
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-elevated px-2.5 text-[11.5px] font-medium text-sf-muted transition-colors hover:border-[var(--sf-border-strong)] hover:text-sf-text whitespace-nowrap"
                  >
                    <span>本轮进度</span>
                    {syncProgress.stats.itemsAdded > 0 ? (
                      <span className="rounded-full bg-[var(--sf-emerald-soft)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-sf-emerald sf-tabular">
                        +{syncProgress.stats.itemsAdded}
                      </span>
                    ) : null}
                  </button>
                ) : null}
              </>
            )
          ) : null}
          {selectedProject ? (
            <>
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="fileUpload"
                title="增量导入本地 JSON 文件或粘贴 Agent 输出（支持语义去重与预览）"
                onClick={onOpenImportModal}
              >
                导入清单
              </SpacefoldButton>
              <button
                type="button"
                onClick={onOpenOpenApiModal}
                title={
                  openApiRunning
                    ? '本机开放接口与 MCP 运行中，点击查看 Antigravity 直连配置'
                    : '配置本机开放接口与 MCP，方便从 Antigravity 一键同步发现的问题'
                }
                className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-elevated px-2.5 text-[11.5px] font-medium text-sf-text transition-colors hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft whitespace-nowrap"
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    openApiRunning ? 'bg-sf-emerald' : 'bg-sf-muted/60'
                  }`}
                />
                <span>开放接口</span>
              </button>
            </>
          ) : null}
          <SpacefoldButton
            variant="secondary"
            size="xs"
            icon="plus"
            onClick={onOpenAddProjectModal}
          >
            添加仓库
          </SpacefoldButton>
          {selectedProject ? (
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="astrolabe"
              onClick={onOpenSettingsModal}
            >
              同步设置
            </SpacefoldButton>
          ) : null}
        </div>
      </div>

      {/* Row 2: Status filters + category pills + search */}
      {selectedProject ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sf-border-subtle)] px-5 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <div
              role="tablist"
              aria-label="任务状态筛选"
              className="flex items-center gap-1 overflow-x-auto"
            >
              {BACKLOG_STATUS_FILTERS.map((tab) => {
                const active = statusFilter === tab.id;
                const badge = counts[tab.id];
                const emphasize = tab.id === 'suspected_fixed' && badge > 0;
                const emphasizeP0 = tab.id === 'p0' && badge > 0;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => onSelectStatusFilter(tab.id)}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition-colors ${
                      active
                        ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                        : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                    }`}
                  >
                    <span>{tab.label}</span>
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none sf-tabular ${
                        emphasize
                          ? 'bg-[var(--sf-amber-soft)] text-sf-amber font-semibold'
                          : emphasizeP0
                            ? 'bg-[var(--sf-crimson-soft)] text-sf-crimson font-semibold'
                            : active
                              ? 'bg-sf-accent-soft text-sf-text'
                              : 'bg-sf-recessed text-sf-muted'
                      }`}
                    >
                      {badge}
                    </span>
                  </button>
                );
              })}
            </div>

            <span
              aria-hidden="true"
              className="mx-1 hidden h-3.5 w-px bg-[var(--sf-border-subtle)] sm:inline-block"
            />

            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="分类筛选">
              {MAINTENANCE_CATEGORIES.map((cat) => {
                const active = categoryFilter === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelectCategoryFilter(active ? null : cat.id)}
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                      active
                        ? 'border-[var(--sf-border-strong)] bg-sf-text text-[var(--sf-on-accent)]'
                        : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted hover:border-[var(--sf-border)] hover:text-sf-text'
                    }`}
                  >
                    {cat.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="relative w-full sm:w-52 shrink-0">
            <CosmicIcon
              glyph="search"
              size={13}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sf-muted"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => onChangeSearchQuery(e.target.value)}
              placeholder="搜索标题、早会口径、文件、标签…"
              aria-label="搜索维护任务"
              className="sf-input h-7 w-full rounded-lg pl-7 pr-7 text-xs"
            />
            {searchQuery.length > 0 ? (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => onChangeSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-sf-muted hover:text-sf-text"
              >
                <CosmicIcon glyph="closeX" size={12} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <SpacefoldProgressBar
        active={syncing || syncProgress?.status === 'running'}
        className="absolute inset-x-0 bottom-0 rounded-none"
      />
    </header>
  );
});
