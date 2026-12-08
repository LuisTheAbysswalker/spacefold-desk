import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import type {
  LocalImBackend,
  LocalImChat,
  LocalImEffort,
  LocalImMessage,
  LocalImTopic,
  SpacefoldDeskApi,
} from '../../../shared/types';
import { EmptyErrorState, SpacefoldButton, SpacefoldOrb } from '../../components/ui';
import { ImAvatar } from './ImAvatar';
import type { ImLightboxImage } from './ImFilePreviewModal';
import { ImMessageBubble, type CachedImImage } from './ImMessageBubble';
import { formatImDayLabel, type ImDisplayMessage } from './im-ui-utils';

export interface ImMessageStreamProps {
  readonly api: SpacefoldDeskApi;
  readonly chat: LocalImChat;
  readonly topic: LocalImTopic | null;
  readonly messages: readonly ImDisplayMessage[];
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly hasMore: boolean;
  readonly actionBusy: boolean;
  readonly composerDisabled: boolean;
  readonly highlightedMessageId: string | null;
  readonly highlightNonce: number;
  readonly imageCacheRef: RefObject<Map<string, CachedImImage>>;
  readonly onLoadEarlier: () => void | Promise<void>;
  readonly onReply: (message: LocalImMessage) => void;
  readonly onJumpToMessage: (messageId: string) => void;
  readonly onCopyText: (text: string, toastLabel?: string) => void;
  readonly onOpenUrl: (url: string) => void;
  readonly onOpenFileChip: (fileUrl: string, label: string) => void;
  readonly onOpenLightbox: (image: ImLightboxImage) => void;
  readonly onApprovalDecision: (message: LocalImMessage, approved: boolean) => void;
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
  readonly onStopRun: () => void;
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
  actionBusy,
  composerDisabled,
  highlightedMessageId,
  highlightNonce,
  imageCacheRef,
  onLoadEarlier,
  onReply,
  onJumpToMessage,
  onCopyText,
  onOpenUrl,
  onOpenFileChip,
  onOpenLightbox,
  onApprovalDecision,
  onPickerSelectModel,
  onPickerSelectEffort,
  onRetryAction,
  onStopRun,
  onQuickPrompt,
}: ImMessageStreamProps): ReactElement {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomSentinelRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const scopeKey = `${chat.id}::${topic?.id ?? ''}`;
  const lastScopeKeyRef = useRef(scopeKey);
  const lastMessageCountRef = useRef(0);
  const lastTailTextLenRef = useRef(0);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto'): void => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (behavior === 'smooth' && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  const handleScroll = useCallback((): void => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < 120;
    isNearBottomRef.current = nearBottom;
    setShowScrollBottom(!nearBottom && messages.length > 4);
  }, [messages.length]);

  // Auto-scroll on scope change or when new message/stream chunk arrives while near bottom
  useEffect(() => {
    const scopeChanged = lastScopeKeyRef.current !== scopeKey;
    const tail = messages[messages.length - 1];
    const tailLen = tail ? tail.textMd.length : 0;
    const grew = messages.length > lastMessageCountRef.current || tailLen !== lastTailTextLenRef.current;

    lastScopeKeyRef.current = scopeKey;
    lastMessageCountRef.current = messages.length;
    lastTailTextLenRef.current = tailLen;

    if (scopeChanged) {
      scrollToBottom('auto');
    } else if (grew && isNearBottomRef.current) {
      scrollToBottom('auto');
    }
  }, [messages, scopeKey, scrollToBottom]);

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

  let previousDayLabel = '';

  return (
    <div className="relative flex-1 min-h-0 overflow-hidden">
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="h-full overflow-y-auto px-6 py-5"
      >
        <div className="mx-auto w-full max-w-4xl">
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

        {messages.map((msg, idx) => {
          const dayLabel = formatImDayLabel(msg.createdAt);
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
          return (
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
                  highlighted={highlightedMessageId === msg.id}
                  actionBusy={actionBusy}
                  imageCacheRef={imageCacheRef}
                  onReply={onReply}
                  onJumpToMessage={onJumpToMessage}
                  onCopyText={onCopyText}
                  onOpenUrl={onOpenUrl}
                  onOpenFileChip={onOpenFileChip}
                  onOpenLightbox={onOpenLightbox}
                  onApprovalDecision={onApprovalDecision}
                  onPickerSelectModel={onPickerSelectModel}
                  onPickerSelectEffort={onPickerSelectEffort}
                  onRetryAction={onRetryAction}
                  onStopRun={onStopRun}
                />
              </div>
            </Fragment>
          );
        })}

        {loadingMore ? (
          <div className="flex justify-center py-2">
            <SpacefoldOrb size={16} />
          </div>
        ) : null}

        <div ref={bottomSentinelRef} className="h-1" />
        </div>
      </div>

      {/* Circular Telegram-Style Floating Scroll-to-Bottom Button */}
      {showScrollBottom ? (
        <button
          type="button"
          onClick={() => scrollToBottom('smooth')}
          aria-label="滚动到底部"
          title="回到底部"
          className="sf-popover absolute bottom-4 right-5 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-[var(--sf-border-strong)] text-sf-text shadow-sf-card transition hover:bg-sf-accent-soft active:scale-95"
        >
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
    </div>
  );
});
