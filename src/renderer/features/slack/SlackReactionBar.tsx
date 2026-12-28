import { memo, useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { formatReactionAccessibleLabel } from '../../../shared/slack-emoji';
import type {
  SlackReactionOption,
  SlackTodoItem,
  SlackTodoStatus,
} from '../../../shared/types';
import { CosmicIcon, SpacefoldOrb } from '../../components/ui';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import { useLocalStorageFlag } from '../../lib/useLocalStorageFlag';
import { SlackEmojiPickerPopover, SlackEmojiVisual } from './SlackEmojiPickerPopover';
import { SNOOZE_OPTIONS, type SlackActivePopover } from './slack-ui-utils';

const INLINE_QUICK_REACTION_COUNT = 3;
const SLACK_REACT_MARK_DONE_STORAGE_KEY = 'spacefold-desk:slack-react-mark-done';

function formatDefaultCustomSnoozeValue(): string {
  const future = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T${pad(
    future.getHours(),
  )}:${pad(future.getMinutes())}`;
}

export interface SlackReactionBarProps {
  readonly todo: SlackTodoItem;
  readonly reactionOptions: readonly SlackReactionOption[];
  readonly customEmojiMap: Readonly<Record<string, string>>;
  readonly hasCustomEmojiImages: boolean;
  readonly loadingReactions: boolean;
  readonly submittingReaction: string | null;
  readonly submittingReply: boolean;
  readonly updatingStatus: boolean;
  readonly activePopover: SlackActivePopover;
  readonly isAggregatedCluster?: boolean;
  readonly aggregatedCount?: number;
  readonly onSetActivePopover: (popover: SlackActivePopover) => void;
  readonly onReact: (todo: SlackTodoItem, emoji: string, markDone: boolean) => void;
  readonly onRefreshReactions: () => void;
  readonly onUpdateStatus: (
    todo: SlackTodoItem,
    nextStatus: SlackTodoStatus,
    until?: string,
  ) => void;
}

export const SlackReactionBar = memo(function SlackReactionBar({
  todo,
  reactionOptions,
  customEmojiMap,
  hasCustomEmojiImages,
  loadingReactions,
  submittingReaction,
  submittingReply,
  updatingStatus,
  activePopover,
  isAggregatedCluster = false,
  aggregatedCount = 1,
  onSetActivePopover,
  onReact,
  onRefreshReactions,
  onUpdateStatus,
}: SlackReactionBarProps): ReactElement {
  const [reactMarkDone, setReactMarkDone] = useLocalStorageFlag(
    SLACK_REACT_MARK_DONE_STORAGE_KEY,
    true,
  );
  const reactionPickerAnchorRef = useRef<HTMLDivElement | null>(null);
  const snoozeMenuAnchorRef = useRef<HTMLDivElement | null>(null);
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState<boolean>(false);
  const [customSnoozeValue, setCustomSnoozeValue] = useState<string>('');
  const [customSnoozeError, setCustomSnoozeError] = useState<string | null>(null);

  const reactionPickerOpen = activePopover === 'reaction';
  const snoozeMenuOpen = activePopover === 'snooze';
  const reactionsDisabled = Boolean(todo.isDeleted);
  const isClosed = todo.status === 'done' || todo.status === 'ignored';
  const showMarkDoneCheckbox = todo.status === 'pending' || todo.status === 'snoozed';
  const effectiveMarkDone = showMarkDoneCheckbox ? reactMarkDone : false;
  const hideGlobalReactionStrip = isClosed && isAggregatedCluster;

  useEffect(() => {
    if (!snoozeMenuOpen) {
      setCustomSnoozeOpen(false);
      setCustomSnoozeError(null);
    }
  }, [snoozeMenuOpen]);

  const handleConfirmCustomSnooze = useCallback((): void => {
    if (!customSnoozeValue.trim()) {
      setCustomSnoozeError('请选择延后时间');
      return;
    }
    const parsedMs = new Date(customSnoozeValue).getTime();
    if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
      setCustomSnoozeError('请选择未来的时间');
      return;
    }
    setCustomSnoozeError(null);
    setCustomSnoozeOpen(false);
    onSetActivePopover('none');
    onUpdateStatus(todo, 'snoozed', String(parsedMs));
  }, [customSnoozeValue, onSetActivePopover, onUpdateStatus, todo]);

  const closePopover = useCallback((): void => {
    onSetActivePopover('none');
  }, [onSetActivePopover]);

  useDismissableLayer({
    open: reactionPickerOpen,
    containerRef: reactionPickerAnchorRef,
    onDismiss: closePopover,
  });

  useDismissableLayer({
    open: snoozeMenuOpen,
    containerRef: snoozeMenuAnchorRef,
    onDismiss: closePopover,
  });

  const handleSelectPickerEmoji = useCallback(
    (emoji: string): void => {
      onReact(todo, emoji, effectiveMarkDone);
    },
    [effectiveMarkDone, onReact, todo],
  );

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-3 ${
        reactionPickerOpen || snoozeMenuOpen ? 'relative z-30' : 'relative z-10'
      }`}
    >
      {/* Left: Flat 3-emoji Slack quick-reaction strip (hidden on closed multi-message clusters to avoid ambiguous target) */}
      {hideGlobalReactionStrip ? (
        <span className="text-[11px] text-sf-muted">
          点击上方单条消息可单独贴表情或跳 Slack 原文
        </span>
      ) : (
        <div ref={reactionPickerAnchorRef} className="relative flex flex-wrap items-center gap-2">
          <div role="group" aria-label="快捷表情回应" className="inline-flex items-center gap-0.5">
            {reactionOptions.slice(0, INLINE_QUICK_REACTION_COUNT).map((reaction) => {
              const accessibleLabel = formatReactionAccessibleLabel(reaction.emoji, reaction.aliasOf);
              const isSubmittingThis = submittingReaction === reaction.emoji;
              const tooltip =
                reaction.source === 'frequent' && reaction.count > 0
                  ? `:${reaction.emoji}: · ${accessibleLabel}（常用 ${reaction.count} 次）`
                  : `:${reaction.emoji}: · ${accessibleLabel}`;
              return (
                <button
                  key={reaction.emoji}
                  type="button"
                  aria-label={accessibleLabel}
                  aria-busy={isSubmittingThis || undefined}
                  title={tooltip}
                  disabled={reactionsDisabled || submittingReaction !== null || submittingReply}
                  onClick={() => onReact(todo, reaction.emoji, effectiveMarkDone)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-sf-text transition-all duration-150 hover:scale-110 hover:bg-sf-recessed active:scale-95 disabled:opacity-45"
                >
                  {isSubmittingThis ? (
                    <SpacefoldOrb size={13} />
                  ) : (
                    <SlackEmojiVisual
                      emoji={reaction.emoji}
                      imageUrl={reaction.imageUrl}
                      aliasOf={reaction.aliasOf}
                      customEmojiMap={customEmojiMap}
                      size="md"
                    />
                  )}
                </button>
              );
            })}

            <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-[var(--sf-border-subtle)]" />

            <button
              type="button"
              aria-expanded={reactionPickerOpen}
              aria-haspopup="dialog"
              aria-label="添加表情回应"
              title={reactionsDisabled ? '原消息已撤回，无法添加表情' : '添加表情回应（Slack 表情选择器）'}
              disabled={reactionsDisabled}
              onClick={() => onSetActivePopover(reactionPickerOpen ? 'none' : 'reaction')}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors disabled:opacity-45 ${
                reactionPickerOpen
                  ? 'bg-sf-accent-soft text-sf-text'
                  : 'text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
              }`}
            >
              <CosmicIcon glyph="addReaction" size={15} />
            </button>
          </div>

          {showMarkDoneCheckbox ? (
            <>
              <span aria-hidden="true" className="h-3.5 w-px bg-[var(--sf-border-subtle)]" />

              <label
                className="inline-flex items-center gap-1.5 text-[11.5px] text-sf-muted transition hover:text-sf-text cursor-pointer select-none"
                title="开启时，点击表情回应会自动将待办标为已完成；关闭则仅发送表情、保留待办"
              >
                <input
                  type="checkbox"
                  checked={reactMarkDone}
                  onChange={(e) => setReactMarkDone(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-sf-border accent-[var(--sf-accent)]"
                />
                <span>回应后完成</span>
              </label>
            </>
          ) : null}

          {/* Floating Slack-style Emoji Picker Popover (state fully isolated inside popover) */}
          {reactionPickerOpen ? (
            <SlackEmojiPickerPopover
              reactionOptions={reactionOptions}
              customEmojiMap={customEmojiMap}
              hasCustomEmojiImages={hasCustomEmojiImages}
              loadingReactions={loadingReactions}
              submittingReaction={submittingReaction}
              submittingReply={submittingReply}
              reactMarkDone={effectiveMarkDone}
              onSelectEmoji={handleSelectPickerEmoji}
              onRefreshReactions={onRefreshReactions}
            />
          ) : null}
        </div>
      )}

      {/* Right: Unified Monochrome Segmented Triage Bar + Upward Snooze Popover */}
      <div
        ref={snoozeMenuAnchorRef}
        role="group"
        aria-label="待办快捷处理"
        className="relative inline-flex items-center rounded-lg border border-[var(--sf-border)] bg-sf-recessed p-0.5"
      >
        {todo.status !== 'done' ? (
          <button
            type="button"
            disabled={updatingStatus}
            title={
              aggregatedCount > 1
                ? `将该线程下的 ${aggregatedCount} 条待办一键标为完成`
                : '标为已完成'
            }
            onClick={() => onUpdateStatus(todo, 'done')}
            className="inline-flex h-6 items-center gap-1.5 rounded-md px-2.5 text-[11.5px] font-medium text-sf-text transition hover:bg-sf-elevated disabled:opacity-45"
          >
            {updatingStatus ? (
              <SpacefoldOrb size={12} />
            ) : (
              <CosmicIcon glyph="checkMark" size={12} className="shrink-0 text-sf-emerald" />
            )}
            <span>标完成</span>
            {aggregatedCount > 1 ? (
              <span className="rounded bg-sf-elevated px-1 py-[1px] text-[10px] text-sf-muted sf-tabular">
                {aggregatedCount}
              </span>
            ) : null}
          </button>
        ) : null}

        {todo.status !== 'pending' ? (
          <button
            type="button"
            disabled={updatingStatus}
            title={
              aggregatedCount > 1
                ? `将该线程下的 ${aggregatedCount} 条记录恢复为待处理`
                : '恢复至待处理'
            }
            onClick={() => onUpdateStatus(todo, 'pending')}
            className="inline-flex h-6 items-center gap-1.5 rounded-md px-2.5 text-[11.5px] font-medium text-sf-text transition hover:bg-sf-elevated disabled:opacity-45"
          >
            <CosmicIcon glyph="orbitalSync" size={12} className="shrink-0" />
            <span>恢复待办</span>
            {aggregatedCount > 1 ? (
              <span className="rounded bg-sf-elevated px-1 py-[1px] text-[10px] text-sf-muted sf-tabular">
                {aggregatedCount}
              </span>
            ) : null}
          </button>
        ) : null}

        <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-[var(--sf-border-subtle)]" />

        <button
          type="button"
          aria-label="延后待办"
          aria-haspopup="menu"
          aria-expanded={snoozeMenuOpen}
          disabled={updatingStatus}
          onClick={() => onSetActivePopover(snoozeMenuOpen ? 'none' : 'snooze')}
          className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] transition disabled:opacity-45 ${
            snoozeMenuOpen
              ? 'bg-sf-elevated font-medium text-sf-text'
              : 'text-sf-muted hover:bg-sf-elevated hover:text-sf-text'
          }`}
        >
          <CosmicIcon glyph="snoozeClock" size={12} className="shrink-0" />
          <span>延后</span>
          <span className="text-[9px] opacity-70" aria-hidden="true">
            {snoozeMenuOpen ? '▴' : '▾'}
          </span>
        </button>

        {todo.status !== 'ignored' ? (
          <>
            <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-[var(--sf-border-subtle)]" />
            <button
              type="button"
              disabled={updatingStatus}
              onClick={() => onUpdateStatus(todo, 'ignored')}
              className="inline-flex h-6 items-center rounded-md px-2 text-[11.5px] text-sf-muted transition hover:bg-sf-elevated hover:text-sf-text disabled:opacity-45"
            >
              忽略
            </button>
          </>
        ) : null}

        {snoozeMenuOpen ? (
          <div
            role="menu"
            aria-label="选择延后时长"
            className="sf-popover absolute bottom-full right-0 z-30 mb-2 w-[224px] rounded-xl border border-[var(--sf-border-strong)] p-1 shadow-sf-glass"
          >
            {SNOOZE_OPTIONS.map((opt) => (
              <button
                key={opt.until}
                type="button"
                role="menuitem"
                disabled={updatingStatus}
                onClick={() => {
                  onSetActivePopover('none');
                  onUpdateStatus(todo, 'snoozed', opt.until);
                }}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-sf-text transition hover:bg-sf-accent-soft disabled:opacity-45"
              >
                <span>{opt.label}</span>
                <span className="font-mono text-[10px] text-sf-muted">{opt.hint}</span>
              </button>
            ))}

            <div className="my-1 border-t border-[var(--sf-border-subtle)]" />

            <button
              type="button"
              role="menuitem"
              disabled={updatingStatus}
              aria-expanded={customSnoozeOpen}
              onClick={() => {
                setCustomSnoozeOpen((prev) => {
                  const next = !prev;
                  if (next && !customSnoozeValue) {
                    setCustomSnoozeValue(formatDefaultCustomSnoozeValue());
                  }
                  setCustomSnoozeError(null);
                  return next;
                });
              }}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-sf-text transition hover:bg-sf-accent-soft disabled:opacity-45"
            >
              <span>自定义时间…</span>
              <span className="font-mono text-[10px] text-sf-muted">
                {customSnoozeOpen ? '▴' : '▾'}
              </span>
            </button>

            {customSnoozeOpen ? (
              <div className="mt-1 space-y-1.5 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed p-2">
                <input
                  type="datetime-local"
                  aria-label="自定义延后时间"
                  value={customSnoozeValue}
                  onChange={(e) => {
                    setCustomSnoozeValue(e.target.value);
                    if (customSnoozeError) {
                      setCustomSnoozeError(null);
                    }
                  }}
                  className="w-full rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2 py-1 text-[11px] text-sf-text focus:border-[var(--sf-border-strong)] focus:outline-none"
                />
                {customSnoozeError ? (
                  <p className="text-[10.5px] text-sf-amber">{customSnoozeError}</p>
                ) : null}
                <button
                  type="button"
                  disabled={updatingStatus}
                  onClick={handleConfirmCustomSnooze}
                  className="w-full rounded-lg bg-sf-accent px-2.5 py-1 text-[11px] font-medium text-[var(--sf-on-accent)] transition hover:opacity-90 disabled:opacity-45"
                >
                  确认延后
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});
