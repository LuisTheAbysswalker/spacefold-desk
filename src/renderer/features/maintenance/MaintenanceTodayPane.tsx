import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from 'react';
import type {
  MaintenanceCategory,
  MaintenanceCreateItemInput,
  MaintenanceItem,
  MaintenancePriority,
  MaintenanceStandupFormat,
} from '../../../shared/maintenance-types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldProgressBar,
  StatusPill,
} from '../../components/ui';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import { ImMarkdownContent } from '../im/im-markdown';
import {
  CATEGORY_LABEL_MAP,
  CATEGORY_TONE_MAP,
  MAINTENANCE_CATEGORIES,
  STANDUP_PRESETS,
  formatDayStandupText,
  formatLocalizedTodayHeading,
  formatMultiDayStandupAuditMarkdown,
  groupScheduleHistoryByDate,
  resolveStandupDisplay,
  sortTodayItemsForDisplay,
} from './maintenance-ui-utils';

export interface MaintenanceTodayPaneProps {
  readonly projectId: string;
  readonly projectName?: string | null;
  readonly todayDate: string;
  readonly todayItems: readonly MaintenanceItem[];
  readonly allProjectItems: readonly MaintenanceItem[];
  readonly carryoverItems: readonly MaintenanceItem[];
  readonly busyKeys: ReadonlySet<string>;
  readonly onToggleDone: (item: MaintenanceItem) => Promise<boolean>;
  readonly onToggleInProgress: (item: MaintenanceItem) => Promise<boolean>;
  readonly onReorderToday: (itemId: string, direction: 'up' | 'down') => Promise<boolean>;
  readonly onReturnToBacklog: (item: MaintenanceItem) => Promise<boolean>;
  readonly onCarryover: (
    action: 'carryover' | 'return_to_backlog',
    itemIds?: string[],
  ) => Promise<boolean>;
  readonly onCreateQuickItem: (input: MaintenanceCreateItemInput) => Promise<MaintenanceItem | null>;
  readonly onCopyStandup: (format: MaintenanceStandupFormat) => Promise<boolean>;
  readonly onCopyPlainText: (text: string, successMessage: string) => Promise<boolean>;
  readonly onUpdateStandupLine: (item: MaintenanceItem, standupLine: string) => Promise<boolean>;
  readonly onOpenRepoFile: (projectId: string, filePath: string) => void;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onHandoffToAi: (item: MaintenanceItem) => void;
}

type TodayPaneTab = 'today' | 'history';

export const MaintenanceTodayPane = memo(function MaintenanceTodayPane({
  projectId,
  projectName,
  todayDate,
  todayItems,
  allProjectItems,
  carryoverItems,
  busyKeys,
  onToggleDone,
  onToggleInProgress,
  onReorderToday,
  onReturnToBacklog,
  onCarryover,
  onCreateQuickItem,
  onCopyStandup,
  onCopyPlainText,
  onUpdateStandupLine,
  onOpenRepoFile,
  onOpenExternalUrl,
  onHandoffToAi,
}: MaintenanceTodayPaneProps): ReactElement {
  const [paneTab, setPaneTab] = useState<TodayPaneTab>('today');
  const [standupFormat, setStandupFormat] = useState<MaintenanceStandupFormat>('compact');
  const [presetMenuOpen, setPresetMenuOpen] = useState<boolean>(false);
  const [todayStandupPreviewOpen, setTodayStandupPreviewOpen] = useState<boolean>(false);
  const [expandedTodayItemId, setExpandedTodayItemId] = useState<string | null>(null);
  const [quickAddOpen, setQuickAddOpen] = useState<boolean>(false);
  const [quickTitle, setQuickTitle] = useState<string>('');
  const [quickPriority, setQuickPriority] = useState<MaintenancePriority>('P1');
  const [quickCategory, setQuickCategory] = useState<MaintenanceCategory>('feature');
  const [carryoverExpanded, setCarryoverExpanded] = useState<boolean>(false);
  const [editingStandupItemId, setEditingStandupItemId] = useState<string | null>(null);
  const [standupDraft, setStandupDraft] = useState<string>('');
  const [collapsedHistoryDates, setCollapsedHistoryDates] = useState<Record<string, boolean>>({});
  const [previewStandupDates, setPreviewStandupDates] = useState<Record<string, boolean>>({});

  const presetMenuRef = useRef<HTMLDivElement | null>(null);
  const closePresetMenu = useCallback((): void => {
    setPresetMenuOpen(false);
  }, []);

  useDismissableLayer({
    open: presetMenuOpen,
    containerRef: presetMenuRef,
    onDismiss: closePresetMenu,
  });

  const sortedItems = useMemo(() => sortTodayItemsForDisplay(todayItems), [todayItems]);
  const historyDays = useMemo(
    () => groupScheduleHistoryByDate(allProjectItems, todayDate),
    [allProjectItems, todayDate],
  );
  const activeItems = useMemo(
    () => sortedItems.filter((item) => item.status !== 'done'),
    [sortedItems],
  );
  const activeIndexById = useMemo(() => {
    const map = new Map<string, number>();
    activeItems.forEach((item, index) => {
      map.set(item.id, index);
    });
    return map;
  }, [activeItems]);
  const doneCount = sortedItems.length - activeItems.length;
  const totalCount = sortedItems.length;
  const progressValue = totalCount > 0 ? doneCount / totalCount : 0;

  const todayStandupPreviewText = useMemo(() => {
    if (!todayStandupPreviewOpen) return '';
    return formatDayStandupText(
      {
        date: todayDate,
        heading: formatLocalizedTodayHeading(todayDate),
        isToday: true,
        items: sortedItems,
        doneCount,
        totalCount,
      },
      standupFormat,
    );
  }, [doneCount, sortedItems, standupFormat, todayDate, todayStandupPreviewOpen, totalCount]);

  const activePreset =
    STANDUP_PRESETS.find((p) => p.id === standupFormat) ?? STANDUP_PRESETS[0]!;
  const copyingStandup = busyKeys.has('standup:copy');
  const creatingQuick = busyKeys.has('create:item');
  const reordering = busyKeys.has('reorder:today');
  const carryoverBusy =
    busyKeys.has('carryover:carryover') || busyKeys.has('carryover:return_to_backlog');

  const handleQuickAddSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      const trimmed = quickTitle.trim();
      if (!trimmed || creatingQuick) {
        return;
      }
      const created = await onCreateQuickItem({
        projectId,
        title: trimmed,
        summary: '',
        category: quickCategory,
        priority: quickPriority,
        effort: 'S',
        status: 'today',
        todayDate,
        sourceKind: 'manual',
      });
      if (created) {
        setQuickTitle('');
        setQuickAddOpen(false);
      }
    },
    [
      creatingQuick,
      onCreateQuickItem,
      projectId,
      quickCategory,
      quickPriority,
      quickTitle,
      todayDate,
    ],
  );

  const handleSelectPresetAndCopy = useCallback(
    (format: MaintenanceStandupFormat): void => {
      setStandupFormat(format);
      setPresetMenuOpen(false);
      void onCopyStandup(format);
    },
    [onCopyStandup],
  );

  const handleStartEditStandup = useCallback((item: MaintenanceItem): void => {
    setEditingStandupItemId(item.id);
    setStandupDraft(item.standupLine.trim() || item.title);
  }, []);

  const handleCancelEditStandup = useCallback((): void => {
    setEditingStandupItemId(null);
    setStandupDraft('');
  }, []);

  const handleSaveStandupLine = useCallback(
    async (item: MaintenanceItem): Promise<void> => {
      const ok = await onUpdateStandupLine(item, standupDraft);
      if (ok) {
        setEditingStandupItemId(null);
        setStandupDraft('');
      }
    },
    [onUpdateStandupLine, standupDraft],
  );

  const handleToggleHistoryDay = useCallback((date: string, defaultExpanded: boolean): void => {
    setCollapsedHistoryDates((prev) => {
      const currentCollapsed = prev[date] ?? !defaultExpanded;
      return { ...prev, [date]: !currentCollapsed };
    });
  }, []);

  const handleToggleDayPreview = useCallback((date: string): void => {
    setPreviewStandupDates((prev) => ({ ...prev, [date]: !prev[date] }));
  }, []);

  const handleExportHistoryAudit = useCallback((): void => {
    if (historyDays.length === 0) return;
    const md = formatMultiDayStandupAuditMarkdown(historyDays, projectName);
    void onCopyPlainText(
      md,
      `已复制近 ${Math.min(14, historyDays.length)} 天历史安排与早会口径对照，可直接用于复盘优化`,
    );
  }, [historyDays, onCopyPlainText, projectName]);

  return (
    <aside
      aria-label="今日安排 Today"
      className="flex min-w-[330px] max-w-[540px] flex-[38] flex-col overflow-hidden bg-sf-surface"
    >
      {/* Sticky Today / History Header */}
      <div className="shrink-0 border-b border-[var(--sf-border-subtle)] px-5 py-3.5 space-y-2.5">
        <div
          role="tablist"
          aria-label="安排视图切换"
          className="grid w-full grid-cols-2 items-center gap-1 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={paneTab === 'today'}
            onClick={() => setPaneTab('today')}
            className={`inline-flex min-w-0 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors whitespace-nowrap ${
              paneTab === 'today'
                ? 'border border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text shadow-sm'
                : 'border border-transparent text-sf-muted hover:text-sf-text'
            }`}
          >
            <span>今日安排</span>
            <span className="rounded-full bg-sf-recessed px-1.5 py-0.5 text-[10px] leading-none text-sf-muted sf-tabular">
              {doneCount}/{totalCount}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={paneTab === 'history'}
            onClick={() => setPaneTab('history')}
            className={`inline-flex min-w-0 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors whitespace-nowrap ${
              paneTab === 'history'
                ? 'border border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text shadow-sm'
                : 'border border-transparent text-sf-muted hover:text-sf-text'
            }`}
          >
            <span>历史安排</span>
            {historyDays.length > 0 ? (
              <span className="rounded-full bg-sf-recessed px-1.5 py-0.5 text-[10px] leading-none text-sf-muted sf-tabular">
                {historyDays.length}天
              </span>
            ) : null}
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 truncate text-xs text-sf-muted">
            {paneTab === 'today'
              ? formatLocalizedTodayHeading(todayDate)
              : historyDays.length > 0
                ? `共 ${historyDays.length} 天归档记录`
                : '暂无归档记录'}
          </p>

          {/* Right Header Action: Standup Copy (today) or Multi-Day Audit Export (history) */}
          {paneTab === 'today' ? (
            <div ref={presetMenuRef} className="relative ml-auto flex shrink-0 items-center gap-1">
              {totalCount > 0 ? (
                <button
                  type="button"
                  aria-pressed={todayStandupPreviewOpen}
                  onClick={() => setTodayStandupPreviewOpen((prev) => !prev)}
                  title="预览即将复制的早会文案"
                  className={`inline-flex h-7 items-center justify-center rounded-lg border px-2 text-[11px] font-medium transition-colors whitespace-nowrap ${
                    todayStandupPreviewOpen
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                      : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
                  }`}
                >
                  {todayStandupPreviewOpen ? '收起预览' : '预览'}
                </button>
              ) : null}
              <SpacefoldButton
                variant="primary"
                size="xs"
                icon="clipboard"
                loading={copyingStandup}
                title={`当前格式：${activePreset.label}`}
                onClick={() => void onCopyStandup(standupFormat)}
              >
                一键复制早会
              </SpacefoldButton>
              <button
                type="button"
                aria-label="选择早会文案格式"
                aria-expanded={presetMenuOpen}
                aria-haspopup="menu"
                title={`切换早会预设（当前：${activePreset.label}）`}
                onClick={() => setPresetMenuOpen((prev) => !prev)}
                className="inline-flex h-7 items-center justify-center rounded-lg border border-[var(--sf-border)] bg-sf-elevated px-1.5 text-[11px] text-sf-muted transition-colors hover:border-[var(--sf-border-strong)] hover:text-sf-text"
              >
                <CosmicIcon glyph="constellationMore" size={14} />
              </button>

              {presetMenuOpen ? (
                <div
                  role="menu"
                  aria-label="早会文案预设"
                  className="sf-popover absolute right-0 top-full z-30 mt-1.5 w-60 rounded-xl border border-[var(--sf-border-strong)] p-1.5 shadow-sf-glass"
                >
                  <p className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-sf-muted">
                    早会预设格式（点选即复制）
                  </p>
                  {STANDUP_PRESETS.map((preset) => {
                    const selected = preset.id === standupFormat;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => handleSelectPresetAndCopy(preset.id)}
                        className={`flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left transition-colors ${
                          selected
                            ? 'bg-sf-accent-soft text-sf-text'
                            : 'text-sf-text/85 hover:bg-sf-recessed'
                        }`}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="text-xs font-medium">{preset.label}</span>
                          {selected ? (
                            <CosmicIcon glyph="checkMark" size={13} className="text-sf-emerald" />
                          ) : null}
                        </div>
                        <span className="mt-0.5 text-[10.5px] leading-snug text-sf-muted">
                          {preset.desc}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="clipboard"
                disabled={historyDays.length === 0}
                title="复制近 14 天「早会口径 vs 技术标题」对照 Markdown，便于复盘和改写表达"
                onClick={handleExportHistoryAudit}
              >
                导出复盘对照
              </SpacefoldButton>
            </div>
          )}
        </div>

        {paneTab === 'history' && historyDays.length > 0 ? (
          <p className="text-[11px] leading-snug text-sf-muted/85">
            可对照技术标题润色早会口径，或一键导出复盘对照
          </p>
        ) : null}

        {paneTab === 'today' ? (
          <>
            <SpacefoldProgressBar
              value={progressValue}
              tone={totalCount > 0 && doneCount === totalCount ? 'emerald' : 'neutral'}
            />
            {todayStandupPreviewOpen && totalCount > 0 ? (
              <div
                data-testid="today-standup-preview"
                className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3 py-2.5 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-sf-muted">
                  <span>早会文案预览（{activePreset.label}）</span>
                  <div className="flex items-center gap-0.5 rounded-md border border-[var(--sf-border)] bg-sf-elevated p-0.5" role="group" aria-label="早会预览格式切换">
                    {STANDUP_PRESETS.map((preset) => {
                      const shortLabel =
                        preset.id === 'compact'
                          ? '简明'
                          : preset.id === 'detailed'
                            ? '详细'
                            : 'Markdown';
                      const active = standupFormat === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setStandupFormat(preset.id)}
                          className={`rounded px-1.5 py-0.5 text-[10px] transition-colors ${
                            active
                              ? 'bg-sf-accent font-medium text-sf-on-accent'
                              : 'text-sf-muted hover:text-sf-text'
                          }`}
                        >
                          {shortLabel}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[11.5px] leading-relaxed text-sf-text/90">
                  {todayStandupPreviewText}
                </pre>
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {paneTab === 'history' ? (
        <div
          aria-label="历史安排时间线"
          className="flex-1 overflow-y-auto px-4 py-3 space-y-3"
        >
          {historyDays.length === 0 ? (
            <div className="py-8">
              <EmptyErrorState
                kind="empty"
                variant="bare"
                size="sm"
                glyph="checkMark"
                title="暂无历史安排记录"
                description="把任务加入「今日安排」或标记完成后，系统会自动按日期归档每日安排与早会口径，方便回头对比和润色表达。"
              />
            </div>
          ) : (
            historyDays.map((day, dayIndex) => {
              const defaultExpanded = dayIndex < 3;
              const isCollapsed = collapsedHistoryDates[day.date] ?? !defaultExpanded;
              const previewOpen = Boolean(previewStandupDates[day.date]);
              const dayStandupText = previewOpen ? formatDayStandupText(day, standupFormat) : '';

              return (
                <section
                  key={day.date}
                  data-testid={`history-day-${day.date}`}
                  className="rounded-xl border border-[var(--sf-border)] bg-sf-elevated overflow-hidden"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2">
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      onClick={() => handleToggleHistoryDay(day.date, defaultExpanded)}
                      className="flex min-w-0 items-center gap-1.5 text-left"
                    >
                      <span className="text-xs font-semibold text-sf-text whitespace-nowrap">
                        {day.heading}
                      </span>
                      {day.isToday ? (
                        <span className="shrink-0 rounded-md bg-sf-accent px-1.5 py-0.5 text-[10px] font-medium text-sf-on-accent whitespace-nowrap">
                          今天
                        </span>
                      ) : (
                        <span className="shrink-0 font-mono text-[10.5px] text-sf-muted whitespace-nowrap">
                          {day.date}
                        </span>
                      )}
                      <span className="shrink-0 rounded-full bg-sf-elevated px-1.5 py-0.5 text-[10px] text-sf-muted sf-tabular whitespace-nowrap">
                        {day.doneCount}/{day.totalCount}
                      </span>
                    </button>

                    <div className="ml-auto flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleToggleDayPreview(day.date)}
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
                          previewOpen
                            ? 'bg-sf-accent-soft text-sf-text'
                            : 'text-sf-muted hover:bg-sf-elevated hover:text-sf-text'
                        }`}
                      >
                        {previewOpen ? '收起早会' : '早会预览'}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void onCopyPlainText(
                            formatDayStandupText(day, standupFormat),
                            `已复制 ${day.date} 早会文案（${day.totalCount} 项）`,
                          )
                        }
                        className="rounded-md px-2 py-0.5 text-[11px] font-medium text-sf-muted transition-colors hover:bg-sf-elevated hover:text-sf-text whitespace-nowrap"
                      >
                        复制早会
                      </button>
                    </div>
                  </div>

                  {previewOpen ? (
                    <div className="border-b border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2.5">
                      <pre className="whitespace-pre-wrap break-words font-sans text-[11.5px] leading-relaxed text-sf-text/90">
                        {dayStandupText}
                      </pre>
                    </div>
                  ) : null}

                  {!isCollapsed ? (
                    <ul className="divide-y divide-[var(--sf-border-subtle)]">
                      {day.items.map((item) => {
                        const standupInfo = resolveStandupDisplay(item);
                        const standup = standupInfo.text;
                        const isCustomized = standupInfo.isCustomized;
                        const isEditing = editingStandupItemId === item.id;
                        const itemBusy = busyKeys.has(`item:${item.id}`);
                        const statusLabel =
                          item.status === 'done'
                            ? '已完成'
                            : item.status === 'in_progress'
                              ? '进行中'
                              : '计划中';

                        return (
                          <li key={item.id} className="px-3 py-2.5 space-y-1.5">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                      item.status === 'done'
                                        ? 'bg-sf-emerald'
                                        : item.status === 'in_progress'
                                          ? 'bg-sf-amber'
                                          : 'bg-sf-muted/50'
                                    }`}
                                  />
                                  <span className="font-mono text-[10px] font-semibold text-sf-muted">
                                    {item.priority}
                                  </span>
                                  <span className="text-[10.5px] text-sf-muted">{statusLabel}</span>
                                  {!isCustomized ? (
                                    <span className="rounded bg-sf-recessed px-1.5 py-0.5 text-[10px] text-sf-muted">
                                      沿用技术标题
                                    </span>
                                  ) : (
                                    <span className="rounded bg-[var(--sf-emerald-soft)] px-1.5 py-0.5 text-[10px] text-sf-emerald">
                                      已润色早会口径
                                    </span>
                                  )}
                                </div>

                                {isEditing ? (
                                  <div className="space-y-1.5 pt-0.5">
                                    <input
                                      type="text"
                                      autoFocus
                                      aria-label={`编辑早会口径：${item.title}`}
                                      value={standupDraft}
                                      disabled={itemBusy}
                                      onChange={(e) => setStandupDraft(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                          e.preventDefault();
                                          void handleSaveStandupLine(item);
                                        } else if (
                                          e.key === 'Escape' &&
                                          !e.nativeEvent.isComposing
                                        ) {
                                          e.preventDefault();
                                          handleCancelEditStandup();
                                        }
                                      }}
                                      placeholder="改成更适合早会口头同步、突出业务/结果的表达…"
                                      className="sf-input h-7 w-full rounded-lg px-2 text-xs"
                                    />
                                    <div className="flex items-center justify-end gap-1.5">
                                      <SpacefoldButton
                                        variant="ghost"
                                        size="xs"
                                        disabled={itemBusy}
                                        onClick={handleCancelEditStandup}
                                      >
                                        取消
                                      </SpacefoldButton>
                                      <SpacefoldButton
                                        variant="primary"
                                        size="xs"
                                        loading={itemBusy}
                                        onClick={() => void handleSaveStandupLine(item)}
                                      >
                                        保存口径
                                      </SpacefoldButton>
                                    </div>
                                  </div>
                                ) : (
                                  <>
                                    <p className="text-[12.5px] font-medium leading-snug text-sf-text">
                                      {standup}
                                    </p>
                                    {isCustomized ? (
                                      <p className="text-[11px] leading-snug text-sf-muted">
                                        技术原标题：{item.title}
                                      </p>
                                    ) : null}
                                  </>
                                )}
                              </div>

                              {!isEditing ? (
                                <button
                                  type="button"
                                  disabled={itemBusy}
                                  onClick={() => handleStartEditStandup(item)}
                                  className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text"
                                >
                                  润色口径
                                </button>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </section>
              );
            })
          )}
        </div>
      ) : (
        <>
          {/* Today Cards Scroll Region */}
          <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5">
        {sortedItems.length === 0 ? (
          <div className="py-6">
            <EmptyErrorState
              kind="empty"
              variant="bare"
              size="sm"
              glyph="checkMark"
              title="今日清单暂未排期"
              description="从左侧发现池点击「+ 加入今日」，或直接点下方「快速记一条」安排今天要推进的事项。"
            />
          </div>
        ) : (
          sortedItems.map((item) => {
            const isDone = item.status === 'done';
            const isInProgress = item.status === 'in_progress';
            const standupInfo = resolveStandupDisplay(item);
            const activeIdx = activeIndexById.get(item.id) ?? -1;
            const canMoveUp = !isDone && activeIdx > 0;
            const canMoveDown = !isDone && activeIdx >= 0 && activeIdx < activeItems.length - 1;
            const itemBusy = busyKeys.has(`item:${item.id}`) || reordering;
            const hasPeekDetail =
              item.summary.trim().length > 0 ||
              item.files.length > 0 ||
              Boolean(item.notes?.trim()) ||
              Boolean(item.externalIssueUrl) ||
              Boolean(item.prUrl);
            const detailExpanded = expandedTodayItemId === item.id;

            return (
              <article
                key={item.id}
                data-testid={`today-item-${item.id}`}
                className={`group rounded-xl border p-3 transition-all duration-150 ${
                  isInProgress
                    ? 'border-[var(--sf-border-strong)] bg-sf-elevated shadow-sf-card'
                    : isDone
                      ? 'border-[var(--sf-border-subtle)] bg-sf-recessed opacity-60'
                      : 'border-[var(--sf-border)] bg-sf-elevated hover:border-[var(--sf-border-strong)]'
                }`}
              >
                <div className="flex items-start gap-2.5">
                  {/* Custom monochrome circular checkbox */}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isDone}
                    aria-label={isDone ? `取消完成：${item.title}` : `标记完成：${item.title}`}
                    disabled={itemBusy}
                    onClick={() => void onToggleDone(item)}
                    className={`mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border transition-all ${
                      isDone
                        ? 'border-sf-emerald bg-sf-emerald text-sf-on-accent'
                        : 'border-[var(--sf-border-strong)] bg-transparent text-transparent hover:border-sf-text'
                    }`}
                  >
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 12 12"
                      fill="none"
                      aria-hidden="true"
                    >
                      <polyline
                        points="2.2,6.2 4.9,8.8 9.8,3.4"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>

                  <div className="min-w-0 flex-1">
                    {editingStandupItemId === item.id ? (
                      <div className="space-y-1.5">
                        <p className="text-[10.5px] leading-snug text-sf-muted">
                          技术原标题：{item.title}
                        </p>
                        <input
                          type="text"
                          autoFocus
                          aria-label={`编辑早会口径：${item.title}`}
                          value={standupDraft}
                          disabled={itemBusy}
                          onChange={(e) => setStandupDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              void handleSaveStandupLine(item);
                            } else if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              handleCancelEditStandup();
                            }
                          }}
                          placeholder="从产品/用户视角写一句早会口径（去函数名、文件名等代码细节）…"
                          className="sf-input h-7 w-full rounded-lg px-2 text-xs"
                        />
                        <div className="flex items-center justify-end gap-1.5">
                          <SpacefoldButton
                            variant="ghost"
                            size="xs"
                            disabled={itemBusy}
                            onClick={handleCancelEditStandup}
                          >
                            取消
                          </SpacefoldButton>
                          <SpacefoldButton
                            variant="primary"
                            size="xs"
                            loading={itemBusy}
                            onClick={() => void handleSaveStandupLine(item)}
                          >
                            保存口径
                          </SpacefoldButton>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`text-[13px] font-medium leading-snug ${
                              isDone ? 'text-sf-muted line-through' : 'text-sf-text'
                            }`}
                          >
                            {standupInfo.text}
                          </span>
                        </div>
                        {standupInfo.isCustomized ? (
                          <p className="mt-0.5 text-[11px] leading-snug text-sf-muted">
                            技术原标题：{item.title}
                          </p>
                        ) : !isDone ? (
                          <button
                            type="button"
                            disabled={itemBusy}
                            onClick={() => handleStartEditStandup(item)}
                            className="mt-1 inline-flex items-center rounded bg-sf-recessed px-1.5 py-0.5 text-[10.5px] text-sf-muted transition-colors hover:bg-sf-accent-soft hover:text-sf-text"
                          >
                            沿用技术标题 · 点此润色为产品口径
                          </button>
                        ) : null}
                      </>
                    )}

                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span
                        className={`font-mono text-[10px] font-semibold ${
                          item.priority === 'P0'
                            ? 'text-sf-crimson'
                            : item.priority === 'P1'
                              ? 'text-sf-text/80'
                              : 'text-sf-muted'
                        }`}
                      >
                        {item.priority}
                      </span>
                      <StatusPill
                        tone={CATEGORY_TONE_MAP[item.category]}
                        size="sm"
                        indicator="none"
                        className="!px-1.5 !py-0.5 !text-[10px]"
                      >
                        {CATEGORY_LABEL_MAP[item.category]}
                      </StatusPill>
                      {isInProgress ? (
                        <StatusPill
                          tone="emerald"
                          size="sm"
                          indicator="pulse"
                          className="!px-2 !py-0.5 !text-[10px]"
                        >
                          进行中
                        </StatusPill>
                      ) : null}
                    </div>
                  </div>
                </div>

                {/* Today card action strip */}
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 border-t border-[var(--sf-border-subtle)] pt-2">
                  <div className="flex flex-wrap items-center gap-1">
                    {!isDone ? (
                      <button
                        type="button"
                        disabled={itemBusy}
                        onClick={() => void onToggleInProgress(item)}
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
                          isInProgress
                            ? 'bg-[var(--sf-emerald-soft)] text-sf-emerald'
                            : 'text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                        }`}
                      >
                        {isInProgress ? '取消进行中' : '设为进行中'}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={itemBusy}
                      onClick={() => handleStartEditStandup(item)}
                      className="rounded-md px-2 py-0.5 text-[11px] font-medium text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text whitespace-nowrap"
                    >
                      {standupInfo.isCustomized ? '改口径' : '润色口径'}
                    </button>
                    {hasPeekDetail ? (
                      <button
                        type="button"
                        aria-expanded={detailExpanded}
                        onClick={() =>
                          setExpandedTodayItemId((prev) => (prev === item.id ? null : item.id))
                        }
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
                          detailExpanded
                            ? 'bg-sf-accent-soft text-sf-text'
                            : 'text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                        }`}
                      >
                        {detailExpanded ? '收起详情' : '详情'}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={itemBusy}
                      onClick={() => onHandoffToAi(item)}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text whitespace-nowrap"
                    >
                      <CosmicIcon glyph="antigravity" size={11} />
                      <span>交给 AI 开干</span>
                    </button>
                  </div>

                  <div className="ml-auto flex shrink-0 items-center gap-0.5">
                    {!isDone ? (
                      <>
                        <button
                          type="button"
                          aria-label={`上移：${item.title}`}
                          disabled={!canMoveUp || itemBusy}
                          onClick={() => void onReorderToday(item.id, 'up')}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text disabled:opacity-30"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          aria-label={`下移：${item.title}`}
                          disabled={!canMoveDown || itemBusy}
                          onClick={() => void onReorderToday(item.id, 'down')}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text disabled:opacity-30"
                        >
                          ↓
                        </button>
                      </>
                    ) : null}
                    <button
                      type="button"
                      title="移回发现池"
                      aria-label={`移回发现池：${item.title}`}
                      disabled={itemBusy}
                      onClick={() => void onReturnToBacklog(item)}
                      className="inline-flex h-6 items-center justify-center rounded-md px-1.5 text-[10.5px] text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text whitespace-nowrap"
                    >
                      退回
                    </button>
                  </div>
                </div>

                {/* Collapsible Today card detail drawer */}
                {detailExpanded && hasPeekDetail ? (
                  <div className="mt-2.5 space-y-2 border-t border-[var(--sf-border-subtle)] pt-2.5 text-xs">
                    {item.summary.trim().length > 0 ? (
                      <div className="leading-relaxed text-sf-text/90">
                        <ImMarkdownContent text={item.summary} onOpenUrl={onOpenExternalUrl} />
                      </div>
                    ) : null}
                    {item.files.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {item.files.map((filePath) => (
                          <button
                            key={filePath}
                            type="button"
                            title={`打开 ${filePath}`}
                            onClick={() => onOpenRepoFile(item.projectId, filePath)}
                            className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-2 py-0.5 font-mono text-[10.5px] text-sf-text transition-colors hover:border-[var(--sf-border-strong)]"
                          >
                            <span className="truncate">{filePath}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                    {item.notes && item.notes.trim().length > 0 ? (
                      <p className="rounded-lg bg-sf-recessed px-2.5 py-1.5 text-[11px] text-sf-muted">
                        备注：{item.notes.trim()}
                      </p>
                    ) : null}
                    {item.externalIssueUrl || item.prUrl ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {item.externalIssueUrl ? (
                          <button
                            type="button"
                            onClick={() => onOpenExternalUrl(item.externalIssueUrl!)}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-2 py-0.5 text-[10.5px] text-sf-text hover:border-[var(--sf-border-strong)]"
                          >
                            <CosmicIcon glyph="externalLink" size={10} />
                            <span>{item.externalIssueKey || '关联工单'}</span>
                          </button>
                        ) : null}
                        {item.prUrl ? (
                          <button
                            type="button"
                            onClick={() => onOpenExternalUrl(item.prUrl!)}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-2 py-0.5 text-[10.5px] text-sf-text hover:border-[var(--sf-border-strong)]"
                          >
                            <CosmicIcon glyph="wormholeLink" size={10} />
                            <span>查看 PR</span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })
        )}

        {/* Inline Quick Add */}
        {quickAddOpen ? (
          <form
            onSubmit={(e) => void handleQuickAddSubmit(e)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.nativeEvent.isComposing && !creatingQuick) {
                e.preventDefault();
                e.stopPropagation();
                setQuickAddOpen(false);
                setQuickTitle('');
              }
            }}
            className="rounded-xl border border-[var(--sf-border-strong)] bg-sf-elevated p-3 space-y-2.5"
          >
            <input
              type="text"
              autoFocus
              value={quickTitle}
              onChange={(e) => setQuickTitle(e.target.value)}
              placeholder="输入今日要推进的具体事项…"
              aria-label="快速记录今日任务标题"
              className="sf-input h-8 w-full rounded-lg px-2.5 text-xs"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <select
                  aria-label="任务优先级"
                  value={quickPriority}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === 'P0' || v === 'P1' || v === 'P2') {
                      setQuickPriority(v);
                    }
                  }}
                  className="sf-input h-7 rounded-lg px-2 text-[11px]"
                >
                  <option value="P0">P0</option>
                  <option value="P1">P1</option>
                  <option value="P2">P2</option>
                </select>
                <select
                  aria-label="任务分类"
                  value={quickCategory}
                  onChange={(e) => {
                    const matched = MAINTENANCE_CATEGORIES.find((c) => c.id === e.target.value);
                    if (matched) {
                      setQuickCategory(matched.id);
                    }
                  }}
                  className="sf-input h-7 rounded-lg px-2 text-[11px]"
                >
                  {MAINTENANCE_CATEGORIES.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-1.5">
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  disabled={creatingQuick}
                  onClick={() => {
                    setQuickAddOpen(false);
                    setQuickTitle('');
                  }}
                >
                  取消
                </SpacefoldButton>
                <SpacefoldButton
                  type="submit"
                  variant="primary"
                  size="xs"
                  loading={creatingQuick}
                  disabled={quickTitle.trim().length === 0}
                >
                  添加到今日
                </SpacefoldButton>
              </div>
            </div>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setQuickAddOpen(true)}
            className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--sf-border)] py-2 text-xs font-medium text-sf-muted transition-colors hover:border-[var(--sf-border-strong)] hover:bg-sf-recessed hover:text-sf-text"
          >
            <CosmicIcon glyph="plus" size={13} />
            <span>快速记一条</span>
          </button>
        )}
      </div>

      {/* Gentle Collapsible Carryover Bar */}
      {carryoverItems.length > 0 ? (
        <div className="shrink-0 border-t border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={carryoverExpanded}
              onClick={() => setCarryoverExpanded((prev) => !prev)}
              className="flex min-w-0 items-center gap-1.5 text-left text-xs font-medium text-sf-text"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-sf-amber" />
              <span className="truncate">
                昨日及之前未完成（{carryoverItems.length} 项）
              </span>
              <span className="shrink-0 text-[10.5px] text-sf-muted whitespace-nowrap">
                {carryoverExpanded ? '收起' : '展开'}
              </span>
            </button>
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <SpacefoldButton
                variant="secondary"
                size="xs"
                loading={carryoverBusy}
                onClick={() => void onCarryover('carryover')}
              >
                顺延到今天
              </SpacefoldButton>
              <SpacefoldButton
                variant="ghost"
                size="xs"
                disabled={carryoverBusy}
                onClick={() => void onCarryover('return_to_backlog')}
              >
                退回发现池
              </SpacefoldButton>
            </div>
          </div>

          {carryoverExpanded ? (
            <ul className="max-h-36 space-y-1 overflow-y-auto pt-1">
              {carryoverItems.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-lg bg-sf-elevated px-2.5 py-1.5 text-[11.5px]"
                >
                  <span className="min-w-0 flex-1 truncate text-sf-text">
                    {resolveStandupDisplay(item).text}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-sf-muted">
                    {item.todayDate}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={carryoverBusy}
                      onClick={() => void onCarryover('carryover', [item.id])}
                      className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-sf-text transition-colors hover:bg-sf-recessed"
                    >
                      顺延
                    </button>
                    <button
                      type="button"
                      disabled={carryoverBusy}
                      onClick={() => void onCarryover('return_to_backlog', [item.id])}
                      className="rounded px-1.5 py-0.5 text-[10.5px] text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text"
                    >
                      退回
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
        </>
      )}
    </aside>
  );
});
