import { memo, useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import type { MaintenanceItem } from '../../../shared/maintenance-types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  StatusPill,
} from '../../components/ui';
import { ImMarkdownContent } from '../im/im-markdown';
import {
  CATEGORY_LABEL_MAP,
  CATEGORY_TONE_MAP,
  EFFORT_LABELS,
  SOURCE_KIND_LABELS,
  resolveStandupDisplay,
  type BacklogStatusFilter,
} from './maintenance-ui-utils';

export interface MaintenanceBacklogPaneProps {
  readonly items: readonly MaintenanceItem[];
  readonly totalProjectItemsCount: number;
  readonly todayDate: string;
  readonly statusFilter: BacklogStatusFilter;
  readonly hasActiveFilter: boolean;
  readonly busyKeys: ReadonlySet<string>;
  readonly onClearFilters: () => void;
  readonly onAddToToday: (item: MaintenanceItem) => Promise<boolean>;
  readonly onIgnoreItem: (item: MaintenanceItem) => Promise<boolean>;
  readonly onConfirmSuspectedFixed: (
    item: MaintenanceItem,
    resolved: boolean,
  ) => Promise<boolean>;
  readonly onUpdateStandupLine: (item: MaintenanceItem, standupLine: string) => Promise<boolean>;
  readonly onUpdateNotes: (item: MaintenanceItem, notes: string) => Promise<boolean>;
  readonly onDeleteItem: (item: MaintenanceItem) => Promise<boolean>;
  readonly onOpenRepoFile: (projectId: string, filePath: string) => void;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onHandoffToAi: (item: MaintenanceItem) => void;
  readonly onOpenImportModal: () => void;
}

interface BacklogRowProps {
  readonly item: MaintenanceItem;
  readonly expanded: boolean;
  readonly isInToday: boolean;
  readonly busy: boolean;
  readonly onToggleExpand: (itemId: string) => void;
  readonly onAddToToday: (item: MaintenanceItem) => Promise<boolean>;
  readonly onIgnoreItem: (item: MaintenanceItem) => Promise<boolean>;
  readonly onConfirmSuspectedFixed: (
    item: MaintenanceItem,
    resolved: boolean,
  ) => Promise<boolean>;
  readonly onUpdateStandupLine: (item: MaintenanceItem, standupLine: string) => Promise<boolean>;
  readonly onUpdateNotes: (item: MaintenanceItem, notes: string) => Promise<boolean>;
  readonly onDeleteItem: (item: MaintenanceItem) => Promise<boolean>;
  readonly onOpenRepoFile: (projectId: string, filePath: string) => void;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onHandoffToAi: (item: MaintenanceItem) => void;
}

function priorityDotClass(priority: MaintenanceItem['priority']): string {
  switch (priority) {
    case 'P0':
      return 'bg-sf-crimson shadow-[0_0_8px_rgba(var(--sf-crimson-rgb)/0.65)]';
    case 'P1':
      return 'bg-sf-amber';
    case 'P2':
      return 'bg-sf-muted/65';
  }
}

const BacklogRow = memo(function BacklogRow({
  item,
  expanded,
  isInToday,
  busy,
  onToggleExpand,
  onAddToToday,
  onIgnoreItem,
  onConfirmSuspectedFixed,
  onUpdateStandupLine,
  onUpdateNotes,
  onDeleteItem,
  onOpenRepoFile,
  onOpenExternalUrl,
  onHandoffToAi,
}: BacklogRowProps): ReactElement {
  const [notesDraft, setNotesDraft] = useState<string>(item.notes ?? '');
  const [standupDraft, setStandupDraft] = useState<string>(
    item.standupLine.trim() || item.title,
  );
  const [inlineEditingStandup, setInlineEditingStandup] = useState<boolean>(false);
  const [confirmingDelete, setConfirmingDelete] = useState<boolean>(false);
  const expandedStandupInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setNotesDraft(item.notes ?? '');
  }, [item.id, item.notes]);

  useEffect(() => {
    setStandupDraft(item.standupLine.trim() || item.title);
  }, [item.id, item.standupLine, item.title]);

  useEffect(() => {
    if (!expanded) {
      setConfirmingDelete(false);
    } else {
      setInlineEditingStandup(false);
    }
  }, [expanded]);

  const standupInfo = resolveStandupDisplay(item);
  const notesDirty = notesDraft.trim() !== (item.notes ?? '').trim();
  const standupDirty =
    standupDraft.trim() !== (item.standupLine.trim() || item.title.trim());
  const isSuspectedFixed =
    item.resolutionHint === 'suspected_fixed' &&
    item.status !== 'done' &&
    item.status !== 'ignored';
  const isDone = item.status === 'done';
  const isIgnored = item.status === 'ignored';

  const handleOpenStandupEditor = useCallback((): void => {
    setStandupDraft(item.standupLine.trim() || item.title);
    if (expanded) {
      expandedStandupInputRef.current?.focus();
      return;
    }
    setInlineEditingStandup((prev) => !prev);
  }, [expanded, item.standupLine, item.title]);

  const handleSaveStandup = useCallback(async (): Promise<void> => {
    const ok = await onUpdateStandupLine(item, standupDraft);
    if (ok) {
      setInlineEditingStandup(false);
    }
  }, [item, onUpdateStandupLine, standupDraft]);

  const handleCancelInlineStandup = useCallback((): void => {
    setStandupDraft(item.standupLine.trim() || item.title);
    setInlineEditingStandup(false);
  }, [item.standupLine, item.title]);

  return (
    <article
      data-testid={`backlog-item-${item.id}`}
      className={`group border-b border-[var(--sf-border-subtle)] transition-colors ${
        expanded ? 'bg-sf-elevated' : 'hover:bg-sf-recessed'
      }`}
    >
      {/* Main compact row */}
      <div className="flex items-start gap-3 px-5 py-3">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => onToggleExpand(item.id)}
          className="flex min-w-0 flex-1 items-start gap-3 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sf-accent)]"
        >
          {/* Priority indicator + code */}
          <div className="mt-1 flex shrink-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              className={`h-2 w-2 rounded-full ${priorityDotClass(item.priority)}`}
            />
            <span
              className={`font-mono text-[10.5px] font-semibold tracking-tight ${
                item.priority === 'P0'
                  ? 'text-sf-crimson'
                  : item.priority === 'P1'
                    ? 'text-sf-text'
                    : 'text-sf-muted'
              }`}
            >
              {item.priority}
            </span>
          </div>

          {/* Title + 1-line impact summary + pills */}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3
                className={`text-[13px] font-medium leading-snug tracking-tight ${
                  isDone ? 'text-sf-muted line-through' : 'text-sf-text'
                }`}
              >
                {item.title}
              </h3>

              <StatusPill
                tone={CATEGORY_TONE_MAP[item.category]}
                size="sm"
                indicator="none"
                className="!px-2 !py-0.5 !text-[10.5px]"
              >
                {CATEGORY_LABEL_MAP[item.category]}
              </StatusPill>

              <span
                title={EFFORT_LABELS[item.effort]}
                className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 font-mono text-[10px] font-medium text-sf-muted"
              >
                {item.effort}
              </span>

              {item.externalIssueKey ? (
                <span className="rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 font-mono text-[10px] text-sf-text/85">
                  {item.externalIssueKey}
                </span>
              ) : null}

              {item.conflictNote ? (
                <StatusPill
                  tone="amber"
                  size="sm"
                  indicator="dot"
                  title={item.conflictNote}
                  className="!px-2 !py-0.5 !text-[10px]"
                >
                  协作冲突
                </StatusPill>
              ) : null}

              {isInToday ? (
                <StatusPill
                  tone="emerald"
                  size="sm"
                  indicator="none"
                  className="!px-2 !py-0.5 !text-[10px]"
                >
                  今日已安排
                </StatusPill>
              ) : null}
            </div>

            {standupInfo.isCustomized && !expanded ? (
              <p className="mt-1 flex min-w-0 items-center gap-1.5 text-xs leading-snug text-sf-text/85">
                <span className="shrink-0 rounded border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium leading-none text-sf-muted">
                  早会
                </span>
                <span className="truncate">{standupInfo.text}</span>
              </p>
            ) : null}

            {item.summary.trim().length > 0 && !expanded ? (
              <p
                className={`mt-1 truncate ${
                  standupInfo.isCustomized
                    ? 'text-[11.5px] text-sf-muted/85'
                    : 'text-xs text-sf-muted'
                }`}
              >
                {item.summary.trim()}
              </p>
            ) : null}
          </div>
        </button>

        {/* Inline / hover quick actions */}
        <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
          {!isInToday && !isDone && !isIgnored ? (
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="plus"
              disabled={busy}
              onClick={() => void onAddToToday(item)}
              className="opacity-90 group-hover:opacity-100"
            >
              加入今日
            </SpacefoldButton>
          ) : null}

          {!isDone && !isIgnored ? (
            <SpacefoldButton
              variant="ghost"
              size="xs"
              disabled={busy}
              title="润色为面向产品/早会的一句话副标题（保留技术标题）"
              onClick={handleOpenStandupEditor}
              className="opacity-75 group-hover:opacity-100"
            >
              {standupInfo.isCustomized ? '改口径' : '润色口径'}
            </SpacefoldButton>
          ) : null}

          {!isDone ? (
            <SpacefoldButton
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={() => void onIgnoreItem(item)}
              className="opacity-70 group-hover:opacity-100"
            >
              {isIgnored ? '恢复待选' : '忽略'}
            </SpacefoldButton>
          ) : null}
        </div>
      </div>

      {/* Inline quick standup-subtitle editor when collapsed */}
      {!expanded && inlineEditingStandup ? (
        <div className="mx-5 mb-3 rounded-xl border border-[var(--sf-border-strong)] bg-sf-recessed px-3 py-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-sf-text">
              早会 / 产品副标题
            </span>
            <span className="text-[10.5px] text-sf-muted">
              去代码细节，突出产品体验、业务价值或风险消除（不改原技术标题）
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              autoFocus
              aria-label={`编辑早会口径：${item.title}`}
              value={standupDraft}
              disabled={busy}
              onChange={(e) => setStandupDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSaveStandup();
                } else if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleCancelInlineStandup();
                }
              }}
              placeholder="例如：修复大文件下载超时导致的服务中断，提升网关稳定性"
              className="sf-input h-8 flex-1 rounded-lg px-2.5 text-xs"
            />
            <SpacefoldButton
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={handleCancelInlineStandup}
            >
              取消
            </SpacefoldButton>
            <SpacefoldButton
              variant="primary"
              size="xs"
              loading={busy}
              onClick={() => void handleSaveStandup()}
            >
              保存口径
            </SpacefoldButton>
          </div>
        </div>
      ) : null}

      {/* Calm suspected-fixed resolution hint bar (always accessible for 2-choice confirm) */}
      {isSuspectedFixed ? (
        <div className="mx-5 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sf-amber/25 bg-[var(--sf-amber-soft)] px-3 py-2 text-xs">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-sf-text">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-sf-amber" />
            <span className="font-medium text-sf-amber shrink-0">疑似已解决</span>
            {item.resolutionCommit ? (
              <span className="rounded bg-sf-recessed px-1.5 py-0.5 font-mono text-[10.5px] text-sf-text">
                {item.resolutionCommit.slice(0, 7)}
              </span>
            ) : null}
            <span className="truncate text-sf-text/85">
              {item.resolutionNote || '检测到关联文件近期有提交改动，请人工核实是否已修复'}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="checkMark"
              disabled={busy}
              onClick={() => void onConfirmSuspectedFixed(item, true)}
            >
              确认已解决
            </SpacefoldButton>
            <SpacefoldButton
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={() => void onConfirmSuspectedFixed(item, false)}
            >
              仍需处理
            </SpacefoldButton>
          </div>
        </div>
      ) : null}

      {/* Expanded inline detail view */}
      {expanded ? (
        <div className="border-t border-[var(--sf-border-subtle)] bg-sf-recessed px-5 py-3.5 pl-12 space-y-3">
          {/* Product / standup subtitle editor */}
          <div className="rounded-xl border border-[var(--sf-border)] bg-sf-elevated px-3 py-2.5 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor={`standup-${item.id}`}
                  className="text-[11px] font-medium text-sf-text"
                >
                  早会 / 产品口径
                </label>
                {standupInfo.isCustomized ? (
                  <span className="rounded bg-[var(--sf-emerald-soft)] px-1.5 py-0.5 text-[10px] text-sf-emerald">
                    已润色
                  </span>
                ) : (
                  <span className="rounded bg-sf-recessed px-1.5 py-0.5 text-[10px] text-sf-muted">
                    沿用技术标题
                  </span>
                )}
              </div>
              <span className="text-[10.5px] text-sf-muted">
                右栏「今日安排」与「一键复制早会」将默认使用此口径
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={expandedStandupInputRef}
                id={`standup-${item.id}`}
                type="text"
                aria-label={`编辑早会口径：${item.title}`}
                value={standupDraft}
                disabled={busy}
                onChange={(e) => setStandupDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && standupDirty) {
                    e.preventDefault();
                    void handleSaveStandup();
                  }
                }}
                placeholder="去代码细节，写一句面向产品/用户的早会汇报表达…"
                className="sf-input h-8 flex-1 rounded-lg px-2.5 text-xs"
              />
              {standupDirty ? (
                <SpacefoldButton
                  variant="primary"
                  size="xs"
                  loading={busy}
                  onClick={() => void handleSaveStandup()}
                >
                  保存口径
                </SpacefoldButton>
              ) : null}
            </div>
          </div>

          {item.summary.trim().length > 0 ? (
            <div className="text-xs leading-relaxed text-sf-text/90">
              <ImMarkdownContent
                text={item.summary}
                onOpenUrl={onOpenExternalUrl}
              />
            </div>
          ) : (
            <p className="text-xs text-sf-muted">暂无详细说明。</p>
          )}

          {item.conflictNote ? (
            <div className="flex items-start gap-2 rounded-xl border border-sf-amber/25 bg-[var(--sf-amber-soft)] px-3 py-2 text-xs text-sf-text">
              <CosmicIcon glyph="warning" size={14} className="mt-0.5 shrink-0 text-sf-amber" />
              <span>{item.conflictNote}</span>
            </div>
          ) : null}

          {/* Related files */}
          {item.files.length > 0 ? (
            <div className="space-y-1.5">
              <p className="text-[10.5px] font-medium uppercase tracking-wider text-sf-muted">
                关联文件
              </p>
              <div className="flex flex-wrap gap-1.5">
                {item.files.map((filePath) => (
                  <button
                    key={filePath}
                    type="button"
                    title={`打开 ${filePath}`}
                    onClick={() => onOpenRepoFile(item.projectId, filePath)}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-elevated px-2 py-1 font-mono text-[11px] text-sf-text transition-colors hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft"
                  >
                    <CosmicIcon glyph="stellarVault" size={12} className="shrink-0 text-sf-muted" />
                    <span className="truncate">{filePath}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {/* Metadata & external links */}
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-sf-muted">
            <span>来源：{SOURCE_KIND_LABELS[item.sourceKind]}</span>
            <span>·</span>
            <span>预估：{EFFORT_LABELS[item.effort]}</span>
            {item.externalIssueUrl ? (
              <button
                type="button"
                onClick={() => onOpenExternalUrl(item.externalIssueUrl!)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-sf-text hover:border-[var(--sf-border-strong)]"
              >
                <CosmicIcon glyph="externalLink" size={11} />
                <span>{item.externalIssueKey || '查看关联工单'}</span>
              </button>
            ) : null}
            {item.prUrl ? (
              <button
                type="button"
                onClick={() => onOpenExternalUrl(item.prUrl!)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-sf-text hover:border-[var(--sf-border-strong)]"
              >
                <CosmicIcon glyph="wormholeLink" size={11} />
                <span>查看 PR</span>
              </button>
            ) : null}
            {item.tags.map((tag) => (
              <span
                key={tag}
                className="rounded-full bg-sf-recessed px-2 py-0.5 text-[10.5px] text-sf-muted"
              >
                #{tag}
              </span>
            ))}
          </div>

          {/* Editable notes */}
          <div className="space-y-1.5">
            <label
              htmlFor={`notes-${item.id}`}
              className="block text-[10.5px] font-medium uppercase tracking-wider text-sf-muted"
            >
              个人备注
            </label>
            <div className="flex items-start gap-2">
              <textarea
                id={`notes-${item.id}`}
                rows={2}
                value={notesDraft}
                onChange={(e) => setNotesDraft(e.target.value)}
                placeholder="记录排查思路、依赖人或验证要点…"
                className="sf-input min-h-[54px] flex-1 resize-y rounded-xl px-2.5 py-1.5 text-xs"
              />
              {notesDirty ? (
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  loading={busy}
                  onClick={() => void onUpdateNotes(item, notesDraft)}
                >
                  保存备注
                </SpacefoldButton>
              ) : null}
            </div>
          </div>

          {/* Detail CTA bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              <SpacefoldButton
                variant="primary"
                size="xs"
                icon="antigravity"
                onClick={() => onHandoffToAi(item)}
              >
                交给 AI 开干
              </SpacefoldButton>
              {!isInToday && !isDone ? (
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="plus"
                  disabled={busy}
                  onClick={() => void onAddToToday(item)}
                >
                  加入今日安排
                </SpacefoldButton>
              ) : null}
            </div>

            {confirmingDelete ? (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-sf-crimson">确认永久删除？</span>
                <SpacefoldButton
                  variant="danger"
                  size="xs"
                  loading={busy}
                  onClick={() => void onDeleteItem(item)}
                >
                  删除
                </SpacefoldButton>
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={() => setConfirmingDelete(false)}
                >
                  取消
                </SpacefoldButton>
              </div>
            ) : (
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="trash"
                disabled={busy}
                onClick={() => setConfirmingDelete(true)}
              >
                删除
              </SpacefoldButton>
            )}
          </div>
        </div>
      ) : null}
    </article>
  );
});

export const MaintenanceBacklogPane = memo(function MaintenanceBacklogPane({
  items,
  totalProjectItemsCount,
  todayDate,
  statusFilter,
  hasActiveFilter,
  busyKeys,
  onClearFilters,
  onAddToToday,
  onIgnoreItem,
  onConfirmSuspectedFixed,
  onUpdateStandupLine,
  onUpdateNotes,
  onDeleteItem,
  onOpenRepoFile,
  onOpenExternalUrl,
  onHandoffToAi,
  onOpenImportModal,
}: MaintenanceBacklogPaneProps): ReactElement {
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);

  const handleToggleExpand = useCallback((itemId: string): void => {
    setExpandedItemId((prev) => (prev === itemId ? null : itemId));
  }, []);

  return (
    <section
      aria-label="发现池 Backlog"
      className="flex min-w-0 flex-[62] flex-col overflow-hidden border-r border-[var(--sf-border-subtle)] bg-[var(--sf-im-backdrop)]"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--sf-border-subtle)] px-5 py-2.5">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold tracking-tight text-sf-text">发现池 · Backlog</h2>
          <span className="rounded-full bg-sf-recessed px-2 py-0.5 text-[10.5px] font-medium text-sf-muted sf-tabular">
            {items.length}
          </span>
        </div>
        {hasActiveFilter ? (
          <button
            type="button"
            onClick={onClearFilters}
            className="text-[11px] text-sf-muted transition-colors hover:text-sf-text"
          >
            重置筛选
          </button>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto">
        {items.length === 0 ? (
          <div className="flex h-full min-h-[260px] items-center justify-center px-6">
            {totalProjectItemsCount === 0 ? (
              <EmptyErrorState
                kind="empty"
                variant="bare"
                size="sm"
                glyph="maintenanceBoard"
                title="发现池还是空的"
                description="点击顶部「立即同步」扫描提交记录，或直接「导入清单」批量载入待维护事项。"
                actions={
                  <SpacefoldButton
                    variant="secondary"
                    size="sm"
                    icon="fileUpload"
                    onClick={onOpenImportModal}
                  >
                    导入 JSON 清单
                  </SpacefoldButton>
                }
              />
            ) : (
              <EmptyErrorState
                kind={statusFilter === 'suspected_fixed' ? 'clear' : 'empty'}
                variant="bare"
                size="sm"
                title={
                  statusFilter === 'suspected_fixed'
                    ? '暂无待确认的疑似已解决事项'
                    : '当前筛选条件下没有匹配任务'
                }
                description={
                  hasActiveFilter ? '尝试清除搜索关键词或切换分类/状态筛选。' : undefined
                }
                actions={
                  hasActiveFilter ? (
                    <SpacefoldButton variant="secondary" size="xs" onClick={onClearFilters}>
                      查看全部待选
                    </SpacefoldButton>
                  ) : undefined
                }
              />
            )}
          </div>
        ) : (
          <div>
            {items.map((item) => {
              const isInToday =
                item.todayDate === todayDate &&
                (item.status === 'today' || item.status === 'in_progress');
              return (
                <BacklogRow
                  key={item.id}
                  item={item}
                  expanded={expandedItemId === item.id}
                  isInToday={isInToday}
                  busy={busyKeys.has(`item:${item.id}`)}
                  onToggleExpand={handleToggleExpand}
                  onAddToToday={onAddToToday}
                  onIgnoreItem={onIgnoreItem}
                  onConfirmSuspectedFixed={onConfirmSuspectedFixed}
                  onUpdateStandupLine={onUpdateStandupLine}
                  onUpdateNotes={onUpdateNotes}
                  onDeleteItem={onDeleteItem}
                  onOpenRepoFile={onOpenRepoFile}
                  onOpenExternalUrl={onOpenExternalUrl}
                  onHandoffToAi={onHandoffToAi}
                />
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
});
