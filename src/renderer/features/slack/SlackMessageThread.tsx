import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  extractGitHubLinksFromText,
  parseGitHubLink,
  stripRedundantGitHubLinkMarkup,
} from '../../../shared/github-link';
import { canonicalReactionKey } from '../../../shared/slack-emoji';
import {
  extractSlackPermalinksFromText,
  parseSlackPermalink,
  stripRedundantSlackPermalinkMarkup,
} from '../../../shared/slack-permalink';
import type {
  GitHubLinkPreview,
  LocalImManagedSlackChannel,
  LocalImSlackHandoffTarget,
  SlackMessageReaction,
  SlackPermalinkPreview,
  SlackReactionOption,
  SlackTodoItem,
  SpacefoldDeskApi,
} from '../../../shared/types';
import {
  CosmicIcon,
  SpacefoldButton,
  SpacefoldModal,
  SpacefoldOrb,
  SpacefoldProgressBar,
  StatusPill,
} from '../../components/ui';
import { formatRelativeTime, formatSnoozeUntil } from '../../lib/bridge';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import {
  SlackAttachments,
  type CachedFilePreview,
  type LightboxImageItem,
} from './SlackAttachments';
import { GitHubLinkCards } from '../messages/GitHubLinkCards';
import { SlackAvatar } from './SlackAvatar';
import { SlackEmojiVisual } from './SlackEmojiPickerPopover';
import { SlackPermalinkQuoteCards } from './SlackPermalinkQuoteCards';
import type { ToggleReactionOptions } from './hooks/useSlackInboxActions';
import { SlackMessageContent } from './slack-mrkdwn';
import {
  buildSlackContextMessagePermalink,
  formatChannelDisplayName,
  formatFileSize,
  isDirectMessage,
  resolveConversationAggregateKey,
  todoStatusLabel,
  type CachedSlackTodoContext,
  type ContextSliceState,
} from './slack-ui-utils';

export interface SlackThreadSummaryState {
  readonly status: 'streaming' | 'ready' | 'error';
  readonly text: string;
  readonly errorMessage?: string;
  readonly collapsed: boolean;
  readonly requestId?: string;
}

export interface SlackMessageThreadProps {
  readonly api: SpacefoldDeskApi;
  readonly todo: SlackTodoItem;
  readonly aggregatedTodos?: readonly SlackTodoItem[];
  readonly autoExpandContext?: boolean;
  readonly contextExpanded: boolean;
  readonly contextState: ContextSliceState;
  readonly cachedContext: CachedSlackTodoContext | undefined;
  readonly sessionReactions: readonly string[];
  readonly removedReactions?: readonly string[];
  readonly submittingReaction?: string | null;
  readonly reactionOptions?: readonly SlackReactionOption[];
  readonly customEmojiMap: Readonly<Record<string, string>>;
  readonly mutedChannelIds?: readonly string[];
  readonly mutedBotIds?: readonly string[];
  readonly managedChannel?: LocalImManagedSlackChannel | null;
  readonly summaryState?: SlackThreadSummaryState;
  readonly agyBusy?: boolean;
  readonly handoffBusy?: boolean;
  readonly imConnected?: boolean;
  readonly onOpenUrl: (url: string) => void;
  readonly onOpenSlackPermalink?: (url: string, preview?: SlackPermalinkPreview) => void;
  readonly onOpenGitHubLink?: (url: string, preview?: GitHubLinkPreview) => void;
  readonly onSelectTodo?: (todoId: number) => void;
  readonly onToggleContext: (todo: SlackTodoItem) => void;
  readonly onCollapseContext: () => void;
  readonly onRefreshContext: (todoId: number) => void;
  readonly onToggleReaction?: (
    todo: SlackTodoItem,
    emoji: string,
    options: ToggleReactionOptions,
  ) => void;
  readonly onMuteChannel?: (channelId: string, channelName: string) => void;
  readonly onMuteBot?: (botId: string, botLabel: string) => void;
  readonly onTriggerSummary?: (todo: SlackTodoItem) => void;
  readonly onCancelSummary?: (todoId: number) => void;
  readonly onToggleSummaryCollapse?: (todoId: number) => void;
  readonly onHandoffToIm?: (
    todo: SlackTodoItem,
    target: LocalImSlackHandoffTarget,
  ) => void | Promise<void>;
}

interface SlackBodyWithQuoteCardsProps {
  readonly api: SpacefoldDeskApi;
  readonly text: string;
  readonly excludeChannelId: string;
  readonly excludeMessageTs: string;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly className?: string;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onOpenSlackPermalink?: (url: string, preview?: SlackPermalinkPreview) => void;
  readonly onOpenGitHubLink?: (url: string, preview?: GitHubLinkPreview) => void;
}

const SlackBodyWithQuoteCards = memo(function SlackBodyWithQuoteCards({
  api,
  text,
  excludeChannelId,
  excludeMessageTs,
  customEmojiMap,
  className,
  onOpenExternalUrl,
  onOpenSlackPermalink,
  onOpenGitHubLink,
}: SlackBodyWithQuoteCardsProps): ReactElement {
  const canResolveSlack = typeof api.resolveSlackPermalink === 'function';
  const canResolveGitHub = typeof api.resolveGitHubLink === 'function';
  const permalinks = useMemo(
    () =>
      canResolveSlack
        ? extractSlackPermalinksFromText(text, {
            excludeChannelId,
            excludeMessageTs,
          })
        : [],
    [canResolveSlack, excludeChannelId, excludeMessageTs, text],
  );
  const githubLinks = useMemo(
    () => (canResolveGitHub ? extractGitHubLinksFromText(text) : []),
    [canResolveGitHub, text],
  );

  const cleanedText = useMemo(() => {
    let next = text;
    if (permalinks.length > 0) {
      next = stripRedundantSlackPermalinkMarkup(next, permalinks);
    }
    if (githubLinks.length > 0) {
      next = stripRedundantGitHubLinkMarkup(next, githubLinks);
    }
    return next;
  }, [githubLinks, permalinks, text]);

  const handleOpenInlineUrl = useCallback(
    (url: string): void => {
      if (onOpenSlackPermalink && parseSlackPermalink(url)) {
        onOpenSlackPermalink(url);
      } else if (onOpenGitHubLink && parseGitHubLink(url)) {
        onOpenGitHubLink(url);
      } else {
        onOpenExternalUrl(url);
      }
    },
    [onOpenExternalUrl, onOpenGitHubLink, onOpenSlackPermalink],
  );

  const handleOpenQuoteCard = useCallback(
    (url: string, preview?: SlackPermalinkPreview): void => {
      if (onOpenSlackPermalink) {
        onOpenSlackPermalink(url, preview);
      } else {
        onOpenExternalUrl(url);
      }
    },
    [onOpenExternalUrl, onOpenSlackPermalink],
  );

  const handleOpenGitHubCard = useCallback(
    (url: string, preview?: GitHubLinkPreview): void => {
      if (onOpenGitHubLink) {
        onOpenGitHubLink(url, preview);
      } else {
        onOpenExternalUrl(url);
      }
    },
    [onOpenExternalUrl, onOpenGitHubLink],
  );

  return (
    <>
      {cleanedText.trim().length > 0 ? (
        <SlackMessageContent
          text={cleanedText}
          customEmojiMap={customEmojiMap}
          onOpenUrl={handleOpenInlineUrl}
          className={className}
        />
      ) : null}
      {permalinks.length > 0 ? (
        <SlackPermalinkQuoteCards
          api={api}
          permalinks={permalinks}
          customEmojiMap={customEmojiMap}
          onOpenInApp={handleOpenQuoteCard}
          onOpenExternalUrl={onOpenExternalUrl}
          className={cleanedText.trim().length > 0 ? 'mt-2' : 'mt-1'}
        />
      ) : null}
      {githubLinks.length > 0 ? (
        <GitHubLinkCards
          api={api}
          links={githubLinks}
          onOpenInApp={handleOpenGitHubCard}
          onOpenExternalUrl={onOpenExternalUrl}
          className={cleanedText.trim().length > 0 || permalinks.length > 0 ? 'mt-2' : 'mt-1'}
        />
      ) : null}
    </>
  );
});

const HANDOFF_TARGET_OPTIONS: readonly {
  readonly target: LocalImSlackHandoffTarget;
  readonly label: string;
  readonly description: string;
}[] = [
  { target: 'assistant', label: '交给主助手分析', description: '发送至主助手会话继续分析或追问' },
  { target: 'engineering', label: '转交工程交付', description: '自动收敛到工程交付 PR / Slack 专题' },
  { target: 'automation', label: '转交自动化中心', description: '转入自动化中心流程专题处理' },
];

function mergeTargetReactions(
  baseReactions: readonly SlackMessageReaction[] | undefined,
  sessionReactions: readonly string[],
  removedReactions: readonly string[],
): readonly SlackMessageReaction[] {
  const removedKeys = new Set(removedReactions.map((e) => canonicalReactionKey(e)));
  const byKey = new Map<string, SlackMessageReaction>();
  const order: string[] = [];

  for (const item of baseReactions ?? []) {
    const key = canonicalReactionKey(item.emoji);
    if (removedKeys.has(key)) {
      if (item.reactedByMe && item.count <= 1) {
        continue;
      }
      byKey.set(key, {
        ...item,
        count: item.reactedByMe ? Math.max(1, item.count - 1) : item.count,
        reactedByMe: false,
      });
    } else {
      byKey.set(key, item);
    }
    order.push(key);
  }

  for (const emoji of sessionReactions) {
    const key = canonicalReactionKey(emoji);
    if (removedKeys.has(key)) {
      continue;
    }
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.reactedByMe) {
        byKey.set(key, {
          ...existing,
          count: existing.count + 1,
          reactedByMe: true,
        });
      }
    } else {
      byKey.set(key, {
        emoji,
        count: 1,
        reactedByMe: true,
      });
      order.push(key);
    }
  }

  return order
    .map((key) => byKey.get(key))
    .filter((item): item is SlackMessageReaction => item !== undefined);
}

export const SlackMessageThread = memo(function SlackMessageThread({
  api,
  todo,
  aggregatedTodos,
  autoExpandContext = false,
  contextExpanded,
  contextState,
  cachedContext,
  sessionReactions,
  removedReactions = [],
  submittingReaction = null,
  reactionOptions = [],
  customEmojiMap,
  mutedChannelIds = [],
  mutedBotIds = [],
  managedChannel = null,
  summaryState,
  agyBusy = false,
  handoffBusy = false,
  imConnected = true,
  onOpenUrl,
  onOpenSlackPermalink,
  onOpenGitHubLink,
  onSelectTodo,
  onToggleContext,
  onCollapseContext,
  onRefreshContext,
  onToggleReaction,
  onMuteChannel,
  onMuteBot,
  onTriggerSummary,
  onCancelSummary,
  onToggleSummaryCollapse,
  onHandoffToIm,
}: SlackMessageThreadProps): ReactElement {
  const messageBodyRef = useRef<HTMLDivElement | null>(null);
  const handoffAnchorRef = useRef<HTMLDivElement | null>(null);
  const previewCacheRef = useRef<Map<string, CachedFilePreview>>(new Map());
  const [lightboxImage, setLightboxImage] = useState<LightboxImageItem | null>(null);
  const [handoffMenuOpen, setHandoffMenuOpen] = useState<boolean>(false);
  const [localHistoryExpanded, setLocalHistoryExpanded] = useState<boolean>(false);

  const closeHandoffMenu = useCallback((): void => {
    setHandoffMenuOpen(false);
  }, []);

  useDismissableLayer({
    open: handoffMenuOpen,
    containerRef: handoffAnchorRef,
    onDismiss: closeHandoffMenu,
  });

  const selectedIsDm = isDirectMessage(todo);
  const [openMsgReactTs, setOpenMsgReactTs] = useState<string | null>(null);
  const quickMessageReactions = useMemo<readonly SlackReactionOption[]>(() => {
    if (reactionOptions.length > 0) {
      return reactionOptions.slice(0, 3);
    }
    return [
      { emoji: 'white_check_mark', count: 0, source: 'preset' },
      { emoji: 'eyes', count: 0, source: 'preset' },
      { emoji: '+1', count: 0, source: 'preset' },
    ];
  }, [reactionOptions]);

  const statusMeta = todoStatusLabel(todo.status);
  const clusterAggregateKey = resolveConversationAggregateKey(todo);
  const isChannelMuted = !selectedIsDm && mutedChannelIds.includes(todo.channelId);
  const isBotMuted = Boolean(todo.botId && mutedBotIds.includes(todo.botId));

  const sortedAggregatedTodos = useMemo<readonly SlackTodoItem[]>(() => {
    if (!aggregatedTodos || aggregatedTodos.length === 0) {
      return [];
    }
    return [...aggregatedTodos].sort(
      (a, b) => a.messageCreatedAt - b.messageCreatedAt || a.id - b.id,
    );
  }, [aggregatedTodos]);

  const isThreadCluster =
    clusterAggregateKey.startsWith('thread:') ||
    (sortedAggregatedTodos.length > 1 &&
      sortedAggregatedTodos.some((item) => Boolean(item.threadTs && item.threadTs !== item.messageTs)));

  const archivedByTs = useMemo<ReadonlyMap<string, SlackTodoItem>>(() => {
    const map = new Map<string, SlackTodoItem>();
    for (const item of sortedAggregatedTodos) {
      map.set(item.messageTs, item);
    }
    return map;
  }, [sortedAggregatedTodos]);

  const renderedContextMessages =
    contextExpanded && contextState.status === 'ready'
      ? contextState.messages
      : !contextExpanded
        ? cachedContext?.messages
        : undefined;

  const missingArchivedTodos = useMemo<readonly SlackTodoItem[]>(() => {
    if (sortedAggregatedTodos.length <= 1) {
      return [];
    }
    if (!renderedContextMessages) {
      return sortedAggregatedTodos;
    }
    const presentTs = new Set(renderedContextMessages.map((msg) => msg.ts));
    return sortedAggregatedTodos.filter((item) => !presentTs.has(item.messageTs));
  }, [renderedContextMessages, sortedAggregatedTodos]);

  const archivedInContextCount = useMemo<number>(() => {
    if (archivedByTs.size === 0 || !renderedContextMessages) {
      return 0;
    }
    let count = 0;
    for (const msg of renderedContextMessages) {
      if (archivedByTs.has(msg.ts)) {
        count += 1;
      }
    }
    return count;
  }, [archivedByTs, renderedContextMessages]);

  const mergedTargetReactions = useMemo(
    () => mergeTargetReactions(todo.reactions, sessionReactions, removedReactions),
    [removedReactions, sessionReactions, todo.reactions],
  );

  // Close lightbox & handoff popover when switching todos
  useEffect(() => {
    setLightboxImage(null);
    setHandoffMenuOpen(false);
  }, [todo.id]);

  // Reset local records accordion to collapsed when navigating to a different conversation cluster
  useEffect(() => {
    setLocalHistoryExpanded(false);
  }, [clusterAggregateKey]);

  // When expanding thread/channel context, scroll the target message smoothly into view
  useEffect(() => {
    if (!contextExpanded || contextState.status !== 'ready') {
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      const targetEl = messageBodyRef.current?.querySelector<HTMLElement>(
        '[data-slack-target-message="true"]',
      );
      if (targetEl && typeof targetEl.scrollIntoView === 'function') {
        targetEl.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [contextExpanded, contextState]);

  const handleOpenLightbox = useCallback((image: LightboxImageItem): void => {
    setLightboxImage(image);
  }, []);

  const renderReactionPills = (
    reactions: readonly SlackMessageReaction[],
    targetTs?: string,
    ariaLabel = '已添加的表情回应',
  ): ReactElement | null => {
    if (reactions.length === 0) {
      return null;
    }
    return (
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5" aria-label={ariaLabel}>
        {reactions.map((reaction) => {
          const isBusyThis =
            submittingReaction !== null &&
            canonicalReactionKey(submittingReaction) === canonicalReactionKey(reaction.emoji);
          const interactive = Boolean(onToggleReaction) && !todo.isDeleted;
          return (
            <button
              key={reaction.emoji}
              type="button"
              aria-pressed={reaction.reactedByMe}
              aria-label={
                reaction.reactedByMe
                  ? `取消回应 :${reaction.emoji}: (${reaction.count})`
                  : `添加回应 :${reaction.emoji}: (${reaction.count})`
              }
              title={
                reaction.reactedByMe
                  ? `你已回应 :${reaction.emoji}:，点击取消回应`
                  : `点击添加 :${reaction.emoji}: 回应`
              }
              disabled={!interactive || submittingReaction !== null}
              onClick={() =>
                onToggleReaction?.(todo, reaction.emoji, {
                  remove: reaction.reactedByMe,
                  targetTs,
                })
              }
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition disabled:cursor-default disabled:opacity-60 ${
                reaction.reactedByMe
                  ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text hover:bg-sf-elevated'
                  : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
              }`}
            >
              {isBusyThis ? (
                <SpacefoldOrb size={11} />
              ) : (
                <SlackEmojiVisual
                  emoji={reaction.emoji}
                  imageUrl={reaction.imageUrl}
                  customEmojiMap={customEmojiMap}
                  size="sm"
                />
              )}
              <span className="sf-tabular text-[10.5px]">{reaction.count}</span>
            </button>
          );
        })}
      </div>
    );
  };

  const renderSummaryCard = (): ReactElement | null => {
    if (!summaryState) {
      return null;
    }

    if (summaryState.collapsed) {
      return (
        <div
          data-testid="slack-ai-summary-card"
          className="mt-2.5 flex items-center justify-between gap-2 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3 py-1.5 text-[11px]"
        >
          <span className="inline-flex items-center gap-1.5 text-sf-muted">
            <CosmicIcon glyph="sparkle" size={12} className="text-sf-text/80" />
            <span>AI 线程摘要（已收起 · 本地只读）</span>
          </span>
          <button
            type="button"
            onClick={() => onToggleSummaryCollapse?.(todo.id)}
            className="rounded-md px-1.5 py-0.5 font-medium text-sf-text transition hover:bg-sf-accent-soft"
          >
            展开摘要
          </button>
        </div>
      );
    }

    const isStreaming = summaryState.status === 'streaming';

    return (
      <section
        data-testid="slack-ai-summary-card"
        aria-label="AI 线程摘要"
        className="relative mt-2.5 overflow-hidden rounded-xl border border-[var(--sf-border-strong)] bg-sf-recessed px-3.5 py-2.5"
      >
        <SpacefoldProgressBar active={isStreaming} className="absolute inset-x-0 top-0 rounded-none" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-sf-text">
            {isStreaming ? (
              <SpacefoldOrb size={12} />
            ) : (
              <CosmicIcon glyph="sparkle" size={12} className="text-sf-text/85" />
            )}
            <span>AI 线程摘要</span>
            <span className="rounded bg-sf-elevated px-1.5 py-0.5 text-[10px] font-normal text-sf-muted">
              {isStreaming ? '生成中…' : '本地只读'}
            </span>
          </div>
          <div className="flex items-center gap-1">
            {isStreaming ? (
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="closeX"
                onClick={() => onCancelSummary?.(todo.id)}
              >
                停止
              </SpacefoldButton>
            ) : (
              <>
                {onTriggerSummary ? (
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    icon="orbitalSync"
                    disabled={agyBusy}
                    onClick={() => onTriggerSummary(todo)}
                  >
                    重新生成
                  </SpacefoldButton>
                ) : null}
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  onClick={() => onToggleSummaryCollapse?.(todo.id)}
                >
                  收起
                </SpacefoldButton>
              </>
            )}
          </div>
        </div>

        {summaryState.status === 'error' ? (
          <p className="mt-2 text-xs text-sf-crimson">
            {summaryState.errorMessage || '摘要生成失败，请重试'}
          </p>
        ) : summaryState.text ? (
          <div className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-sf-text/95">
            {summaryState.text}
          </div>
        ) : (
          <p className="mt-2 text-xs text-sf-muted">正在提炼争论点、现状与需拍板项…</p>
        )}
      </section>
    );
  };

  const renderInlineMessageAndContext = (): ReactElement => {
    const defaultContextLabel = todo.threadTs
      ? '线程上下文'
      : selectedIsDm
        ? '私信上下文'
        : '频道上下文';
    const resolvedContextLabel =
      contextState.status === 'ready'
        ? contextState.mode === 'thread'
          ? '线程上下文'
          : selectedIsDm
            ? '私信上下文'
            : '频道上下文'
        : cachedContext
          ? cachedContext.mode === 'thread'
            ? '线程上下文'
            : selectedIsDm
              ? '私信上下文'
              : '频道上下文'
          : defaultContextLabel;

    const targetFiles = todo.files ?? [];
    const targetMessageNode = (
      <div>
        <SlackBodyWithQuoteCards
          api={api}
          text={todo.displayText}
          excludeChannelId={todo.channelId}
          excludeMessageTs={todo.messageTs}
          customEmojiMap={customEmojiMap}
          onOpenExternalUrl={onOpenUrl}
          onOpenSlackPermalink={onOpenSlackPermalink}
          onOpenGitHubLink={onOpenGitHubLink}
          className="text-[13px] text-sf-text"
        />
        <SlackAttachments
          api={api}
          todoId={todo.id}
          files={targetFiles}
          previewCacheRef={previewCacheRef}
          permalink={todo.permalink}
          onOpenUrl={onOpenUrl}
          onOpenLightbox={handleOpenLightbox}
        />
      </div>
    );

    const summaryBusy = summaryState?.status === 'streaming';
    const summaryTriggerDisabled = summaryBusy || agyBusy;
    const targetRenderedInLocalHistory = missingArchivedTodos.some((item) => item.id === todo.id);

    const renderAggregatedClusterBanner = (): ReactElement | null => {
      if (sortedAggregatedTodos.length <= 1) {
        return null;
      }
      const isPendingLike = todo.status === 'pending' || todo.status === 'snoozed';
      const bannerToneClasses = isPendingLike
        ? 'border-sf-amber/25 bg-[var(--sf-amber-soft)]'
        : 'border-sf-emerald/25 bg-[var(--sf-emerald-soft)]';
      const dotToneClass = isPendingLike ? 'bg-sf-amber' : 'bg-sf-emerald';
      return (
        <div
          data-testid="slack-aggregated-cluster-banner"
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[11.5px] text-sf-text ${bannerToneClasses}`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span
              aria-hidden="true"
              className={`inline-flex h-2 w-2 shrink-0 rounded-full ${dotToneClass}`}
            />
            <span className="font-medium">
              已按{isThreadCluster ? '线程' : '联系人'}聚合{' '}
              <span className="sf-tabular font-semibold">{sortedAggregatedTodos.length}</span>{' '}
              条{statusMeta.label}消息
              {!contextExpanded ? ' · 默认仅展示最新一条' : ''}
            </span>
          </div>
          {contextExpanded && contextState.status === 'ready' ? (
            <span className="shrink-0 text-[10.5px] text-sf-muted sf-tabular">
              会话内高亮 {archivedInContextCount} 条
              {missingArchivedTodos.length > 0
                ? ` · 另有 ${missingArchivedTodos.length} 条本地记录`
                : ''}
            </span>
          ) : isPendingLike ? (
            <span className="shrink-0 text-[10.5px] text-sf-muted">
              标完成/忽略/延后将同步处理整条{isThreadCluster ? '线程' : '会话'}
            </span>
          ) : null}
        </div>
      );
    };

    const renderLocalArchivedHistory = (): ReactElement | null => {
      if (sortedAggregatedTodos.length <= 1 || missingArchivedTodos.length === 0) {
        return null;
      }
      const forceExpandForError = contextExpanded && contextState.status === 'error';
      const showLocalRows = localHistoryExpanded || forceExpandForError;
      const isPendingLike = todo.status === 'pending' || todo.status === 'snoozed';
      const headingText = isPendingLike
        ? `同${isThreadCluster ? '线程' : '会话'}本地待办记录 (${missingArchivedTodos.length} 条)`
        : `本地已归档历史记录 (${missingArchivedTodos.length} 条)`;
      return (
        <section
          data-testid="slack-local-archived-history"
          aria-label={isPendingLike ? '同线程本地待办记录' : '本地已归档历史记录'}
          className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3 py-2.5"
        >
          <button
            type="button"
            aria-expanded={showLocalRows}
            onClick={() => setLocalHistoryExpanded((prev) => !prev)}
            className="flex w-full items-center justify-between gap-2 text-left text-[11.5px] font-medium text-sf-text transition hover:opacity-85"
          >
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="text-[11px] leading-none text-sf-muted">
                {showLocalRows ? '▾' : '▸'}
              </span>
              <span>{headingText}</span>
            </span>
            <span className="text-[10.5px] font-normal text-sf-muted">
              {forceExpandForError
                ? '离线 / 拉取失败兜底展示'
                : '按需展开查看或切换单条'}
            </span>
          </button>

          {showLocalRows ? (
            <div className="mt-2 space-y-1.5 border-l-2 border-sf-emerald/30 pl-3">
              {missingArchivedTodos.map((item) => {
                const itemStatusMeta = todoStatusLabel(item.status);
                const isSelectedItem = item.id === todo.id;
                const hasDisplayText = item.displayText.trim().length > 0;
                return (
                  <div
                    key={item.id}
                    data-slack-archived-todo-id={item.id}
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest('button, a')) {
                        return;
                      }
                      onSelectTodo?.(item.id);
                    }}
                    className={`rounded-xl border px-3 py-2 transition-colors ${
                      onSelectTodo ? 'cursor-pointer' : ''
                    } ${
                      isSelectedItem
                        ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text ring-1 ring-sf-emerald/25'
                        : 'border-sf-emerald/20 bg-[var(--sf-emerald-soft)] text-sf-text/95 hover:border-sf-emerald/40'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <SlackAvatar
                          name={item.senderName}
                          avatarUrl={item.senderAvatarUrl}
                          sizeClass="h-5 w-5 text-[9.5px]"
                          radiusClass="rounded-md"
                        />
                        {onSelectTodo ? (
                          <button
                            type="button"
                            onClick={() => onSelectTodo(item.id)}
                            className="truncate font-semibold text-sf-text hover:underline"
                          >
                            {item.senderName}
                          </button>
                        ) : (
                          <span className="truncate font-semibold text-sf-text">
                            {item.senderName}
                          </span>
                        )}
                        <StatusPill tone={itemStatusMeta.tone} size="sm" indicator="none">
                          {itemStatusMeta.label}
                        </StatusPill>
                        {isSelectedItem ? (
                          <StatusPill tone="amber" size="sm" indicator="none">
                            当前选中
                          </StatusPill>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="font-mono text-[10.5px] text-sf-muted sf-tabular">
                          {formatRelativeTime(item.messageCreatedAt)}
                        </span>
                        {(() => {
                          const itemPermalink =
                            item.permalink ||
                            buildSlackContextMessagePermalink(
                              todo.permalink,
                              item.channelId,
                              item.messageTs,
                              item.threadTs,
                            );
                          if (!itemPermalink) return null;
                          return (
                            <button
                              type="button"
                              aria-label="在 Slack 中打开此条历史消息"
                              title="在 Slack 中跳到此条原文"
                              onClick={(event) => {
                                event.stopPropagation();
                                onOpenUrl(itemPermalink);
                              }}
                              className="inline-flex h-5 w-5 items-center justify-center rounded-md text-sf-muted transition hover:bg-sf-elevated hover:text-sf-text"
                            >
                              <CosmicIcon glyph="externalLink" size={11} />
                            </button>
                          );
                        })()}
                      </div>
                    </div>

                    {hasDisplayText ? (
                      <SlackBodyWithQuoteCards
                        api={api}
                        text={item.displayText}
                        excludeChannelId={item.channelId}
                        excludeMessageTs={item.messageTs}
                        customEmojiMap={customEmojiMap}
                        onOpenExternalUrl={onOpenUrl}
                        onOpenSlackPermalink={onOpenSlackPermalink}
                        onOpenGitHubLink={onOpenGitHubLink}
                        className="mt-1 text-xs text-sf-text/95"
                      />
                    ) : item.hasFiles ? (
                      <p className="mt-1 text-xs text-sf-muted">(含附件)</p>
                    ) : null}

                    {isSelectedItem && targetFiles.length > 0 ? (
                      <SlackAttachments
                        api={api}
                        todoId={todo.id}
                        files={targetFiles}
                        previewCacheRef={previewCacheRef}
                        permalink={todo.permalink}
                        onOpenUrl={onOpenUrl}
                        onOpenLightbox={handleOpenLightbox}
                      />
                    ) : null}

                    {item.replyText ? (
                      <div className="mt-1.5 rounded-lg border border-sf-emerald/20 bg-sf-recessed px-2 py-1 text-[11px] text-sf-muted">
                        <span className="font-medium text-sf-emerald">已回复：</span>
                        <SlackMessageContent
                          text={item.replyText}
                          customEmojiMap={customEmojiMap}
                          onOpenUrl={onOpenUrl}
                          className="mt-0.5 text-[11px] text-sf-text/90"
                        />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>
      );
    };

    if (!contextExpanded) {
      return (
        <div className="space-y-3 pt-4">
          {renderAggregatedClusterBanner()}
          {targetMessageNode}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-expanded={false}
                onClick={() => onToggleContext(todo)}
                className="group inline-flex items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1 text-[11px] font-medium text-sf-text/75 transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft hover:text-sf-text"
              >
                <span
                  aria-hidden="true"
                  className="text-[11px] leading-none text-sf-muted group-hover:text-sf-text"
                >
                  ▸
                </span>
                <span>
                  {cachedContext
                    ? `展开${resolvedContextLabel} · ${cachedContext.messages.length} 条`
                    : `查看${defaultContextLabel}`}
                </span>
                {!cachedContext ? (
                  <span className="text-[10px] text-sf-muted">· 按需拉取</span>
                ) : null}
              </button>

              {onTriggerSummary ? (
                <button
                  type="button"
                  disabled={summaryTriggerDisabled}
                  onClick={() => onTriggerSummary(todo)}
                  title="仅在本地生成 3 点线程摘要（争论点 / 现状 / 需拍板项），不覆盖回复草稿"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1 text-[11px] font-medium text-sf-text/80 transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft hover:text-sf-text disabled:opacity-50"
                >
                  {summaryBusy ? (
                    <SpacefoldOrb size={11} />
                  ) : (
                    <CosmicIcon glyph="sparkle" size={11} className="text-sf-text/80" />
                  )}
                  <span>AI 摘要</span>
                </button>
              ) : null}
            </div>
          </div>
          {renderSummaryCard()}
          {renderLocalArchivedHistory()}
        </div>
      );
    }

    const headerBar = (
      <div className="sf-popover sticky top-0 z-10 -mx-5 flex items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] px-5 py-2">
        <button
          type="button"
          aria-expanded={true}
          onClick={onCollapseContext}
          className="inline-flex items-center gap-1.5 text-[11px] font-medium text-sf-text transition hover:opacity-85"
        >
          <span aria-hidden="true" className="text-[11px] leading-none text-sf-muted">
            ▾
          </span>
          <span>{resolvedContextLabel}</span>
          {contextState.status === 'ready' ? (
            <span className="rounded-full bg-sf-elevated px-1.5 py-0.5 text-[10px] leading-none text-sf-muted sf-tabular">
              {contextState.messages.length} 条
            </span>
          ) : null}
        </button>
        <div className="flex items-center gap-1">
          {onTriggerSummary ? (
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="sparkle"
              loading={summaryBusy}
              disabled={summaryTriggerDisabled}
              title="仅在本地生成 3 点线程摘要，不覆盖草稿框"
              onClick={() => onTriggerSummary(todo)}
            >
              AI 摘要
            </SpacefoldButton>
          ) : null}
          <SpacefoldButton
            variant="ghost"
            size="xs"
            icon="orbitalSync"
            loading={contextState.status === 'loading'}
            aria-label="刷新上下文"
            title="从 Slack 重新拉取最新上下文"
            onClick={() => onRefreshContext(todo.id)}
          />
          <SpacefoldButton variant="ghost" size="xs" onClick={onCollapseContext}>
            收起
          </SpacefoldButton>
        </div>
      </div>
    );

    if (contextState.status === 'idle' || contextState.status === 'loading') {
      return (
        <div className="space-y-3">
          {headerBar}
          {renderAggregatedClusterBanner()}
          {renderSummaryCard()}
          <div className="relative overflow-hidden rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2.5 flex items-center gap-2.5 text-xs text-sf-muted">
            <SpacefoldProgressBar active className="absolute inset-x-0 top-0 rounded-none" />
            <SpacefoldOrb size={20} armed />
            <span>
              {autoExpandContext
                ? `正在加载完整${defaultContextLabel}…`
                : `正在按需拉取${defaultContextLabel}…`}
            </span>
          </div>
          {targetMessageNode}
        </div>
      );
    }

    if (contextState.status === 'error') {
      return (
        <div className="space-y-3">
          {headerBar}
          {renderAggregatedClusterBanner()}
          {renderSummaryCard()}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs">
            <span className="text-sf-crimson">{contextState.message}</span>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="orbitalSync"
              onClick={() => onRefreshContext(todo.id)}
            >
              重试加载
            </SpacefoldButton>
          </div>
          {renderLocalArchivedHistory()}
          {!targetRenderedInLocalHistory ? targetMessageNode : null}
        </div>
      );
    }

    const hasTargetInTimeline = contextState.messages.some((msg) => msg.isTarget);

    return (
      <div className="space-y-2.5">
        {headerBar}
        {renderAggregatedClusterBanner()}
        {renderSummaryCard()}
        {renderLocalArchivedHistory()}
        {contextState.messages.length === 0 ? (
          <div className="space-y-2.5">
            {!targetRenderedInLocalHistory ? targetMessageNode : null}
            <p className="text-[11px] text-sf-muted">暂无更多上下文消息。</p>
          </div>
        ) : (
          <>
            {!hasTargetInTimeline && !targetRenderedInLocalHistory ? (
              <div className="rounded-xl border border-[var(--sf-border-strong)] bg-sf-accent-soft px-3 py-2.5">
                {targetMessageNode}
              </div>
            ) : null}
            <div className="space-y-1.5 border-l-2 border-[var(--sf-border)] pl-3">
              {contextState.messages.map((msg) => {
                const archivedMatch = archivedByTs.get(msg.ts);
                const isArchivedInCluster = Boolean(archivedMatch);
                const archivedStatusMeta = archivedMatch
                  ? todoStatusLabel(archivedMatch.status)
                  : null;
                const msgFiles =
                  msg.files && msg.files.length > 0
                    ? msg.files
                    : msg.isTarget
                      ? targetFiles
                      : [];
                const msgReactions = msg.isTarget
                  ? mergeTargetReactions(
                      msg.reactions && msg.reactions.length > 0 ? msg.reactions : todo.reactions,
                      sessionReactions,
                      removedReactions,
                    )
                  : (msg.reactions ?? []);
                const msgPermalink =
                  archivedMatch?.permalink ||
                  (msg.isTarget && todo.permalink) ||
                  buildSlackContextMessagePermalink(
                    todo.permalink,
                    todo.channelId,
                    msg.ts,
                    todo.threadTs,
                  );
                const msgReactOpen = openMsgReactTs === msg.ts;
                return (
                  <div
                    key={msg.ts}
                    data-slack-target-message={msg.isTarget ? 'true' : undefined}
                    data-slack-archived-message={isArchivedInCluster ? 'true' : undefined}
                    className={`group rounded-xl border px-3 py-2 transition-colors ${
                      msg.isTarget
                        ? isArchivedInCluster
                          ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text ring-1 ring-sf-emerald/25'
                          : 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                        : isArchivedInCluster
                          ? 'border-sf-emerald/30 bg-[var(--sf-emerald-soft)] text-sf-text'
                          : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text/90'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="inline-flex flex-wrap items-center gap-1.5 font-semibold text-sf-text">
                        <SlackAvatar
                          name={msg.senderName}
                          avatarUrl={msg.senderAvatarUrl}
                          sizeClass="h-5 w-5 text-[9.5px]"
                          radiusClass="rounded-md"
                        />
                        <span>{msg.senderName}</span>
                        {msg.isTarget ? (
                          <StatusPill tone="amber" size="sm" indicator="none">
                            目标消息
                          </StatusPill>
                        ) : null}
                        {isArchivedInCluster && archivedStatusMeta ? (
                          <StatusPill
                            tone={archivedStatusMeta.tone}
                            size="sm"
                            indicator="none"
                            title={
                              archivedMatch && onSelectTodo && archivedMatch.id !== todo.id
                                ? `${archivedStatusMeta.label} · 点击切换至该记录以查看或恢复`
                                : archivedStatusMeta.label
                            }
                            onClick={
                              archivedMatch && onSelectTodo && archivedMatch.id !== todo.id
                                ? () => onSelectTodo(archivedMatch.id)
                                : undefined
                            }
                          >
                            已归档
                          </StatusPill>
                        ) : null}
                      </span>
                      <div className="relative flex shrink-0 items-center gap-1">
                        {onToggleReaction ? (
                          <button
                            type="button"
                            aria-label="给此消息贴表情"
                            aria-expanded={msgReactOpen}
                            title="给此条消息贴表情"
                            disabled={submittingReaction !== null}
                            onClick={() =>
                              setOpenMsgReactTs((prev) => (prev === msg.ts ? null : msg.ts))
                            }
                            className={`inline-flex h-5 w-5 items-center justify-center rounded-md transition ${
                              msgReactOpen
                                ? 'bg-sf-elevated text-sf-text opacity-100'
                                : 'text-sf-muted opacity-65 hover:bg-sf-elevated hover:text-sf-text group-hover:opacity-100'
                            }`}
                          >
                            <CosmicIcon glyph="addReaction" size={12} />
                          </button>
                        ) : null}
                        {msgPermalink ? (
                          <button
                            type="button"
                            aria-label="在 Slack 中打开此条消息"
                            title="在 Slack 中跳到此条原文"
                            onClick={() => onOpenUrl(msgPermalink)}
                            className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 font-mono text-sf-muted transition hover:bg-sf-elevated hover:text-sf-text sf-tabular"
                          >
                            <span>{msg.time}</span>
                            <CosmicIcon glyph="externalLink" size={10.5} />
                          </button>
                        ) : (
                          <span className="font-mono text-sf-muted sf-tabular">{msg.time}</span>
                        )}
                        {msgReactOpen && onToggleReaction ? (
                          <div
                            role="group"
                            aria-label="单条消息快捷表情"
                            className="sf-popover absolute right-0 top-full z-30 mt-1 inline-flex items-center gap-0.5 rounded-lg border border-[var(--sf-border-strong)] p-0.5 shadow-sf-glass"
                          >
                            {quickMessageReactions.map((reaction) => (
                              <button
                                key={reaction.emoji}
                                type="button"
                                aria-label={`贴表情 :${reaction.emoji}:`}
                                title={`:${reaction.emoji}:`}
                                onClick={() => {
                                  setOpenMsgReactTs(null);
                                  onToggleReaction(todo, reaction.emoji, {
                                    targetTs: msg.ts,
                                    remove: false,
                                  });
                                }}
                                className="inline-flex h-6 w-6 items-center justify-center rounded-md transition hover:scale-110 hover:bg-sf-accent-soft"
                              >
                                <SlackEmojiVisual
                                  emoji={reaction.emoji}
                                  imageUrl={reaction.imageUrl}
                                  aliasOf={reaction.aliasOf}
                                  customEmojiMap={customEmojiMap}
                                  size="sm"
                                />
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </div>
                    <SlackBodyWithQuoteCards
                      api={api}
                      text={msg.text}
                      excludeChannelId={todo.channelId}
                      excludeMessageTs={msg.ts}
                      customEmojiMap={customEmojiMap}
                      onOpenExternalUrl={onOpenUrl}
                      onOpenSlackPermalink={onOpenSlackPermalink}
                      onOpenGitHubLink={onOpenGitHubLink}
                      className={
                        msg.isTarget || isArchivedInCluster
                          ? 'mt-1.5 text-[13px] text-sf-text'
                          : 'mt-1 text-xs'
                      }
                    />
                    <SlackAttachments
                      api={api}
                      todoId={todo.id}
                      files={msgFiles}
                      previewCacheRef={previewCacheRef}
                      permalink={todo.permalink}
                      onOpenUrl={onOpenUrl}
                      onOpenLightbox={handleOpenLightbox}
                    />
                    {renderReactionPills(
                      msgReactions,
                      msg.ts,
                      msg.isTarget ? '已添加的表情回应' : `消息 ${msg.senderName} 的表情回应`,
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    );
  };

  const permalink = todo.permalink;
  const showBottomTargetReactions =
    !contextExpanded ||
    contextState.status !== 'ready' ||
    !contextState.messages.some((msg) => msg.isTarget);

  return (
    <>
      {/* Flush Top Message Header */}
      <div className="shrink-0 border-b border-[var(--sf-border-subtle)] px-5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <SlackAvatar
              name={todo.senderName}
              avatarUrl={todo.senderAvatarUrl}
              sizeClass="h-7 w-7 text-[11px]"
              radiusClass="rounded-lg"
            />
            <span className="text-sm font-semibold text-sf-text truncate">{todo.senderName}</span>
            <StatusPill tone={selectedIsDm ? 'emerald' : 'amber'} indicator="none">
              {selectedIsDm ? '私信' : '@你'}
            </StatusPill>
            <span className="text-xs text-sf-muted truncate">
              {selectedIsDm ? '私信会话' : formatChannelDisplayName(todo.channelName)}
            </span>
            <span className="shrink-0 text-[11px] text-sf-muted sf-tabular">
              · {formatRelativeTime(todo.messageCreatedAt)}
            </span>
            {todo.editedAt ? (
              <span
                title={`已编辑 · ${formatRelativeTime(todo.editedAt)}`}
                className="shrink-0 rounded bg-sf-recessed px-1.5 py-0.5 text-[10px] text-sf-muted"
              >
                已编辑
              </span>
            ) : null}
            {todo.hasFiles ? (
              <span className="shrink-0 rounded bg-sf-recessed px-1.5 py-0.5 text-[10px] text-sf-muted">
                含附件
              </span>
            ) : null}
            {managedChannel ? (
              <span
                title={`自动化托管 · ${managedChannel.sourceName || managedChannel.reason}`}
                className="shrink-0 rounded-full border border-[var(--sf-border-strong)] bg-sf-accent-soft px-2 py-0.5 text-[10px] font-medium text-sf-text"
              >
                自动化托管
              </span>
            ) : null}
            {todo.status === 'snoozed' ? (
              <span className="shrink-0 text-[11px] text-sf-amber sf-tabular">
                · {formatSnoozeUntil(todo.snoozedUntil)}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <StatusPill tone={statusMeta.tone} indicator="dot">
              {statusMeta.label}
            </StatusPill>
            {onHandoffToIm ? (
              <div ref={handoffAnchorRef} className="relative">
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="agentIm"
                  loading={handoffBusy}
                  disabled={handoffBusy || !imConnected}
                  aria-haspopup="menu"
                  aria-expanded={handoffMenuOpen}
                  title={
                    imConnected
                      ? '一键转交该 Slack 消息及上下文到 Agent IM 协作跟进'
                      : '本地 Agent IM 引擎未连接，无法转交'
                  }
                  onClick={() => setHandoffMenuOpen((prev) => !prev)}
                >
                  转交 IM
                </SpacefoldButton>

                {handoffMenuOpen ? (
                  <div
                    role="menu"
                    aria-label="转交至 Agent IM"
                    className="sf-popover absolute right-0 top-full z-40 mt-1.5 w-[212px] rounded-xl border border-[var(--sf-border-strong)] p-1 shadow-sf-glass"
                  >
                    {HANDOFF_TARGET_OPTIONS.map((opt) => (
                      <button
                        key={opt.target}
                        type="button"
                        role="menuitem"
                        disabled={handoffBusy}
                        onClick={() => {
                          setHandoffMenuOpen(false);
                          void onHandoffToIm(todo, opt.target);
                        }}
                        className="flex w-full flex-col rounded-lg px-2.5 py-2 text-left transition hover:bg-sf-accent-soft disabled:opacity-50"
                      >
                        <span className="text-xs font-medium text-sf-text">{opt.label}</span>
                        <span className="mt-0.5 text-[10.5px] leading-snug text-sf-muted">
                          {opt.description}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
            {!selectedIsDm && onMuteChannel ? (
              <SpacefoldButton
                variant="ghost"
                size="xs"
                disabled={isChannelMuted}
                title={
                  isChannelMuted
                    ? `${formatChannelDisplayName(todo.channelName)} 已静音（可在设置解除）`
                    : `静音 ${formatChannelDisplayName(todo.channelName)}，不再接收该频道提醒`
                }
                onClick={() => onMuteChannel(todo.channelId, todo.channelName)}
              >
                {isChannelMuted ? '已静音' : '静音此频道'}
              </SpacefoldButton>
            ) : null}
            {todo.botId && onMuteBot ? (
              <SpacefoldButton
                variant="ghost"
                size="xs"
                disabled={isBotMuted}
                title={
                  isBotMuted
                    ? `Bot ${todo.botId} 已屏蔽（可在设置解除）`
                    : `屏蔽 Bot ${todo.senderName} (${todo.botId})`
                }
                onClick={() => onMuteBot(todo.botId!, todo.senderName)}
              >
                {isBotMuted ? '已屏蔽 Bot' : '屏蔽此 Bot'}
              </SpacefoldButton>
            ) : null}
            {permalink ? (
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="externalLink"
                onClick={() => onOpenUrl(permalink)}
              >
                在 Slack 打开
              </SpacefoldButton>
            ) : null}
          </div>
        </div>
      </div>

      {/* Full-Width Scrollable Message & On-Demand Context Body */}
      <div className="flex-1 min-h-0 overflow-y-auto px-5 pb-4">
        <div ref={messageBodyRef}>
          {todo.isDeleted ? (
            <div
              role="alert"
              className="mt-3 flex items-center gap-2 rounded-xl border border-sf-amber/25 bg-[var(--sf-amber-soft)] px-3 py-2 text-xs text-sf-amber"
            >
              <CosmicIcon glyph="warning" size={14} className="shrink-0" />
              <span className="font-medium">原消息已在 Slack 中撤回，无法继续回复</span>
              <span className="text-[11px] text-sf-muted">（仍可标记完成或忽略）</span>
            </div>
          ) : null}

          {renderInlineMessageAndContext()}

          {todo.replyText ? (
            <div className="mt-3 rounded-xl border border-sf-emerald/20 bg-[var(--sf-emerald-soft)] px-3 py-2 text-xs text-sf-text">
              <span className="font-medium text-sf-emerald">已发送回复：</span>
              <SlackMessageContent
                text={todo.replyText}
                customEmojiMap={customEmojiMap}
                onOpenUrl={onOpenUrl}
                className="mt-1 text-xs text-sf-text"
              />
            </div>
          ) : null}

          {/* Target message emoji reaction pills (merged from Slack reactions + local session actions) */}
          {showBottomTargetReactions ? renderReactionPills(mergedTargetReactions) : null}
        </div>
      </div>

      {/* Fullscreen Image Attachment Lightbox */}
      {lightboxImage ? (
        <SpacefoldModal
          title={lightboxImage.name}
          subtitle={formatFileSize(lightboxImage.size)}
          onClose={() => setLightboxImage(null)}
          maxWidthClass="max-w-4xl"
          footer={
            <SpacefoldButton
              variant="secondary"
              size="sm"
              onClick={() => setLightboxImage(null)}
            >
              关闭
            </SpacefoldButton>
          }
        >
          <div className="flex items-center justify-center rounded-xl bg-sf-recessed p-2">
            <img
              src={lightboxImage.dataUrl}
              alt={lightboxImage.name}
              className="max-h-[68vh] max-w-full rounded-lg object-contain"
            />
          </div>
        </SpacefoldModal>
      ) : null}
    </>
  );
});
