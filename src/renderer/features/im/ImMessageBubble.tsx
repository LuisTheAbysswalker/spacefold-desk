import {
  memo,
  useCallback,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import type {
  LocalImBackend,
  LocalImEffort,
  LocalImMessage,
  LocalImReactionEmojiMap,
  LocalImReactionState,
  LocalImTraceStep,
  LocalImUnifiedApprovalDecision,
} from '../../../shared/local-im-types';
import {
  extractGitHubLinksFromText,
  stripRedundantGitHubLinkMarkup,
} from '../../../shared/github-link';
import { stripEmojiSkinTone } from '../../../shared/slack-emoji';
import {
  extractSlackPermalinksFromText,
  stripRedundantSlackPermalinkMarkup,
} from '../../../shared/slack-permalink';
import { isSafeHttpUrl } from '../../../shared/url-utils';
import type {
  GitHubLinkPreview,
  SlackPermalinkPreview,
  SpacefoldDeskApi,
} from '../../../shared/types';
import agentMascotUrl from '../../assets/agent-mascot.gif';
import { SpacefoldButton, SpacefoldOrb } from '../../components/ui';
import { GitHubLinkCards } from '../messages/GitHubLinkCards';
import { SlackPermalinkQuoteCards } from '../slack/SlackPermalinkQuoteCards';
import { ImAttachmentGallery, type ImAttachmentImage } from './ImAttachmentGallery';
import { ImAvatar } from './ImAvatar';
import {
  ImApprovalCardView,
  ImAutomationEventHeader,
  ImPickerCardView,
  ImUnifiedApprovalCardView,
} from './ImInteractiveCards';
import { ImTraceAccordion } from './ImTraceAccordion';
import { ImMarkdownContent } from './im-markdown';
import { formatImClock, type ImDisplayMessage } from './im-ui-utils';
import { stabilizeStreamingMarkdown, useSmoothStreamText } from './useSmoothStreamText';

const EMPTY_TRACE_STEPS: readonly LocalImTraceStep[] = [];
const PROGRESS_HEADER_RE = /^(?:✨|🤖)\s*\*\*([^*]+)\*\*(.*)$/;
const PROGRESS_STATUS_LINE_RE =
  /^(?:(?:🧠|📝|🚀|🔧|⚙️|⏳|💭|✅|🔍|⚡)\s*|思考中|正在思考|正在拟定|已批准|运行中|准备中|处理中|Thinking|Working)/i;
const LEADING_STATUS_EMOJI_RE = /^(?:🧠|📝|🚀|🔧|⚙️|⏳|💭|✅|🔍|⚡|✨|🤖)\s*/u;
const LONG_ALERT_LINE_THRESHOLD = 14;
const LONG_ALERT_CHAR_THRESHOLD = 900;

function normalizeHeadlineComparison(raw: string): string {
  return raw
    .replace(/^#{1,6}\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripDuplicateAutomationHeadline(bodyMd: string, headline: string | undefined): string {
  if (!bodyMd || !headline) {
    return bodyMd;
  }
  const normalizedHeadline = normalizeHeadlineComparison(headline);
  if (normalizedHeadline.length < 4) {
    return bodyMd;
  }
  const lines = bodyMd.split('\n');
  let firstNonEmptyIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trim().length > 0) {
      firstNonEmptyIdx = i;
      break;
    }
  }
  if (firstNonEmptyIdx === -1) {
    return bodyMd;
  }
  const firstLineNorm = normalizeHeadlineComparison(lines[firstNonEmptyIdx] ?? '');
  if (firstLineNorm === normalizedHeadline) {
    return lines
      .slice(firstNonEmptyIdx + 1)
      .join('\n')
      .trim();
  }
  return bodyMd;
}

interface ParsedStreamingView {
  readonly isThinkingPlaceholder: boolean;
  readonly phaseLabel: string;
  readonly metaLabel: string | null;
  readonly bodyMd: string;
}

function cleanMetaSegment(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s*·\s*/g, ' · ')
    .replace(/^\s*·\s*|\s*·\s*$/g, '')
    .trim();
}

function parseStreamingContent(
  rawText: string,
  activeTool?: string | null,
): ParsedStreamingView {
  const trimmed = rawText.trim();
  let metaLabel: string | null = null;
  let body = trimmed;

  const lines = trimmed.split(/\r?\n/);
  const firstLine = (lines[0] ?? '').trim();
  const headerMatch = PROGRESS_HEADER_RE.exec(firstLine);
  if (headerMatch) {
    const title = (headerMatch[1] ?? '').trim();
    const rest = cleanMetaSegment(headerMatch[2] ?? '');
    metaLabel = rest ? `${title} · ${rest}` : title;
    body = lines.slice(1).join('\n').trim();
  }

  const nonEmptyBodyLines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const isStatusOnly =
    nonEmptyBodyLines.length === 0 ||
    (nonEmptyBodyLines.length <= 6 &&
      nonEmptyBodyLines.every((line) => PROGRESS_STATUS_LINE_RE.test(line)));

  if (isStatusOnly) {
    const rawLast = nonEmptyBodyLines[nonEmptyBodyLines.length - 1] ?? '';
    const cleanedLast = rawLast.replace(LEADING_STATUS_EMOJI_RE, '').trim();
    const phaseLabel = activeTool ? `执行 ${activeTool}…` : cleanedLast || '思考中…';
    return {
      isThinkingPlaceholder: true,
      phaseLabel,
      metaLabel,
      bodyMd: '',
    };
  }

  const cleanBody = body.replace(/\s*▍\s*$/, '');
  return {
    isThinkingPlaceholder: false,
    phaseLabel: activeTool ? `执行 ${activeTool}…` : '生成中…',
    metaLabel,
    bodyMd: cleanBody,
  };
}

interface ReactionBadgeSpec {
  readonly emoji: string;
  readonly label: string;
}

function resolveReactionBadge(state: LocalImReactionState): ReactionBadgeSpec | null {
  switch (state) {
    case 'queued':
      return { emoji: '🫡', label: '已排队等待处理' };
    case 'working':
      return { emoji: '👀', label: 'Agent 正在处理' };
    case 'done':
      return { emoji: '👌', label: 'Agent 已完成' };
    case 'error':
      return { emoji: '⚠️', label: '执行异常' };
    default:
      return null;
  }
}

interface CompactCheckTick {
  readonly kind: 'sending' | 'failed' | 'done' | 'sent';
  readonly symbol: string;
  readonly label: string;
  readonly toneClass: string;
}

function resolveCompactUserCheck(message: LocalImMessage): CompactCheckTick | null {
  if (message.senderRole !== 'user') return null;
  if (message.status === 'sending') {
    return { kind: 'sending', symbol: '', label: '发送中', toneClass: 'text-sf-muted' };
  }
  if (message.status === 'failed' || message.reactionState === 'error') {
    return { kind: 'failed', symbol: '!', label: '发送或执行失败', toneClass: 'text-sf-crimson font-semibold' };
  }
  if (message.reactionState === 'done') {
    return { kind: 'done', symbol: '✓✓', label: '已完成', toneClass: 'text-sf-emerald' };
  }
  return { kind: 'sent', symbol: '✓', label: '已送达', toneClass: 'text-sf-muted' };
}

export interface ImMessageBubbleProps {
  readonly api: SpacefoldDeskApi;
  readonly message: ImDisplayMessage;
  readonly groupedWithPrev?: boolean;
  readonly isActive?: boolean;
  readonly highlighted: boolean;
  readonly actionBusy: boolean;
  readonly stopBusy?: boolean;
  readonly unifiedApprovalBusy?: boolean;
  readonly reactionEmojis?: LocalImReactionEmojiMap;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly imageCacheRef: RefObject<Map<string, ImAttachmentImage>>;
  readonly onOpenContextMenu?: (
    message: LocalImMessage,
    event: ReactMouseEvent<HTMLDivElement>,
  ) => void;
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
}

export const ImMessageBubble = memo(function ImMessageBubble({
  api,
  message,
  groupedWithPrev = false,
  isActive = true,
  highlighted,
  actionBusy,
  stopBusy = false,
  unifiedApprovalBusy = false,
  reactionEmojis,
  customEmojiMap,
  imageCacheRef,
  onOpenContextMenu,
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
}: ImMessageBubbleProps): ReactElement {
  const [traceExpanded, setTraceExpanded] = useState(false);
  const [automationCollapsed, setAutomationCollapsed] = useState(true);
  const [longAlertExpanded, setLongAlertExpanded] = useState(false);

  const handleToggleTrace = useCallback((): void => {
    setTraceExpanded((prev) => !prev);
  }, []);

  const handleToggleAutomationCollapse = useCallback((): void => {
    setAutomationCollapsed((prev) => !prev);
  }, []);

  const handleToggleLongAlert = useCallback((): void => {
    setLongAlertExpanded((prev) => !prev);
  }, []);

  const isUser = message.senderRole === 'user';
  const isSystem = message.senderRole === 'system' || message.msgKind === 'system';
  const isAlert = message.msgKind === 'alert';
  const isStreaming = message.status === 'streaming';
  const tick = resolveCompactUserCheck(message);
  const reactionBadge = isUser ? resolveReactionBadge(message.reactionState) : null;
  const [failedReactionImgUrl, setFailedReactionImgUrl] = useState<string | null>(null);
  const customReactionOverride =
    isUser && message.reactionState && reactionEmojis
      ? reactionEmojis[message.reactionState]
      : undefined;
  const customReactionImageUrl = (() => {
    if (!customReactionOverride) return undefined;
    const raw =
      customEmojiMap?.[customReactionOverride.emoji] ??
      customEmojiMap?.[stripEmojiSkinTone(customReactionOverride.emoji)] ??
      customReactionOverride.imageUrl;
    return raw && isSafeHttpUrl(raw) ? raw : undefined;
  })();
  const showCustomReactionImage =
    customReactionImageUrl !== undefined && failedReactionImgUrl !== customReactionImageUrl;
  const traceSteps = message.card?.traceSteps ?? EMPTY_TRACE_STEPS;
  const approval = message.card?.approval ?? null;
  const unifiedApproval = message.card?.unifiedApproval ?? null;
  const automationEvent = message.card?.automationEvent ?? null;
  const picker = message.card?.picker ?? null;
  const retryKey = message.card?.retryKey ?? null;
  const footerText = message.card?.footerText ?? null;
  const showStop = Boolean(message.card?.showStopButton) || isStreaming;

  const isStreamLike = isStreaming || Boolean(message._isStreamPlaceholder);
  const streamingView = useMemo(
    () => (isStreamLike ? parseStreamingContent(message.textMd, message._activeTool) : null),
    [isStreamLike, message.textMd, message._activeTool],
  );
  const rawBodyMd = streamingView ? streamingView.bodyMd : message.textMd;
  const smoothBodyMd = useSmoothStreamText(
    rawBodyMd,
    isStreaming && !streamingView?.isThinkingPlaceholder,
    isActive,
  );
  const displayBodyMd =
    isStreaming && !streamingView?.isThinkingPlaceholder
      ? stabilizeStreamingMarkdown(smoothBodyMd)
      : smoothBodyMd;

  const canResolveSlackPermalinks = typeof api.resolveSlackPermalink === 'function';
  const canResolveGitHubLinks = typeof api.resolveGitHubLink === 'function';
  const showBodyContent =
    !(automationEvent?.collapsible && automationCollapsed) &&
    !(unifiedApproval && !automationEvent);

  const slackPermalinks = useMemo(
    () =>
      !isStreaming && showBodyContent && canResolveSlackPermalinks
        ? extractSlackPermalinksFromText(displayBodyMd)
        : [],
    [canResolveSlackPermalinks, displayBodyMd, isStreaming, showBodyContent],
  );

  const githubLinks = useMemo(
    () =>
      !isStreaming && showBodyContent && canResolveGitHubLinks
        ? extractGitHubLinksFromText(displayBodyMd)
        : [],
    [canResolveGitHubLinks, displayBodyMd, isStreaming, showBodyContent],
  );

  const renderedBodyMd = useMemo(() => {
    let next = displayBodyMd;
    if (automationEvent?.headline) {
      next = stripDuplicateAutomationHeadline(next, automationEvent.headline);
    }
    if (slackPermalinks.length > 0) {
      next = stripRedundantSlackPermalinkMarkup(next, slackPermalinks);
    }
    if (githubLinks.length > 0) {
      next = stripRedundantGitHubLinkMarkup(next, githubLinks);
    }
    return next;
  }, [automationEvent?.headline, displayBodyMd, githubLinks, slackPermalinks]);

  const hiddenAutomationLinkUrls = useMemo<ReadonlySet<string> | undefined>(() => {
    if (githubLinks.length === 0) {
      return undefined;
    }
    return new Set(githubLinks.map((link) => link.url.trim().replace(/\/$/, '')));
  }, [githubLinks]);

  const isLongDiagnosticBody = useMemo(() => {
    if (isStreaming || !renderedBodyMd || automationEvent?.collapsible) {
      return false;
    }
    const isDiagnosticTone =
      isAlert || automationEvent?.tone === 'error' || automationEvent?.tone === 'warn';
    if (!isDiagnosticTone) {
      return false;
    }
    const lineCount = renderedBodyMd.split('\n').length;
    return lineCount > LONG_ALERT_LINE_THRESHOLD || renderedBodyMd.length > LONG_ALERT_CHAR_THRESHOLD;
  }, [automationEvent?.collapsible, automationEvent?.tone, isAlert, isStreaming, renderedBodyMd]);

  const handleOpenSlackQuoteCard = useCallback(
    (url: string, preview?: SlackPermalinkPreview): void => {
      if (onOpenSlackPermalink) {
        onOpenSlackPermalink(url, preview);
      } else {
        onOpenUrl(url);
      }
    },
    [onOpenSlackPermalink, onOpenUrl],
  );

  const handleOpenGitHubCard = useCallback(
    (url: string, preview?: GitHubLinkPreview): void => {
      if (onOpenGitHubLink) {
        onOpenGitHubLink(url, preview);
      } else {
        onOpenUrl(url);
      }
    },
    [onOpenGitHubLink, onOpenUrl],
  );

  const effectiveExternalUrlOpener = onOpenExternalUrl ?? onOpenUrl;

  const handleCopyCode = useCallback(
    (code: string): void => {
      onCopyText(code, '已复制代码片段');
    },
    [onCopyText],
  );

  const handleBubbleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>): void => {
      if (!onOpenContextMenu) return;
      event.preventDefault();
      onOpenContextMenu(message, event);
    },
    [message, onOpenContextMenu],
  );

  const imageAttachments = useMemo(
    () => message.attachments.filter((att) => att.kind === 'image'),
    [message.attachments],
  );
  const fileAttachments = useMemo(
    () => message.attachments.filter((att) => att.kind !== 'image'),
    [message.attachments],
  );

  if (isSystem && !approval && !unifiedApproval && !automationEvent && !picker && !isAlert) {
    return (
      <div data-im-msg-id={message.id} className="flex justify-center py-1">
        <div
          className={`max-w-[85%] rounded-full border px-3 py-1 text-[11px] text-sf-muted transition-colors ${
            highlighted
              ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
              : 'border-[var(--sf-border-subtle)] bg-sf-recessed'
          }`}
        >
          {message.textMd}
        </div>
      </div>
    );
  }

  const showCompactThinkingCapsule = Boolean(
    isStreaming &&
      !isUser &&
      !isAlert &&
      !approval &&
      !unifiedApproval &&
      !automationEvent &&
      !picker &&
      imageAttachments.length === 0 &&
      fileAttachments.length === 0 &&
      (streamingView?.isThinkingPlaceholder || smoothBodyMd.trim().length === 0),
  );

  if (showCompactThinkingCapsule && streamingView) {
    return (
      <article
        data-im-msg-id={message.id}
        className="group flex w-full items-start justify-start gap-2.5"
      >
        {groupedWithPrev ? (
          <div aria-hidden="true" className="w-7 shrink-0" />
        ) : (
          <ImAvatar forceMascot size="xs" className="mt-0.5" />
        )}

        <div
          className={`relative max-w-[82%] overflow-hidden rounded-[18px] border border-[var(--sf-border-strong)] bg-[var(--sf-im-bubble-assistant)] px-3.5 py-2.5 shadow-sm ${
            groupedWithPrev ? '' : 'rounded-bl-[5px]'
          }`}
        >
          {/* Ultra-subtle liquid obsidian bottom warp-beam */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] overflow-hidden opacity-75"
          >
            <div className="sf-progress-beam h-full w-2/5" />
          </div>

          <div className="flex items-center gap-2.5">
            <SpacefoldOrb size={15} className="shrink-0" />
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="sf-thinking-shimmer text-[12.5px] font-medium tracking-tight">
                {streamingView.phaseLabel}
              </span>
              {streamingView.metaLabel ? (
                <span className="font-mono text-[10.5px] text-sf-muted sf-tabular">
                  {streamingView.metaLabel}
                </span>
              ) : null}
            </div>

            {showStop ? (
              <button
                type="button"
                disabled={stopBusy}
                onClick={() => onStopRun(message.chatId, message.topicId ?? null)}
                aria-label="停止生成"
                title="停止生成"
                className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--sf-border)] bg-[var(--sf-im-inset)] text-sf-muted transition-colors hover:border-sf-crimson/40 hover:bg-[var(--sf-crimson-soft)] hover:text-sf-crimson disabled:opacity-45"
              >
                <span aria-hidden="true" className="h-2 w-2 rounded-[2px] bg-current" />
              </button>
            ) : null}
          </div>

          {traceSteps.length > 0 ? (
            <ImTraceAccordion
              steps={traceSteps}
              isStreaming={isStreaming}
              variant="compact"
              expanded={traceExpanded}
              onToggle={handleToggleTrace}
            />
          ) : null}
        </div>
      </article>
    );
  }

  return (
    <article
      data-im-msg-id={message.id}
      className={`group flex w-full items-start gap-2.5 ${isUser ? 'justify-end' : 'justify-start'}`}
    >
      {!isUser ? (
        groupedWithPrev ? (
          <div aria-hidden="true" className="w-7 shrink-0" />
        ) : (
          <ImAvatar
            forceMascot={!isAlert}
            glyphOverride={isAlert ? 'bell' : undefined}
            size="xs"
            className="mt-0.5"
          />
        )
      ) : null}

      <div
        className={`flex max-w-[82%] flex-col ${isUser ? 'items-end' : 'items-start'} ${
          isStreaming && !isUser ? 'min-w-[180px]' : ''
        }`}
      >
        <div
          onContextMenu={handleBubbleContextMenu}
          className={`relative w-full rounded-[18px] border px-4 py-2.5 transition-colors duration-150 ${
            groupedWithPrev ? '' : isUser ? 'rounded-br-[5px]' : 'rounded-bl-[5px]'
          } ${
            isAlert
              ? 'border-sf-amber/35 bg-[var(--sf-amber-soft)]'
              : isUser
                ? 'border-[var(--sf-border-strong)] bg-[var(--sf-im-bubble-user)] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                : 'border-[var(--sf-border-strong)] bg-[var(--sf-im-bubble-assistant)] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]'
          } ${highlighted ? 'ring-2 ring-sf-accent/45 border-[var(--sf-accent)]' : ''}`}
        >
          {/* Sender header for Assistant / Alert messages */}
          {!isUser && !groupedWithPrev ? (
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold tracking-tight text-sf-text/90">
                  {message.senderName || (isAlert ? '系统告警' : 'Agent')}
                </span>
                {streamingView?.metaLabel ? (
                  <span className="font-mono text-[10px] text-sf-muted sf-tabular">
                    {streamingView.metaLabel}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Quote-reply bar */}
          {message.replyTo ? (
            <button
              type="button"
              onClick={() => onJumpToMessage(message.replyTo!.id)}
              className="mb-2 flex w-full flex-col items-start rounded-lg border border-[var(--sf-border)] border-l-2 border-l-[var(--sf-border-strong)] bg-[var(--sf-im-inset)] px-2.5 py-1.5 text-left transition hover:bg-sf-accent-soft"
            >
              <span className="text-[10.5px] font-semibold text-sf-text">
                {message.replyTo.senderName || (message.replyTo.senderRole === 'user' ? '我' : 'Agent')}
              </span>
              <span className="line-clamp-1 text-[11px] text-sf-muted">{message.replyTo.preview}</span>
            </button>
          ) : null}

          {/* Collapsible Thinking & Tool Trace Accordion */}
          {traceSteps.length > 0 ? (
            <ImTraceAccordion
              steps={traceSteps}
              isStreaming={isStreaming}
              expanded={traceExpanded}
              onToggle={handleToggleTrace}
            />
          ) : null}

          {/* Structured Automation Event Header */}
          {automationEvent ? (
            <ImAutomationEventHeader
              event={automationEvent}
              collapsed={automationCollapsed}
              hasBody={renderedBodyMd.trim().length > 0}
              hiddenLinkUrls={hiddenAutomationLinkUrls}
              onToggleCollapse={handleToggleAutomationCollapse}
              onOpenUrl={effectiveExternalUrlOpener}
            />
          ) : null}

          {/* Main Markdown Text (suppressed when collapsible automation card is folded, or when unifiedApproval natively renders the entire card) */}
          {showBodyContent && renderedBodyMd.trim().length > 0 ? (
            isLongDiagnosticBody && !longAlertExpanded ? (
              <div className="relative">
                <div className="max-h-[260px] overflow-hidden">
                  <ImMarkdownContent
                    text={renderedBodyMd}
                    onOpenUrl={onOpenUrl}
                    onOpenFileChip={onOpenFileChip}
                    onCopyCode={handleCopyCode}
                  />
                </div>
                <div className="absolute inset-x-0 bottom-0 flex items-end justify-center bg-gradient-to-t from-[var(--sf-im-bubble-assistant)] via-[var(--sf-im-bubble-assistant)]/85 to-transparent pb-1 pt-8">
                  <button
                    type="button"
                    aria-expanded={false}
                    onClick={handleToggleLongAlert}
                    className="rounded-full border border-[var(--sf-border-strong)] bg-sf-elevated px-3 py-0.5 text-[11px] font-medium text-sf-text shadow-sm transition hover:bg-sf-accent-soft cursor-pointer"
                  >
                    展开完整诊断 / 日志
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <ImMarkdownContent
                  text={renderedBodyMd}
                  onOpenUrl={onOpenUrl}
                  onOpenFileChip={onOpenFileChip}
                  onCopyCode={handleCopyCode}
                />
                {isLongDiagnosticBody ? (
                  <div className="mt-1.5 flex justify-end">
                    <button
                      type="button"
                      aria-expanded={true}
                      onClick={handleToggleLongAlert}
                      className="rounded-md border border-[var(--sf-border)] bg-sf-recessed px-2 py-0.5 text-[10.5px] font-medium text-sf-muted transition hover:border-[var(--sf-border-strong)] hover:text-sf-text cursor-pointer"
                    >
                      收起长日志
                    </button>
                  </div>
                ) : null}
              </div>
            )
          ) : isStreaming ? (
            <span className="sf-thinking-shimmer text-xs font-medium">正在组织回复…</span>
          ) : null}

          {/* Slack-Style Quoted Message Cards for referenced Slack permalinks */}
          {slackPermalinks.length > 0 ? (
            <SlackPermalinkQuoteCards
              api={api}
              permalinks={slackPermalinks}
              customEmojiMap={customEmojiMap}
              onOpenInApp={handleOpenSlackQuoteCard}
              onOpenExternalUrl={effectiveExternalUrlOpener}
              className={renderedBodyMd.trim().length > 0 ? 'mt-2' : 'mt-0.5'}
            />
          ) : null}

          {/* GitHub PR / Issue / Commit / Repository Preview Cards */}
          {githubLinks.length > 0 ? (
            <GitHubLinkCards
              api={api}
              links={githubLinks}
              onOpenInApp={handleOpenGitHubCard}
              onOpenExternalUrl={effectiveExternalUrlOpener}
              className={
                renderedBodyMd.trim().length > 0 || slackPermalinks.length > 0
                  ? 'mt-2'
                  : 'mt-0.5'
              }
            />
          ) : null}

          {/* Image & File Attachments */}
          {imageAttachments.length > 0 || fileAttachments.length > 0 ? (
            <ImAttachmentGallery
              api={api}
              imageAttachments={imageAttachments}
              fileAttachments={fileAttachments}
              imageCacheRef={imageCacheRef}
              onOpenLightbox={onOpenLightbox}
            />
          ) : null}

          {/* Native Unified Approval Card */}
          {unifiedApproval ? (
            <ImUnifiedApprovalCardView
              message={message}
              unifiedApproval={unifiedApproval}
              busy={unifiedApprovalBusy}
              onDecision={onUnifiedApprovalDecision}
              onOpenUrl={onOpenUrl}
            />
          ) : null}

          {/* Interactive Write-Approval & Picker Cards */}
          {approval ? (
            <ImApprovalCardView
              message={message}
              approval={approval}
              actionBusy={actionBusy}
              onApprovalDecision={onApprovalDecision}
            />
          ) : null}

          {picker ? (
            <ImPickerCardView
              message={message}
              picker={picker}
              actionBusy={actionBusy}
              onPickerSelectModel={onPickerSelectModel}
              onPickerSelectEffort={onPickerSelectEffort}
            />
          ) : null}

          {/* Inline Retry Control */}
          {retryKey ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="orbitalSync"
                disabled={actionBusy}
                onClick={() => onRetryAction(message, retryKey)}
              >
                重试
              </SpacefoldButton>
            </div>
          ) : null}

          {/* Footer: Live streaming status/stop OR telemetry + Timestamp + Delivery Ticks */}
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-3 pt-0.5">
            {isStreaming ? (
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] text-sf-muted">
                  <SpacefoldOrb size={12} />
                  <span className="sf-thinking-shimmer font-medium">
                    {streamingView?.phaseLabel ?? '生成中…'}
                  </span>
                </span>
                {showStop ? (
                  <button
                    type="button"
                    disabled={stopBusy}
                    onClick={() => onStopRun(message.chatId, message.topicId ?? null)}
                    aria-label="停止生成"
                    title="停止生成"
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--sf-border)] bg-[var(--sf-im-inset)] px-2 py-0.5 text-[10px] font-medium text-sf-muted transition-colors hover:border-sf-crimson/40 hover:bg-[var(--sf-crimson-soft)] hover:text-sf-crimson disabled:opacity-45"
                  >
                    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-[1.5px] bg-current" />
                    <span>停止</span>
                  </button>
                ) : null}
              </div>
            ) : footerText ? (
              <span className="font-mono text-[10px] text-sf-muted sf-tabular">
                {footerText.replace(/^(?:✨|🤖)\s*/u, '')}
              </span>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-1.5 text-[10px] text-sf-muted/90 sf-tabular">
              {message.editedAt ? <span>已编辑</span> : null}
              <span>{formatImClock(message.createdAt)}</span>
              {tick ? (
                <span
                  title={tick.label}
                  aria-label={tick.label}
                  className={`inline-flex items-center leading-none ${tick.toneClass}`}
                >
                  {tick.kind === 'sending' ? (
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <circle cx="8" cy="8" r="6" />
                      <path d="M8 4.8V8l2.2 1.4" />
                    </svg>
                  ) : (
                    tick.symbol
                  )}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        {/* Telegram-Style Reaction Capsule Pill below user message */}
        {reactionBadge ? (
          <div
            role="status"
            title={reactionBadge.label}
            aria-label={reactionBadge.label}
            className={`mt-1.5 inline-flex items-center gap-1.5 rounded-full border py-0.5 pl-2 pr-1 shadow-sm select-none ${
              message.reactionState === 'error'
                ? 'border-sf-crimson/35 bg-[var(--sf-crimson-soft)]'
                : 'border-[var(--sf-border-strong)] bg-[var(--sf-im-bubble-assistant)]'
            }`}
          >
            <span
              key={message.reactionState ?? 'none'}
              className="sf-reaction-pop inline-flex items-center justify-center text-[13px] leading-none"
              aria-hidden="true"
            >
              {showCustomReactionImage ? (
                <img
                  src={customReactionImageUrl}
                  alt={`:${customReactionOverride?.emoji ?? ''}:`}
                  data-im-reaction-emoji={customReactionOverride?.emoji}
                  loading="lazy"
                  decoding="async"
                  onError={() => setFailedReactionImgUrl(customReactionImageUrl)}
                  className="h-4 w-4 rounded-[3px] object-contain"
                />
              ) : (
                reactionBadge.emoji
              )}
            </span>
            <img
              src={agentMascotUrl}
              alt=""
              aria-hidden="true"
              className="h-[18px] w-[18px] rounded-full bg-sf-elevated object-contain ring-1 ring-[var(--sf-border-strong)]"
            />
          </div>
        ) : null}
      </div>
    </article>
  );
});
