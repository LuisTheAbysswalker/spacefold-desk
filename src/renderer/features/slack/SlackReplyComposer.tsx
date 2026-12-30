import { memo, useCallback, useRef, type ReactElement, type RefObject } from 'react';
import {
  AGY_EFFORT_OPTIONS,
  clampAgyEffortForModel,
  getAgyModelSpec,
  stripAgyEffortSuffix,
  type AgyEffortLevel,
} from '../../../shared/constants';
import type {
  SlackAgyConfigInput,
  SlackContextMessage,
  SlackMentionCandidate,
  SlackTodoCounts,
  SlackTodoItem,
  SpacefoldDeskApi,
} from '../../../shared/types';
import {
  CosmicIcon,
  SpacefoldOrb,
  SpacefoldProgressBar,
  type StatusTone,
} from '../../components/ui';
import { useDismissableLayer, type DismissReason } from '../../lib/useDismissableLayer';
import { AgyModelEffortPicker } from './AgyModelEffortPicker';
import { SlackLinkPopover, SlackMentionPopover } from './SlackComposerPopovers';
import { SlackFormattingToolbar } from './SlackFormattingToolbar';
import {
  AGY_ASSIST_ACTIONS,
  AGY_TONE_OPTIONS,
  useSlackComposer,
  type ReplySuccessPayload,
  type SlackComposerDraftCache,
} from './hooks/useSlackComposer';
import { SlackMessageContent } from './slack-mrkdwn';
import {
  formatChannelDisplayName,
  isDirectMessage,
  type EnsureSlackContextResult,
  type SlackActivePopover,
} from './slack-ui-utils';

export interface SlackReplyComposerProps {
  readonly api: SpacefoldDeskApi;
  readonly todo: SlackTodoItem;
  readonly cachedContextMessages: readonly SlackContextMessage[];
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly mentionTargets: readonly SlackMentionCandidate[];
  readonly mentionDirectoryCounts: {
    readonly userCount: number;
    readonly groupCount: number;
  };
  readonly loadingMentionTargets: boolean;
  readonly activeAgyModel: string;
  readonly activeAgyEffort: AgyEffortLevel;
  readonly savingAgyConfig: boolean;
  readonly externalAgyBusy?: boolean;
  readonly activePopover: SlackActivePopover;
  readonly draftCacheRef: RefObject<SlackComposerDraftCache>;
  readonly onSetActivePopover: (popover: SlackActivePopover) => void;
  readonly onUpdateAgyConfig: (input: SlackAgyConfigInput) => void | Promise<void>;
  readonly onOpenSettings?: () => void;
  readonly onRefreshMentionTargets: () => void;
  readonly ensureContextForTodo: (todoId: number) => Promise<EnsureSlackContextResult>;
  readonly onOpenUrl: (url: string) => void;
  readonly onBeginLocalMutation: () => void;
  readonly onEndLocalMutation: (options: {
    readonly refresh: boolean;
    readonly counts?: SlackTodoCounts;
  }) => Promise<void>;
  readonly onReplySuccess: (payload: ReplySuccessPayload) => void;
  readonly onSubmittingChange?: (submitting: boolean) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export const SlackReplyComposer = memo(function SlackReplyComposer({
  api,
  todo,
  cachedContextMessages,
  customEmojiMap,
  mentionTargets,
  mentionDirectoryCounts,
  loadingMentionTargets,
  activeAgyModel,
  activeAgyEffort,
  savingAgyConfig,
  externalAgyBusy = false,
  activePopover,
  draftCacheRef,
  onSetActivePopover,
  onUpdateAgyConfig,
  onOpenSettings,
  onRefreshMentionTargets,
  ensureContextForTodo,
  onOpenUrl,
  onBeginLocalMutation,
  onEndLocalMutation,
  onReplySuccess,
  onSubmittingChange,
  onNotify,
}: SlackReplyComposerProps): ReactElement {
  const agyConfigAnchorRef = useRef<HTMLDivElement | null>(null);
  const agyToneAnchorRef = useRef<HTMLDivElement | null>(null);
  const composerAnchorRef = useRef<HTMLElement | null>(null);

  const composer = useSlackComposer({
    api,
    todo,
    cachedContextMessages,
    mentionTargets,
    activePopover,
    externalAgyBusy,
    onSetActivePopover,
    ensureContextForTodo,
    draftCacheRef,
    onBeginLocalMutation,
    onEndLocalMutation,
    onReplySuccess,
    onSubmittingChange,
    onNotify,
  });

  const agyConfigOpen = activePopover === 'agy';
  const agyToneOpen = activePopover === 'tone';
  const linkPopoverOpen = activePopover === 'link';
  const selectedIsDm = isDirectMessage(todo);
  const activeToneSpec =
    AGY_TONE_OPTIONS.find((opt) => opt.id === composer.selectedTone) ?? AGY_TONE_OPTIONS[0]!;
  const activeModelSpec = getAgyModelSpec(activeAgyModel);
  const clampedEffort = clampAgyEffortForModel(activeAgyModel, activeAgyEffort);
  const activeEffortSpec = AGY_EFFORT_OPTIONS.find((opt) => opt.id === clampedEffort);
  const activeModelShortLabel =
    activeModelSpec?.shortLabel ?? stripAgyEffortSuffix(activeAgyModel);
  const activeEffortLabel = activeEffortSpec?.label ?? clampedEffort;
  const replyDestinationLabel = selectedIsDm
    ? '私信主窗口'
    : composer.sendToMainChannel
      ? '频道主窗口'
      : '线程回复';

  const closePopover = useCallback((): void => {
    onSetActivePopover('none');
  }, [onSetActivePopover]);

  const dismissComposerPopover = useCallback(
    (reason: DismissReason): void => {
      const wasLink = activePopover === 'link';
      onSetActivePopover('none');
      composer.clearActiveMention();
      if (reason === 'escape' && wasLink) {
        window.requestAnimationFrame(() => composer.replyTextareaRef.current?.focus());
      }
    },
    [activePopover, composer, onSetActivePopover],
  );

  useDismissableLayer({
    open: agyConfigOpen,
    containerRef: agyConfigAnchorRef,
    onDismiss: closePopover,
  });

  useDismissableLayer({
    open: agyToneOpen,
    containerRef: agyToneAnchorRef,
    onDismiss: closePopover,
  });

  useDismissableLayer({
    open: linkPopoverOpen || composer.mentionMenuVisible,
    containerRef: composerAnchorRef,
    onDismiss: dismissComposerPopover,
  });

  const handleOpenSettingsFromPopover = useCallback((): void => {
    onSetActivePopover('none');
    onOpenSettings?.();
  }, [onOpenSettings, onSetActivePopover]);

  const handleLinkUrlChange = useCallback(
    (value: string): void => {
      composer.setLinkUrlInput(value);
      if (composer.linkUrlError) {
        composer.setLinkUrlError(null);
      }
    },
    [composer],
  );

  const todoIsDeleted = Boolean(todo.isDeleted);
  const isAssistingThisTodo = composer.assistingState?.todoId === todo.id;
  const isBusyThisTodo = todoIsDeleted || composer.submittingReply || isAssistingThisTodo;
  const hasReplyDraft = composer.currentReplyDraft.trim().length > 0;
  const sendDisabled =
    todoIsDeleted || !hasReplyDraft || composer.submittingReply || composer.assistingState !== null;
  const displayedTextareaValue =
    isAssistingThisTodo && composer.streamingReplyText.length > 0
      ? composer.streamingReplyText
      : composer.currentReplyDraft;

  return (
    <section
      ref={composerAnchorRef}
      aria-label="Slack 回复输入框"
      className={`rounded-2xl border border-[var(--sf-border)] bg-sf-elevated shadow-sf-card transition-colors focus-within:border-[var(--sf-border-strong)] ${
        composer.mentionMenuVisible || linkPopoverOpen || agyConfigOpen || agyToneOpen
          ? 'relative z-30'
          : 'relative z-10'
      }`}
    >
      {linkPopoverOpen ? (
        <SlackLinkPopover
          linkLabelInput={composer.linkLabelInput}
          linkUrlInput={composer.linkUrlInput}
          linkUrlError={composer.linkUrlError}
          linkUrlInputRef={composer.linkUrlInputRef}
          onChangeLabel={composer.setLinkLabelInput}
          onChangeUrl={handleLinkUrlChange}
          onCancel={closePopover}
          onSubmit={composer.handleConfirmInsertLink}
        />
      ) : null}

      {composer.mentionMenuVisible ? (
        <SlackMentionPopover
          activeMention={composer.activeMention}
          mentionTargetsCount={mentionTargets.length}
          mentionDirectoryCounts={mentionDirectoryCounts}
          loadingMentionTargets={loadingMentionTargets}
          visibleMentionOptions={composer.visibleMentionOptions}
          safeMentionIndex={composer.safeMentionIndex}
          mentionOptionRefs={composer.mentionOptionRefs}
          onHoverIndex={composer.setMentionActiveIndex}
          onSelectOption={composer.handleSelectMentionOption}
          onRefreshTargets={onRefreshMentionTargets}
        />
      ) : null}

      <form onSubmit={(e) => void composer.handleExplicitReplySubmit(e)}>
        {/* Tier 1: Slack-Native Rich-Text Formatting Toolbar */}
        {composer.formatBarOpen ? (
          <SlackFormattingToolbar
            previewMode={composer.effectivePreviewMode}
            disabled={isBusyThisTodo}
            linkPopoverOpen={linkPopoverOpen}
            hasDraftText={hasReplyDraft}
            onFormat={composer.handleApplyFormatCommand}
            onToggleLinkPopover={composer.handleOpenLinkPopover}
            onTogglePreview={composer.handleTogglePreview}
          />
        ) : null}

        {/* Tier 2: Seamless Borderless Input Canvas or Live Slack Rich-Text Preview */}
        {composer.effectivePreviewMode ? (
          <div
            aria-label="Slack 富文本预览"
            className="max-h-40 min-h-[78px] overflow-y-auto px-3.5 pt-3 pb-2.5 text-[13px] text-sf-text"
          >
            <SlackMessageContent
              text={composer.previewRenderedText}
              customEmojiMap={customEmojiMap}
              onOpenUrl={onOpenUrl}
              className="text-[13px] text-sf-text"
            />
          </div>
        ) : (
          <textarea
            ref={composer.replyTextareaRef}
            rows={3}
            maxLength={4000}
            value={displayedTextareaValue}
            onFocus={composer.handleTextareaFocus}
            onBlur={composer.handleTextareaBlur}
            onChange={(e) =>
              composer.handleReplyDraftChange(
                e.target.value,
                e.currentTarget.selectionStart ?? e.target.value.length,
              )
            }
            onClick={(e) =>
              composer.handleReplyCaretSync(
                e.currentTarget.value,
                e.currentTarget.selectionStart ?? e.currentTarget.value.length,
              )
            }
            onKeyUp={(e) => {
              if (
                e.key === 'ArrowLeft' ||
                e.key === 'ArrowRight' ||
                e.key === 'Home' ||
                e.key === 'End'
              ) {
                composer.handleReplyCaretSync(
                  e.currentTarget.value,
                  e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                );
              }
            }}
            onKeyDown={composer.handleReplyKeyDown}
            onPaste={composer.handleReplyPaste}
            disabled={isBusyThisTodo}
            aria-label="Slack 回复内容"
            aria-autocomplete="list"
            aria-expanded={composer.mentionMenuVisible}
            placeholder={
              todoIsDeleted
                ? '原消息已在 Slack 中撤回，无法继续回复'
                : `回复至${
                    selectedIsDm
                      ? '私信主窗口'
                      : composer.sendToMainChannel
                        ? formatChannelDisplayName(todo.channelName)
                        : '当前线程'
                  }，支持 @提及 与 Slack 富文本（*粗体* _斜体_ ~删除~ 列表 代码块）…`
            }
            className="block max-h-40 min-h-[78px] w-full resize-y bg-transparent px-3.5 pt-3 pb-1.5 text-[13px] leading-relaxed text-sf-text placeholder:text-sf-muted/80 focus:outline-none disabled:opacity-50"
          />
        )}

        {/* Tier 2.5: Slack-style inline "Also send to #channel" checkbox */}
        {!selectedIsDm ? (
          <div className="px-3.5 pb-1.5">
            <label className="inline-flex items-center gap-2 text-xs text-sf-muted transition hover:text-sf-text cursor-pointer select-none">
              <input
                type="checkbox"
                checked={composer.sendToMainChannel}
                disabled={todoIsDeleted}
                onChange={(e) => composer.setSendToMainChannel(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-sf-border accent-[var(--sf-accent)]"
              />
              <span>
                同时/改为发到{' '}
                <strong className="font-medium text-sf-text">
                  {formatChannelDisplayName(todo.channelName)}
                </strong>
              </span>
            </label>
          </div>
        ) : null}

        <SpacefoldProgressBar
          active={composer.assistingState?.todoId === todo.id}
          className="rounded-none"
        />

        {/* Tier 3: Unified Slack + Inline AGY Bottom Action Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pb-2 pt-1">
          <div className="flex flex-wrap items-center gap-1 min-w-0">
            <button
              type="button"
              aria-label="切换富文本格式工具栏"
              aria-pressed={composer.formatBarOpen}
              title={composer.formatBarOpen ? '隐藏富文本格式工具栏' : '显示富文本格式工具栏'}
              disabled={isBusyThisTodo}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => composer.setFormatBarOpen((prev) => !prev)}
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[11.5px] font-semibold leading-none transition disabled:opacity-45 ${
                composer.formatBarOpen
                  ? 'bg-sf-accent-soft text-sf-text'
                  : 'text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
              }`}
            >
              Aa
            </button>
            <button
              type="button"
              aria-label="提及成员或群组"
              aria-haspopup="listbox"
              aria-expanded={composer.mentionMenuVisible}
              title="输入 @ 或点击此处提及工作区成员、群组或频道"
              disabled={isBusyThisTodo}
              onMouseDown={(e) => e.preventDefault()}
              onClick={composer.handleClickMentionTrigger}
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[13px] font-semibold leading-none transition disabled:opacity-45 ${
                composer.mentionMenuVisible
                  ? 'bg-sf-accent-soft text-sf-text'
                  : 'text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
              }`}
            >
              @
            </button>

            <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-[var(--sf-border-subtle)]" />

            {/* Inline AI Model & Effort Selector (Antigravity composer bar style) */}
            <div ref={agyConfigAnchorRef} className="relative flex items-center">
              <button
                type="button"
                aria-label="配置 AGY 模型与思考深度"
                aria-expanded={agyConfigOpen}
                aria-haspopup="dialog"
                disabled={composer.assistingState !== null || externalAgyBusy || savingAgyConfig}
                onClick={() => onSetActivePopover(agyConfigOpen ? 'none' : 'agy')}
                title="切换 AI 助手模型与思考深度（AI 仅填本地草稿，不自动发送）"
                className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] transition disabled:opacity-50 ${
                  agyConfigOpen
                    ? 'bg-sf-accent-soft text-sf-text'
                    : 'text-sf-text/90 hover:bg-sf-recessed hover:text-sf-text'
                }`}
              >
                <CosmicIcon glyph="sparkle" size={13} className="shrink-0 text-sf-text/85" />
                <span className="inline-flex items-baseline leading-none">
                  <span className="font-medium text-sf-text">{activeModelShortLabel}</span>
                  <span className="mx-1 text-[11px] font-normal text-sf-muted"> · </span>
                  <span className="text-[11px] font-normal text-sf-muted">{activeEffortLabel}</span>
                </span>
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 12 12"
                  fill="none"
                  aria-hidden="true"
                  className={`shrink-0 text-sf-muted transition-transform duration-150 ${
                    agyConfigOpen ? 'rotate-180' : ''
                  }`}
                >
                  <path
                    d="M3 4.5L6 7.5L9 4.5"
                    stroke="currentColor"
                    strokeWidth="1.35"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>

              {agyConfigOpen ? (
                <AgyModelEffortPicker
                  variant="popover"
                  align="left"
                  model={activeAgyModel}
                  effort={activeAgyEffort}
                  saving={savingAgyConfig}
                  onChange={onUpdateAgyConfig}
                  onOpenSettings={onOpenSettings ? handleOpenSettingsFromPopover : undefined}
                />
              ) : null}
            </div>

            {/* Compact AGY Tone Preset Popover Selector */}
            <div ref={agyToneAnchorRef} className="relative flex items-center">
              <button
                type="button"
                aria-label="选择 AGY 回复语气"
                aria-haspopup="menu"
                aria-expanded={agyToneOpen}
                title="切换 AGY 回复语气预设"
                disabled={
                  todoIsDeleted ||
                  composer.submittingReply ||
                  composer.assistingState !== null ||
                  externalAgyBusy
                }
                onClick={() => onSetActivePopover(agyToneOpen ? 'none' : 'tone')}
                className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition disabled:opacity-45 ${
                  agyToneOpen || composer.selectedTone !== 'default'
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                    : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text/85 hover:border-[var(--sf-border)] hover:text-sf-text'
                }`}
              >
                <span>语气：{activeToneSpec.label}</span>
                <span aria-hidden="true" className="text-[9px] text-sf-muted">
                  {agyToneOpen ? '▴' : '▾'}
                </span>
              </button>

              {agyToneOpen ? (
                <div
                  role="menu"
                  aria-label="AGY 回复语气预设"
                  className="sf-popover absolute bottom-full left-0 z-30 mb-2 w-[148px] rounded-xl border border-[var(--sf-border-strong)] p-1 shadow-sf-glass"
                >
                  {AGY_TONE_OPTIONS.map((toneOpt) => {
                    const active = composer.selectedTone === toneOpt.id;
                    return (
                      <button
                        key={toneOpt.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        onClick={() => {
                          composer.setSelectedTone(toneOpt.id);
                          onSetActivePopover('none');
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                          active
                            ? 'bg-sf-accent-soft font-medium text-sf-text'
                            : 'text-sf-text/85 hover:bg-sf-recessed hover:text-sf-text'
                        }`}
                      >
                        <span>{toneOpt.label}</span>
                        {active ? (
                          <CosmicIcon glyph="checkMark" size={11} className="shrink-0 text-sf-emerald" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>

            {/* Cohesive Segmented AGY Writing Actions */}
            <div
              role="group"
              aria-label="AGY 写作操作"
              className="inline-flex h-7 items-center divide-x divide-[var(--sf-border-subtle)] overflow-hidden rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed"
            >
              {AGY_ASSIST_ACTIONS.map((item) => {
                const isRunningThis =
                  composer.assistingState?.todoId === todo.id &&
                  composer.assistingState.action === item.action;
                const needsDraftMissing = item.requiresDraft && !hasReplyDraft;
                const isActionDisabled =
                  todoIsDeleted ||
                  composer.submittingReply ||
                  composer.assistingState !== null ||
                  externalAgyBusy ||
                  needsDraftMissing;
                return (
                  <button
                    key={item.action}
                    type="button"
                    aria-label={item.label}
                    aria-busy={isRunningThis || undefined}
                    title={needsDraftMissing ? `${item.title}（需先输入草稿）` : item.title}
                    disabled={isActionDisabled}
                    onClick={() => void composer.handleAgyAssist(item.action)}
                    className={`inline-flex h-full items-center gap-1 whitespace-nowrap px-2 text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed ${
                      isRunningThis
                        ? 'bg-sf-accent-soft text-sf-text'
                        : item.action === 'draft'
                          ? 'px-2.5 text-sf-text hover:bg-sf-accent-soft disabled:opacity-45'
                          : 'text-sf-text/85 hover:bg-sf-accent-soft hover:text-sf-text disabled:text-sf-muted/60 disabled:hover:bg-transparent'
                    }`}
                  >
                    {isRunningThis ? <SpacefoldOrb size={11} /> : null}
                    <span>{item.shortLabel}</span>
                  </button>
                );
              })}
            </div>

            {composer.assistingState !== null ? (
              <div className="inline-flex items-center gap-1.5">
                {isAssistingThisTodo ? (
                  <span className="text-[11px] text-sf-muted">AI 生成中…</span>
                ) : null}
                <button
                  type="button"
                  onClick={() => void composer.handleCancelAgyAssist()}
                  className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-sf-crimson/90 transition hover:bg-sf-recessed hover:text-sf-crimson"
                >
                  <CosmicIcon glyph="closeX" size={11} />
                  <span>停止</span>
                </button>
              </div>
            ) : composer.hasPreviousDraft ? (
              <button
                type="button"
                disabled={composer.submittingReply}
                onClick={composer.handleUndoAgyAssist}
                className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-sf-muted transition hover:bg-sf-recessed hover:text-sf-text disabled:opacity-45"
              >
                <CosmicIcon glyph="orbitalSync" size={11} />
                <span>撤销改写</span>
              </button>
            ) : null}
          </div>

          <button
            type="submit"
            aria-label={`确认发送（${replyDestinationLabel}）`}
            aria-busy={composer.submittingReply || undefined}
            title={
              sendDisabled
                ? `输入内容后按 ⌘Enter / Ctrl+Enter 或点击发送至${replyDestinationLabel}`
                : `确认发送至${replyDestinationLabel}（⌘Enter / Ctrl+Enter 或人工点击触发，不自动重试）`
            }
            disabled={sendDisabled}
            className={`inline-flex h-7 w-8 shrink-0 items-center justify-center rounded-lg transition-all duration-150 ${
              sendDisabled
                ? 'cursor-not-allowed bg-transparent text-sf-muted/55'
                : 'bg-sf-accent text-[var(--sf-on-accent)] shadow-sm hover:opacity-90 active:scale-[0.95]'
            }`}
          >
            {composer.submittingReply ? (
              <SpacefoldOrb size={13} />
            ) : (
              <CosmicIcon glyph="paperSend" size={14} />
            )}
          </button>
        </div>
      </form>
    </section>
  );
});
