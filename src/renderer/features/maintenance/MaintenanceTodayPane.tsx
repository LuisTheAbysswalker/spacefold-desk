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
import {
  CATEGORY_LABEL_MAP,
  CATEGORY_TONE_MAP,
  MAINTENANCE_CATEGORIES,
  STANDUP_PRESETS,
  formatLocalizedTodayHeading,
  sortTodayItemsForDisplay,
} from './maintenance-ui-utils';

export interface MaintenanceTodayPaneProps {
  readonly projectId: string;
  readonly todayDate: string;
  readonly todayItems: readonly MaintenanceItem[];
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
  readonly onHandoffToAi: (item: MaintenanceItem) => void;
}

export const MaintenanceTodayPane = memo(function MaintenanceTodayPane({
  projectId,
  todayDate,
  todayItems,
  carryoverItems,
  busyKeys,
  onToggleDone,
  onToggleInProgress,
  onReorderToday,
  onReturnToBacklog,
  onCarryover,
  onCreateQuickItem,
  onCopyStandup,
  onHandoffToAi,
}: MaintenanceTodayPaneProps): ReactElement {
  const [standupFormat, setStandupFormat] = useState<MaintenanceStandupFormat>('compact');
  const [presetMenuOpen, setPresetMenuOpen] = useState<boolean>(false);
  const [quickAddOpen, setQuickAddOpen] = useState<boolean>(false);
  const [quickTitle, setQuickTitle] = useState<string>('');
  const [quickPriority, setQuickPriority] = useState<MaintenancePriority>('P1');
  const [quickCategory, setQuickCategory] = useState<MaintenanceCategory>('feature');
  const [carryoverExpanded, setCarryoverExpanded] = useState<boolean>(false);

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

  return (
    <aside
      aria-label="今日安排 Today"
      className="flex min-w-[330px] max-w-[540px] flex-[38] flex-col overflow-hidden bg-sf-surface"
    >
      {/* Sticky Today Header */}
      <div className="shrink-0 border-b border-[var(--sf-border-subtle)] px-5 py-3.5 space-y-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-[13px] font-semibold tracking-tight text-sf-text">今日安排</h2>
              <span className="rounded-full bg-sf-recessed px-2 py-0.5 text-[10.5px] font-medium text-sf-muted sf-tabular">
                {doneCount}/{totalCount}
              </span>
            </div>
            <p className="mt-0.5 text-[11.5px] text-sf-muted">
              {formatLocalizedTodayHeading(todayDate)}
            </p>
          </div>

          {/* One-click Standup Copy + Preset selector */}
          <div ref={presetMenuRef} className="relative flex shrink-0 items-center gap-1">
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
        </div>

        <SpacefoldProgressBar
          value={progressValue}
          tone={totalCount > 0 && doneCount === totalCount ? 'emerald' : 'neutral'}
        />
      </div>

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
            const activeIdx = activeIndexById.get(item.id) ?? -1;
            const canMoveUp = !isDone && activeIdx > 0;
            const canMoveDown = !isDone && activeIdx >= 0 && activeIdx < activeItems.length - 1;
            const itemBusy = busyKeys.has(`item:${item.id}`) || reordering;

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
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`text-[13px] font-medium leading-snug ${
                          isDone ? 'text-sf-muted line-through' : 'text-sf-text'
                        }`}
                      >
                        {item.title}
                      </span>
                    </div>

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
                <div className="mt-2.5 flex items-center justify-between gap-1.5 border-t border-[var(--sf-border-subtle)] pt-2">
                  <div className="flex items-center gap-1">
                    {!isDone ? (
                      <button
                        type="button"
                        disabled={itemBusy}
                        onClick={() => void onToggleInProgress(item)}
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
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
                      onClick={() => onHandoffToAi(item)}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text"
                    >
                      <CosmicIcon glyph="antigravity" size={11} />
                      <span>交给 AI 开干</span>
                    </button>
                  </div>

                  <div className="flex items-center gap-0.5">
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
                      className="inline-flex h-6 items-center justify-center rounded-md px-1.5 text-[10.5px] text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text"
                    >
                      退回
                    </button>
                  </div>
                </div>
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
          <div className="flex items-center justify-between gap-2">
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
              <span className="text-[10.5px] text-sf-muted">
                {carryoverExpanded ? '收起' : '展开'}
              </span>
            </button>
            <div className="flex shrink-0 items-center gap-1.5">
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
            <ul className="max-h-32 space-y-1 overflow-y-auto pt-1">
              {carryoverItems.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-lg bg-sf-elevated px-2.5 py-1.5 text-[11.5px]"
                >
                  <span className="truncate text-sf-text">{item.title}</span>
                  <span className="shrink-0 font-mono text-[10px] text-sf-muted">
                    {item.todayDate}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
});
