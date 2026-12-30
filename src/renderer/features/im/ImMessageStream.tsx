import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import type {
  LocalImBackend,
  LocalImChat,
  LocalImEffort,
  LocalImMessage,
  LocalImReactionEmojiMap,
  LocalImTopic,
  LocalImUnifiedApprovalDecision,
} from '../../../shared/local-im-types';
import type {
  GitHubLinkPreview,
  SlackPermalinkPreview,
  SpacefoldDeskApi,
} from '../../../shared/types';
import { CosmicIcon, EmptyErrorState, SpacefoldButton } from '../../components/ui';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import type { ImAttachmentImage } from './ImAttachmentGallery';
import { ImAvatar } from './ImAvatar';
import { ImMessageBubble } from './ImMessageBubble';
import { clampMenuPosition, formatImDayLabel, type ImDisplayMessage } from './im-ui-utils';

interface MessageContextMenuState {
  readonly message: LocalImMessage;
  readonly x: number;
  readonly y: number;
  readonly selectedText: string;
}

export interface ImMessageStreamProps {
  readonly api: SpacefoldDeskApi;
  readonly chat: LocalImChat;
  readonly topic: LocalImTopic | null;
  readonly messages: readonly ImDisplayMessage[];
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly hasMore: boolean;
  readonly isActive?: boolean;
  readonly actionBusy: boolean;
  readonly stopBusy?: boolean;
  readonly busyApprovalIds?: ReadonlySet<string>;
  readonly composerDisabled: boolean;
  readonly highlightedMessageId: string | null;
  readonly highlightNonce: number;
  readonly reactionEmojis?: LocalImReactionEmojiMap;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly imageCacheRef: RefObject<Map<string, ImAttachmentImage>>;
  readonly onLoadEarlier: () => void | Promise<void>;
  readonly onReply: (message: LocalImMessage) => void;
  readonly onJumpToMessage: (messageId: string) => void;
  readonly onCopyText: (text: string, toastLabel?: string) => void;
  readonly onOpenUrl: (url: string) => void;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly onOpenSlackPermalink?: (url: string, preview?: SlackPermalinkPreview) => void;
  readonly onOpenGitHubLink?: (url: string, preview?: GitHubLinkPreview) => void;
  readonly onOpenFileChip: (fileUrl: string, label: string) => void;
  readonly onOpenLightbox: (image: ImAttachmentImage) => void;
  readonly onApprovalDecision: (message: LocalImMessage, approved: boolean) => void;
  readonly onUnifiedApprovalDecision: (
    message: LocalImMessage,
    decision: LocalImUnifiedApprovalDecision,
  ) => void;
  readonly onPickerSelectModel: (
    message: LocalImMessage,
    backend: LocalImBackend,
    model: string,
  ) => void;
  readonly onPickerSelectEffort: (
    message: LocalImMessage,
    backend: LocalImBackend,
    effort: LocalImEffort,
  ) => void;
  readonly onRetryAction: (message: LocalImMessage, retryKey: string) => void;
  readonly onStopRun: (chatId: string, topicId: string | null) => void;
  readonly onQuickPrompt: (prompt: string) => void;
}

const STARTER_PROMPTS = [
  '/status',
  '帮我总结一下当前工作区的核心架构',
  '/m',
] as const;

export const ImMessageStream = memo(function ImMessageStream({
  api,
  chat,
  topic,
  messages,
  loading,
  loadingMore,
  hasMore,
  isActive = true,
  actionBusy,
  stopBusy = false,
  busyApprovalIds,
  composerDisabled,
  highlightedMessageId,
  highlightNonce,
  reactionEmojis,
  customEmojiMap,
  imageCacheRef,
  onLoadEarlier,
  onReply,
  onJumpToMessage,
  onCopyText,
  onOpenUrl,
  onOpenExternalUrl,
  onOpenSlackPermalink,
  onOpenGitHubLink,
  onOpenFileChip,
  onOpenLightbox,
  onApprovalDecision,
  onUnifiedApprovalDecision,
  onPickerSelectModel,
  onPickerSelectEffort,
  onRetryAction,
  onStopRun,
  onQuickPrompt,
}: ImMessageStreamProps): ReactElement {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const contentWrapperRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [unseenCount, setUnseenCount] = useState(0);
  const [contextMenu, setContextMenu] = useState<MessageContextMenuState | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);

  const closeContextMenu = useCallback((): void => {
    setContextMenu(null);
  }, []);

  useDismissableLayer({
    open: contextMenu !== null,
    containerRef: contextMenuRef,
    onDismiss: closeContextMenu,
  });

  const handleOpenMessageContextMenu = useCallback(
    (message: LocalImMessage, event: ReactMouseEvent<HTMLDivElement>): void => {
      let selectedText = '';
      if (typeof window !== 'undefined') {
        const selection = window.getSelection();
        if (
          selection &&
          !selection.isCollapsed &&
          typeof selection.containsNode === 'function' &&
          selection.containsNode(event.currentTarget, true)
        ) {
          selectedText = selection.toString().trim();
        }
      }
      const hasSelection = selectedText.length > 0;
      const pos = clampMenuPosition(event.clientX, event.clientY, 176, hasSelection ? 124 : 88);
      setContextMenu({
        message,
        x: pos.x,
        y: pos.y,
        selectedText,
      });
    },
    [],
  );

  const scopeKey = `${chat.id}::${topic?.id ?? ''}`;
  const lastScopeKeyRef = useRef(scopeKey);
  const prevHeadIdRef = useRef<string | null>(null);
  const prevTailIdRef = useRef<string | null>(null);
  const lastMessageCountRef = useRef(0);
  const lastTailTextLenRef = useRef(0);
  const prevScrollHeightRef = useRef(0);
  const prevScrollTopRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearProgrammaticScrollFlag = useCallback((): void => {
    programmaticScrollRef.current = false;
    if (programmaticScrollTimerRef.current !== null) {
      clearTimeout(programmaticScrollTimerRef.current);
      programmaticScrollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearProgrammaticScrollFlag();
    };
  }, [clearProgrammaticScrollFlag]);

  const runProgrammaticScroll = useCallback(
    (el: HTMLDivElement, perform: () => void, smooth = false): void => {
      if (programmaticScrollTimerRef.current !== null) {
        clearTimeout(programmaticScrollTimerRef.current);
        programmaticScrollTimerRef.current = null;
      }
      programmaticScrollRef.current = true;
      perform();
      prevScrollHeightRef.current = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
      programmaticScrollTimerRef.current = setTimeout(
        () => {
          programmaticScrollTimerRef.current = null;
          programmaticScrollRef.current = false;
        },
        smooth ? 380 : 60,
      );
    },
    [],
  );

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto'): void => {
      const el = scrollContainerRef.current;
      if (!el) return;
      const isSmooth = behavior === 'smooth' && typeof el.scrollTo === 'function';
      runProgrammaticScroll(
        el,
        () => {
          if (isSmooth) {
            el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
          } else {
            el.scrollTop = el.scrollHeight;
          }
        },
        isSmooth,
      );
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
      setUnseenCount(0);
    },
    [runProgrammaticScroll],
  );

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>): void => {
      // Any user wheel interaction cancels programmatic scroll guard immediately
      clearProgrammaticScrollFlag();
      if (event.deltaY < 0) {
        isNearBottomRef.current = false;
        setShowScrollBottom(true);
        setContextMenu(null);
      }
    },
    [clearProgrammaticScrollFlag],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      // Primary button pointer-down (e.g. scrollbar drag / touch scroll) yields programmatic scroll control to user
      if (event.button === 0) {
        clearProgrammaticScrollFlag();
      }
    },
    [clearProgrammaticScrollFlag],
  );

  const handleScroll = useCallback((): void => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const prevTop = prevScrollTopRef.current;
    const currentTop = el.scrollTop;
    const scrolledUp = currentTop < prevTop - 2;

    if (programmaticScrollRef.current && !scrolledUp) {
      prevScrollHeightRef.current = el.scrollHeight;
      prevScrollTopRef.current = currentTop;
      return;
    }
    if (scrolledUp) {
      clearProgrammaticScrollFlag();
    }
    setContextMenu(null);
    const distanceFromBottom = el.scrollHeight - currentTop - el.clientHeight;
    prevScrollHeightRef.current = el.scrollHeight;
    prevScrollTopRef.current = currentTop;

    if (scrolledUp) {
      isNearBottomRef.current = false;
      setShowScrollBottom(true);
      return;
    }
    if (distanceFromBottom <= 28) {
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
      setUnseenCount(0);
    } else {
      isNearBottomRef.current = false;
      setShowScrollBottom(true);
    }
  }, [clearProgrammaticScrollFlag]);

  // Preserve scroll position on prepend; auto-scroll on scope change, optimistic user send, or tail growth near bottom
  useLayoutEffect(() => {
    const scopeChanged = lastScopeKeyRef.current !== scopeKey;
    const head = messages[0] ?? null;
    const tail = messages[messages.length - 1] ?? null;
    const headId = head?.id ?? null;
    const tailId = tail?.id ?? null;
    const tailLen = tail ? tail.textMd.length : 0;

    const prevHeadId = prevHeadIdRef.current;
    const prevTailId = prevTailIdRef.current;
    const prevCount = lastMessageCountRef.current;
    const prevTailLen = lastTailTextLenRef.current;

    const isPrepend =
      !scopeChanged &&
      messages.length > prevCount &&
      prevHeadId !== null &&
      headId !== prevHeadId &&
      tailId === prevTailId;

    const isNewOptimisticUserTail =
      !scopeChanged &&
      tail !== null &&
      tailId !== prevTailId &&
      tail.senderRole === 'user' &&
      (Boolean(tail._optimistic) || tail.status === 'sending');

    const tailChanged = tailId !== prevTailId || tailLen !== prevTailLen;
    const appendedAtTail = !scopeChanged && !isPrepend && tailId !== prevTailId && messages.length > prevCount;

    lastScopeKeyRef.current = scopeKey;
    prevHeadIdRef.current = headId;
    prevTailIdRef.current = tailId;
    lastMessageCountRef.current = messages.length;
    lastTailTextLenRef.current = tailLen;

    const el = scrollContainerRef.current;

    if (scopeChanged) {
      scrollToBottom('auto');
    } else if (isPrepend) {
      if (el) {
        const delta = el.scrollHeight - prevScrollHeightRef.current;
        if (delta > 0) {
          runProgrammaticScroll(el, () => {
            el.scrollTop = prevScrollTopRef.current + delta;
          });
        }
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        isNearBottomRef.current = distanceFromBottom <= 28;
      }
    } else if (isNewOptimisticUserTail) {
      scrollToBottom('smooth');
    } else if ((tailChanged || appendedAtTail) && isNearBottomRef.current) {
      scrollToBottom('auto');
    } else if (appendedAtTail && !isNearBottomRef.current) {
      const prevTailIdx = prevTailId ? messages.findIndex((m) => m.id === prevTailId) : -1;
      const addedCount = prevTailIdx >= 0 ? Math.max(1, messages.length - 1 - prevTailIdx) : 1;
      setUnseenCount((prev) => prev + addedCount);
      setShowScrollBottom(true);
    }

    if (el) {
      prevScrollHeightRef.current = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
    }
  }, [messages, runProgrammaticScroll, scopeKey, scrollToBottom]);

  // Cache formatted day labels by (msg.id, msg.createdAt) across renders so 60fps SSE
  // streaming frames never re-run Date.parse across all N historical messages.
  const dayLabelCacheRef = useRef<{
    dayKey: string;
    entries: Map<string, { readonly createdAt: string; readonly label: string }>;
  }>({
    dayKey: '',
    entries: new Map(),
  });

  const messageRows = useMemo(() => {
    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const currentDayKey = `${nowDate.getFullYear()}-${nowDate.getMonth()}-${nowDate.getDate()}`;
    const cache = dayLabelCacheRef.current;
    if (cache.dayKey !== currentDayKey || cache.entries.size > 2000) {
      cache.dayKey = currentDayKey;
      cache.entries.clear();
    }

    let previousDayLabel = '';
    return messages.map((msg, idx) => {
      const cached = cache.entries.get(msg.id);
      let dayLabel: string;
      if (cached && cached.createdAt === msg.createdAt) {
        dayLabel = cached.label;
      } else {
        dayLabel = formatImDayLabel(msg.createdAt, nowMs);
        cache.entries.set(msg.id, { createdAt: msg.createdAt, label: dayLabel });
      }
      const showDayDivider = dayLabel.length > 0 && dayLabel !== previousDayLabel;
      if (dayLabel.length > 0) {
        previousDayLabel = dayLabel;
      }
      const prevMsg = idx > 0 ? messages[idx - 1] : null;
      const groupedWithPrev = Boolean(
        prevMsg &&
          !showDayDivider &&
          prevMsg.senderRole === msg.senderRole &&
          prevMsg.msgKind !== 'system' &&
          msg.msgKind !== 'system' &&
          prevMsg.msgKind !== 'alert' &&
          msg.msgKind !== 'alert',
      );
      const interactive =
        msg.status === 'streaming' ||
        Boolean(msg.card?.showStopButton) ||
        Boolean(msg.card?.approval) ||
        Boolean(msg.card?.unifiedApproval) ||
        Boolean(msg.card?.picker) ||
        Boolean(msg.card?.retryKey);
      return { msg, idx, dayLabel, showDayDivider, groupedWithPrev, interactive };
    });
  }, [messages]);

  // Smoothly follow 60fps typewriter growth without 1-frame downward scroll jitter
  const hasMessages = messages.length > 0;
  useEffect(() => {
    const contentEl = contentWrapperRef.current;
    if (!contentEl || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => {
      const scroller = scrollContainerRef.current;
      if (!scroller) return;
      if (isNearBottomRef.current) {
        runProgrammaticScroll(scroller, () => {
          scroller.scrollTop = scroller.scrollHeight;
        });
      } else {
        prevScrollHeightRef.current = scroller.scrollHeight;
        prevScrollTopRef.current = scroller.scrollTop;
      }
    });
    observer.observe(contentEl);
    return () => observer.disconnect();
  }, [hasMessages, runProgrammaticScroll]);

  // Scroll to highlighted message when jumped to via quote-reply, FTS5 search, or notification
  useEffect(() => {
    if (!highlightedMessageId) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(highlightedMessageId)
        : highlightedMessageId.replace(/["\\]/g, '\\$&');
    const targetEl = container.querySelector<HTMLElement>(`[data-im-msg-id="${escaped}"]`);
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [highlightedMessageId, highlightNonce]);

  if (loading && messages.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-8">
        <EmptyErrorState
          kind="loading"
          variant="bare"
          size="sm"
          title="正在加载消息记录…"
          description={topic ? `${chat.title} / ${topic.title}` : chat.title}
        />
      </div>
    );
  }

  if (messages.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-10 text-center">
        <ImAvatar
          chat={chat}
          topic={topic}
          size="lg"
          isRunning={topic ? topic.isRunning : chat.isRunning}
          className="mb-4 ring-1 ring-[var(--sf-border-strong)]"
        />
        <h3 className="text-[15.5px] font-semibold tracking-tight text-sf-text">
          {topic ? `在「${topic.title}」开启新对话` : `与「${chat.title}」开始对话`}
        </h3>
        <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-sf-muted">
          {chat.kind === 'channel'
            ? '系统主动推送的早报、告警、定时任务或情报摘要会实时汇聚于此。'
            : '直接发送消息，或点击左下角回形针 / 右下角「/」快捷呼出指令与附件。'}
        </p>
        {chat.kind !== 'channel' ? (
          <div className="mt-5 flex max-w-xl flex-wrap items-center justify-center gap-2">
            {STARTER_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                disabled={composerDisabled}
                onClick={() => onQuickPrompt(prompt)}
                className="rounded-full border border-[var(--sf-border)] bg-sf-recessed px-3.5 py-1.5 text-xs text-sf-text/90 transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft hover:text-sf-text disabled:pointer-events-none disabled:opacity-45"
              >
                {prompt}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0 overflow-hidden">
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        style={{ overflowAnchor: 'none' }}
        className="h-full overflow-y-auto px-6 py-5"
      >
        <div ref={contentWrapperRef} className="mx-auto w-full max-w-4xl">
        {/* Load Earlier Pagination */}
        {hasMore ? (
          <div className="flex justify-center pb-3">
            <SpacefoldButton
              variant="ghost"
              size="xs"
              loading={loadingMore}
              onClick={onLoadEarlier}
            >
              {loadingMore ? '加载中…' : '加载更早消息'}
            </SpacefoldButton>
          </div>
        ) : null}

        {messageRows.map(({ msg, idx, dayLabel, showDayDivider, groupedWithPrev, interactive }) => (
          <Fragment key={msg.id}>
            {showDayDivider ? (
              <div className={`flex items-center justify-center ${idx === 0 ? 'pb-3' : 'py-3'}`}>
                <span className="rounded-full bg-sf-recessed px-3 py-0.5 text-[11px] font-medium text-sf-muted">
                  {dayLabel}
                </span>
              </div>
            ) : null}
            <div className={idx === 0 || showDayDivider ? '' : groupedWithPrev ? 'mt-1.5' : 'mt-3.5'}>
              <ImMessageBubble
                api={api}
                message={msg}
                groupedWithPrev={groupedWithPrev}
                isActive={isActive}
                highlighted={highlightedMessageId === msg.id}
                actionBusy={interactive ? actionBusy : false}
                stopBusy={interactive ? stopBusy : false}
                unifiedApprovalBusy={
                  msg.card?.unifiedApproval && busyApprovalIds
                    ? busyApprovalIds.has(msg.card.unifiedApproval.approvalId)
                    : false
                }
                reactionEmojis={reactionEmojis}
                customEmojiMap={customEmojiMap}
                imageCacheRef={imageCacheRef}
                onOpenContextMenu={handleOpenMessageContextMenu}
                onJumpToMessage={onJumpToMessage}
                onCopyText={onCopyText}
                onOpenUrl={onOpenUrl}
                onOpenExternalUrl={onOpenExternalUrl}
                onOpenSlackPermalink={onOpenSlackPermalink}
                onOpenGitHubLink={onOpenGitHubLink}
                onOpenFileChip={onOpenFileChip}
                onOpenLightbox={onOpenLightbox}
                onApprovalDecision={onApprovalDecision}
                onUnifiedApprovalDecision={onUnifiedApprovalDecision}
                onPickerSelectModel={onPickerSelectModel}
                onPickerSelectEffort={onPickerSelectEffort}
                onRetryAction={onRetryAction}
                onStopRun={onStopRun}
              />
            </div>
          </Fragment>
        ))}
        </div>
      </div>

      {/* Circular Telegram-Style Floating Scroll-to-Bottom Button (opaque hover + unseen badge) */}
      {showScrollBottom ? (
        <button
          type="button"
          onClick={() => scrollToBottom('smooth')}
          aria-label={unseenCount > 0 ? `滚动到底部（${unseenCount} 条新消息）` : '滚动到底部'}
          title="回到底部"
          className="sf-popover absolute bottom-4 right-5 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-[var(--sf-border-strong)] text-sf-text shadow-sf-card transition hover:border-[var(--sf-accent)] hover:brightness-95 dark:hover:brightness-125 active:scale-95"
        >
          {unseenCount > 0 ? (
            <span className="absolute -top-1.5 -right-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-sf-accent px-1 text-[9.5px] font-semibold leading-none text-sf-on-accent shadow-sm sf-tabular">
              {unseenCount > 99 ? '99+' : unseenCount}
            </span>
          ) : null}
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 5v14" />
            <path d="M19 12l-7 7-7-7" />
          </svg>
        </button>
      ) : null}

      {/* Right-Click Telegram-Style Message Context Menu */}
      {contextMenu ? (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label="消息操作菜单"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          className="sf-popover fixed z-50 w-[172px] rounded-2xl border border-[var(--sf-border-strong)] p-1.5 shadow-sf-glass"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onReply(contextMenu.message);
              closeContextMenu();
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="shrink-0 text-sf-muted"
              aria-hidden="true"
            >
              <polyline points="9 17 4 12 9 7" />
              <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
            </svg>
            <span>引用回复</span>
          </button>

          {contextMenu.selectedText.length > 0 ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onCopyText(contextMenu.selectedText, '已复制选中内容');
                closeContextMenu();
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
            >
              <CosmicIcon glyph="holoCopy" size={14} className="shrink-0 text-sf-muted" />
              <span>复制选中内容</span>
            </button>
          ) : null}

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onCopyText(contextMenu.message.textMd, '已复制消息内容');
              closeContextMenu();
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
          >
            <CosmicIcon glyph="holoCopy" size={14} className="shrink-0 text-sf-muted" />
            <span>复制全文</span>
          </button>
        </div>
      ) : null}
    </div>
  );
});
