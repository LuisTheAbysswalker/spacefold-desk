import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';
import { parseGitHubLink } from '../../../shared/github-link';
import {
  parseSlackPermalink,
  type ParsedSlackPermalink,
} from '../../../shared/slack-permalink';
import type {
  SlackLinkThreadResult,
  SlackTodoStatus,
  SpacefoldDeskApi,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldOrb,
  SpacefoldProgressBar,
  StatusPill,
  type StatusTone,
} from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import { SlackAvatar } from './SlackAvatar';
import { SlackEmojiVisual } from './SlackEmojiPickerPopover';
import { SlackMessageContent } from './slack-mrkdwn';
import { formatChannelDisplayName } from './slack-ui-utils';

export interface SlackPermalinkThreadDrawerProps {
  readonly api: SpacefoldDeskApi;
  readonly target: ParsedSlackPermalink;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly onClose: () => void;
  readonly onNavigatePermalink: (url: string) => void;
  readonly onOpenGitHubLink?: (url: string) => void;
  readonly onJumpToTodo?: (todoId: number, status: SlackTodoStatus) => void;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

type DrawerLoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: Extract<SlackLinkThreadResult, { ok: true }> }
  | { readonly status: 'error'; readonly message: string };

export const SlackPermalinkThreadDrawer = memo(function SlackPermalinkThreadDrawer({
  api,
  target,
  customEmojiMap,
  onClose,
  onNavigatePermalink,
  onOpenGitHubLink,
  onJumpToTodo,
  onOpenExternalUrl,
  onNotify,
}: SlackPermalinkThreadDrawerProps): ReactElement {
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const targetMessageRef = useRef<HTMLDivElement | null>(null);
  const loadSeqRef = useRef(0);
  const sendingRef = useRef(false);

  const [loadState, setLoadState] = useState<DrawerLoadState>({ status: 'loading' });
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  useDismissableLayer({
    open: true,
    containerRef: drawerRef,
    onDismiss: onClose,
  });

  useEffect(() => {
    const prevAttr = document.documentElement.getAttribute('data-sf-modal-open');
    document.documentElement.setAttribute('data-sf-modal-open', 'true');
    return () => {
      if (prevAttr === null) {
        document.documentElement.removeAttribute('data-sf-modal-open');
      }
    };
  }, []);

  const loadThread = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    setLoadState({ status: 'loading' });
    if (typeof api.getSlackThreadByLink !== 'function') {
      setLoadState({ status: 'error', message: '当前环境不支持加载 Slack 线程' });
      return;
    }
    try {
      const res = await api.getSlackThreadByLink({ url: target.permalink });
      if (seq !== loadSeqRef.current) {
        return;
      }
      if (res.ok) {
        setLoadState({ status: 'ready', data: res });
      } else {
        setLoadState({ status: 'error', message: res.message });
      }
    } catch (error: unknown) {
      if (seq !== loadSeqRef.current) {
        return;
      }
      setLoadState({
        status: 'error',
        message: getErrorMessage(error, '拉取 Slack 线程失败'),
      });
    }
  }, [api, target.permalink]);

  useEffect(() => {
    setReplyText('');
    setReplyError(null);
    void loadThread();
  }, [loadThread]);

  // Auto-scroll highlighted target message into view once messages render
  useEffect(() => {
    if (loadState.status !== 'ready') {
      return;
    }
    const el = targetMessageRef.current;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [loadState]);

  const handleOpenInlineUrl = useCallback(
    (url: string): void => {
      if (parseSlackPermalink(url)) {
        onNavigatePermalink(url);
      } else if (onOpenGitHubLink && parseGitHubLink(url)) {
        onOpenGitHubLink(url);
      } else {
        onOpenExternalUrl(url);
      }
    },
    [onNavigatePermalink, onOpenExternalUrl, onOpenGitHubLink],
  );

  const handleSendReply = useCallback(async (): Promise<void> => {
    if (sendingRef.current || loadState.status !== 'ready') {
      return;
    }
    const trimmed = replyText.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (typeof api.replySlackThreadByLink !== 'function') {
      setReplyError('当前环境不支持直接回复 Slack 线程');
      return;
    }

    sendingRef.current = true;
    setSending(true);
    setReplyError(null);
    try {
      const data = loadState.data;
      const res = await api.replySlackThreadByLink({
        channelId: data.channelId,
        channelType: data.channelType,
        messageTs: data.messageTs,
        threadTs: data.threadTs,
        text: trimmed,
        sendToMainChannel: false,
        confirmed: true,
      });
      if (!res.ok) {
        setReplyError(res.message);
        onNotify(res.message, 'crimson');
        return;
      }
      setReplyText('');
      onNotify(res.message ?? '已回复到 Slack 线程', 'emerald');
      await loadThread();
    } catch (error: unknown) {
      const message = getErrorMessage(error, '发送回复失败');
      setReplyError(message);
      onNotify(message, 'crimson');
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [api, loadState, loadThread, onNotify, replyText]);

  const handleTextareaKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        void handleSendReply();
      }
    },
    [handleSendReply],
  );

  const headerTitle =
    loadState.status === 'ready'
      ? loadState.data.channelType === 'im'
        ? 'Slack 私信'
        : formatChannelDisplayName(loadState.data.channelName)
      : `#${target.channelId}`;

  const modeLabel =
    loadState.status === 'ready'
      ? loadState.data.mode === 'thread'
        ? '线程'
        : loadState.data.channelType === 'im'
          ? '私信上下文'
          : '频道上下文'
      : target.threadTs
        ? '线程'
        : '上下文';

  const drawerNode = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Slack 线程 ${headerTitle}`}
      data-testid="slack-permalink-thread-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm"
    >
      <div
        ref={drawerRef}
        className="sf-no-drag flex h-full w-full max-w-[540px] flex-col border-l border-[var(--sf-border-strong)] bg-[var(--sf-bg)] shadow-sf-glass"
      >
        <div className="sf-popover flex h-full w-full min-h-0 flex-col">
        {/* Drawer Header */}
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--sf-border)] bg-sf-recessed text-xs font-semibold text-sf-text"
            >
              #
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-semibold text-sf-text">{headerTitle}</h2>
                <StatusPill tone="neutral" size="sm" indicator="none">
                  {modeLabel}
                </StatusPill>
                {loadState.status === 'ready' ? (
                  <span className="shrink-0 font-mono text-[10.5px] text-sf-muted sf-tabular">
                    {loadState.data.messages.length} 条
                  </span>
                ) : null}
              </div>
              <p className="truncate font-mono text-[10.5px] text-sf-muted sf-tabular">
                {target.channelId} · {target.threadTs ?? target.messageTs}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {loadState.status === 'ready' &&
            loadState.data.matchingTodoId !== null &&
            loadState.data.matchingTodoStatus !== null &&
            onJumpToTodo ? (
              <SpacefoldButton
                variant="secondary"
                size="xs"
                onClick={() => {
                  onJumpToTodo(loadState.data.matchingTodoId!, loadState.data.matchingTodoStatus!);
                  onClose();
                }}
              >
                切到收件箱
              </SpacefoldButton>
            ) : null}
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="orbitalSync"
              loading={loadState.status === 'loading'}
              aria-label="刷新线程"
              title="从 Slack 重新拉取最新消息"
              onClick={() => void loadThread()}
            />
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="externalLink"
              onClick={() => onOpenExternalUrl(target.permalink)}
            >
              在 Slack 打开
            </SpacefoldButton>
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="closeX"
              aria-label="关闭线程抽屉"
              onClick={onClose}
            />
          </div>
        </header>

        {/* Scrollable Thread Timeline */}
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">
          {loadState.status === 'loading' ? (
            <div className="relative overflow-hidden rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3.5 flex items-center gap-3 text-xs text-sf-muted">
              <SpacefoldProgressBar active className="absolute inset-x-0 top-0 rounded-none" />
              <SpacefoldOrb size={20} armed />
              <span>正在从 Slack 加载完整线程上下文…</span>
            </div>
          ) : loadState.status === 'error' ? (
            <EmptyErrorState
              kind="error"
              variant="bare"
              title="无法加载该 Slack 线程"
              description={loadState.message}
              actions={
                <div className="flex items-center gap-2">
                  <SpacefoldButton
                    variant="secondary"
                    size="sm"
                    icon="orbitalSync"
                    onClick={() => void loadThread()}
                  >
                    重试
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="primary"
                    size="sm"
                    icon="externalLink"
                    onClick={() => onOpenExternalUrl(target.permalink)}
                  >
                    在 Slack 中打开
                  </SpacefoldButton>
                </div>
              }
            />
          ) : loadState.data.messages.length === 0 ? (
            <EmptyErrorState
              kind="empty"
              variant="bare"
              title="暂无可展示的线程消息"
              description="原消息可能已被撤回或超出当前拉取窗口。"
              actions={
                <SpacefoldButton
                  variant="secondary"
                  size="sm"
                  icon="externalLink"
                  onClick={() => onOpenExternalUrl(target.permalink)}
                >
                  在 Slack 中打开
                </SpacefoldButton>
              }
            />
          ) : (
            <div className="space-y-2 border-l-2 border-[var(--sf-border)] pl-3">
              {loadState.data.messages.map((msg) => (
                <div
                  key={msg.ts}
                  ref={msg.isTarget ? targetMessageRef : undefined}
                  data-slack-drawer-target={msg.isTarget ? 'true' : undefined}
                  className={`rounded-xl border px-3 py-2.5 transition-colors ${
                    msg.isTarget
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text ring-1 ring-sf-amber/30'
                      : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text/90'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-sf-text">
                      <SlackAvatar
                        name={msg.senderName}
                        avatarUrl={msg.senderAvatarUrl}
                        sizeClass="h-5 w-5 text-[9.5px]"
                        radiusClass="rounded-md"
                      />
                      <span className="truncate">{msg.senderName}</span>
                      {msg.isTarget ? (
                        <StatusPill tone="amber" size="sm" indicator="none">
                          目标消息
                        </StatusPill>
                      ) : null}
                    </span>
                    <span className="shrink-0 font-mono text-sf-muted sf-tabular">{msg.time}</span>
                  </div>
                  <SlackMessageContent
                    text={msg.text}
                    customEmojiMap={customEmojiMap}
                    onOpenUrl={handleOpenInlineUrl}
                    className={
                      msg.isTarget
                        ? 'mt-1.5 text-[12.5px] leading-relaxed text-sf-text'
                        : 'mt-1 text-xs leading-relaxed text-sf-text/90'
                    }
                  />
                  {msg.reactions && msg.reactions.length > 0 ? (
                    <div
                      aria-label="消息表情回应"
                      className="mt-1.5 flex flex-wrap items-center gap-1"
                    >
                      {msg.reactions.map((reaction) => (
                        <span
                          key={reaction.emoji}
                          title={`:${reaction.emoji}: (${reaction.count})`}
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${
                            reaction.reactedByMe
                              ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                              : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted'
                          }`}
                        >
                          <SlackEmojiVisual
                            emoji={reaction.emoji}
                            imageUrl={reaction.imageUrl}
                            customEmojiMap={customEmojiMap}
                            size="sm"
                          />
                          <span className="sf-tabular">{reaction.count}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Quick Reply Composer */}
        <footer className="shrink-0 border-t border-[var(--sf-border-subtle)] bg-sf-surface px-5 py-3.5">
          {replyError ? (
            <p className="mb-2 text-[11px] text-sf-crimson">{replyError}</p>
          ) : null}
          <div className="flex flex-col gap-2">
            <textarea
              value={replyText}
              onChange={(event) => setReplyText(event.target.value)}
              onKeyDown={handleTextareaKeyDown}
              disabled={loadState.status !== 'ready' || sending}
              rows={2}
              aria-label="回复该 Slack 线程"
              placeholder="直接回复到该 Slack 线程…（⌘/Ctrl + Enter 发送）"
              className="w-full resize-none rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3 py-2 text-xs text-sf-text placeholder:text-sf-muted focus:border-[var(--sf-border-strong)] focus:outline-none disabled:opacity-50"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10.5px] text-sf-muted">
                {loadState.status === 'ready' && loadState.data.channelType === 'im'
                  ? '回复将直接发送至 Slack 私信'
                  : '回复将发送至当前 Slack 线程'}
              </span>
              <SpacefoldButton
                variant="primary"
                size="xs"
                loading={sending}
                disabled={loadState.status !== 'ready' || sending || replyText.trim().length === 0}
                onClick={() => void handleSendReply()}
              >
                发送回复
              </SpacefoldButton>
            </div>
          </div>
        </footer>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(drawerNode, document.body) : drawerNode;
});
