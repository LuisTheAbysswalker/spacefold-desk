import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import type {
  LocalImChat,
  LocalImFolder,
  LocalImManagedSlackChannel,
  LocalImSearchResultItem,
  LocalImStatus,
  LocalImTopic,
} from '../../../shared/local-im-types';
import type { SlackListenerState, SlackTodoItem } from '../../../shared/types';
import { CosmicIcon, EmptyErrorState, SpacefoldButton, SpacefoldOrb } from '../../components/ui';
import { formatRelativeTime } from '../../lib/bridge';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import { SlackAvatar } from '../slack/SlackAvatar';
import { SlackInlinePreview, formatSlackPlainPreview } from '../slack/slack-mrkdwn';
import {
  aggregateTodosByConversation,
  formatChannelDisplayName,
  isDirectMessage,
  type TodoConversationCluster,
} from '../slack/slack-ui-utils';
import { ImAvatar } from './ImAvatar';
import { formatImPlainPreview } from './im-markdown';
import {
  IM_FOLDERS,
  chatScopeKey,
  clampMenuPosition,
  formatImListTime,
  getTopicBadgeMeta,
  isChatMuted,
  isChatProtected,
  isForumDefaultExpanded,
  sortChatsTelegramStyle,
  sortTopicsTelegramStyle,
  type ImFolderCounts,
} from './im-ui-utils';

type ForumTopicFilter = 'open' | 'closed' | 'all';

export interface ImChatListSlackIntegration {
  readonly isSlackFolderActive: boolean;
  readonly isSlackPaneActive: boolean;
  readonly onSelectSlackFolder: () => void;
  readonly pendingCount: number;
  readonly pendingTodos: readonly SlackTodoItem[];
  readonly selectedTodoId: number | null;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly managedChannelMap: ReadonlyMap<string, LocalImManagedSlackChannel>;
  readonly listenerState: SlackListenerState;
  readonly syncing: boolean;
  readonly onSync: () => void;
  readonly onSelectTodo: (todoId: number) => void;
  readonly onOpenAllSlack: () => void;
  readonly renderSlackFolderBody: () => ReactElement;
}

export interface ImChatListProps {
  readonly title?: string;
  readonly slackIntegration?: ImChatListSlackIntegration;
  readonly activeFolder: LocalImFolder;
  readonly folderCounts: ImFolderCounts;
  readonly status: LocalImStatus | null;
  readonly chats: readonly LocalImChat[];
  readonly topicsByChatId: Readonly<Record<string, readonly LocalImTopic[]>>;
  readonly selectedChatId: string | null;
  readonly selectedTopicId: string | null;
  readonly forumExpandOverrides: Readonly<Record<string, boolean>>;
  readonly loadingChats: boolean;
  readonly loadingTopicsChatIds: ReadonlySet<string>;
  readonly markAllReadBusy?: boolean;
  readonly disconnected?: boolean;
  readonly localDraftTextByScope: Readonly<Record<string, string>>;
  readonly searchQuery: string;
  readonly ftsMode: boolean;
  readonly ftsLoading: boolean;
  readonly ftsResults: readonly LocalImSearchResultItem[];
  readonly ftsError: string | null;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onSelectFolder: (folder: LocalImFolder) => void;
  readonly onMarkAllRead: () => void | Promise<unknown>;
  readonly onMarkChatRead?: (chat: LocalImChat) => void | Promise<unknown>;
  readonly onMarkTopicRead?: (topic: LocalImTopic) => void | Promise<unknown>;
  readonly onOpenCreateModal: () => void;
  readonly onOpenSettings?: () => void;
  readonly onChangeSearchQuery: (query: string) => void;
  readonly onToggleFtsMode: (enabled: boolean) => void;
  readonly onSelectChat: (chatId: string) => void | Promise<void>;
  readonly onSelectTopic: (chatId: string, topicId: string) => void;
  readonly onToggleForumExpanded: (chatId: string) => void;
  readonly onSelectSearchResult: (item: LocalImSearchResultItem) => void | Promise<void>;
  readonly onOpenCreateTopic: (chat: LocalImChat) => void;
  readonly onTogglePinChat: (chat: LocalImChat) => void | Promise<void>;
  readonly onToggleMuteChat: (chat: LocalImChat) => void | Promise<void>;
  readonly onDeleteChat: (chat: LocalImChat) => void;
  readonly onTogglePinTopic: (topic: LocalImTopic) => void | Promise<void>;
  readonly onToggleCloseTopic: (topic: LocalImTopic) => void | Promise<void>;
}

function topicMatchesQuery(topic: LocalImTopic, queryLower: string): boolean {
  if (!queryLower) return true;
  return (
    topic.title.toLowerCase().includes(queryLower) ||
    (topic.lastMessagePreview ?? '').toLowerCase().includes(queryLower) ||
    (topic.meta?.subtitle ?? '').toLowerCase().includes(queryLower) ||
    (topic.meta?.repoName ?? '').toLowerCase().includes(queryLower) ||
    (topic.meta?.branchName ?? '').toLowerCase().includes(queryLower)
  );
}

function topicHasPendingApproval(topic: LocalImTopic): boolean {
  return topic.hasPendingApproval || (topic.pendingApprovalCount ?? 0) > 0;
}

function chatHasPendingApproval(chat: LocalImChat): boolean {
  return chat.hasPendingApproval || (chat.pendingApprovalCount ?? 0) > 0;
}

export const ImChatList = memo(function ImChatList({
  title = 'Agent IM',
  slackIntegration,
  activeFolder,
  folderCounts,
  status,
  chats,
  topicsByChatId,
  selectedChatId,
  selectedTopicId,
  forumExpandOverrides,
  loadingChats,
  loadingTopicsChatIds,
  markAllReadBusy = false,
  disconnected = false,
  localDraftTextByScope,
  searchQuery,
  ftsMode,
  ftsLoading,
  ftsResults,
  ftsError,
  searchInputRef,
  onSelectFolder,
  onMarkAllRead,
  onMarkChatRead,
  onMarkTopicRead,
  onOpenCreateModal,
  onOpenSettings,
  onChangeSearchQuery,
  onToggleFtsMode,
  onSelectChat,
  onSelectTopic,
  onToggleForumExpanded,
  onSelectSearchResult,
  onOpenCreateTopic,
  onTogglePinChat,
  onToggleMuteChat,
  onDeleteChat,
  onTogglePinTopic,
  onToggleCloseTopic,
}: ImChatListProps): ReactElement {
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [pendingApprovalOnly, setPendingApprovalOnly] = useState(false);
  const [slackTreeExpandOverride, setSlackTreeExpandOverride] = useState<boolean | null>(null);
  const [forumSubFilterByChatId, setForumSubFilterByChatId] = useState<
    Record<string, ForumTopicFilter>
  >({});

  const isSlackFolderActive = slackIntegration?.isSlackFolderActive === true;
  const isSlackPaneActive = slackIntegration?.isSlackPaneActive === true;
  const localQuery = ftsMode ? '' : searchQuery.trim().toLowerCase();
  const hasQuickInboxFilter = unreadOnly || pendingApprovalOnly;

  const filteredSlackPendingTodos = useMemo<readonly SlackTodoItem[]>(() => {
    if (!slackIntegration || activeFolder !== 'all' || isSlackFolderActive) {
      return [];
    }
    if (pendingApprovalOnly) {
      return [];
    }
    if (localQuery.length === 0) {
      return slackIntegration.pendingTodos;
    }
    return slackIntegration.pendingTodos.filter((item) => {
      if (item.senderName.toLowerCase().includes(localQuery)) return true;
      if (item.channelName.toLowerCase().includes(localQuery)) return true;
      if (item.displayText.toLowerCase().includes(localQuery)) return true;
      return formatSlackPlainPreview(item.displayText).toLowerCase().includes(localQuery);
    });
  }, [activeFolder, isSlackFolderActive, localQuery, pendingApprovalOnly, slackIntegration]);

  const filteredSlackPendingClusters = useMemo<readonly TodoConversationCluster[]>(
    () => aggregateTodosByConversation(filteredSlackPendingTodos),
    [filteredSlackPendingTodos],
  );

  const totalPendingSlackClusterCount = useMemo<number>(() => {
    if (!slackIntegration) return 0;
    if (slackIntegration.pendingTodos.length > 0) {
      return aggregateTodosByConversation(slackIntegration.pendingTodos).length;
    }
    return slackIntegration.pendingCount;
  }, [slackIntegration]);

  const showSlackTreeInAll =
    Boolean(slackIntegration) &&
    activeFolder === 'all' &&
    !isSlackFolderActive &&
    !pendingApprovalOnly &&
    (localQuery.length === 0 || filteredSlackPendingClusters.length > 0);

  const filteredChats = useMemo(() => {
    const byFolder =
      activeFolder === 'all' ? chats : chats.filter((chat) => chat.folder === activeFolder);

    const matching = byFolder.filter((chat) => {
      const childTopics = chat.kind === 'forum' ? (topicsByChatId[chat.id] ?? []) : [];

      if (unreadOnly) {
        const hasUnread =
          chat.unreadCount > 0 || childTopics.some((topic) => topic.unreadCount > 0);
        if (!hasUnread) return false;
      }

      if (pendingApprovalOnly) {
        const hasPending =
          chatHasPendingApproval(chat) || childTopics.some(topicHasPendingApproval);
        if (!hasPending) return false;
      }

      if (localQuery.length > 0) {
        const chatMatches =
          chat.title.toLowerCase().includes(localQuery) ||
          (chat.subtitle ?? '').toLowerCase().includes(localQuery) ||
          (chat.lastMessagePreview ?? '').toLowerCase().includes(localQuery);
        const childMatches = childTopics.some((t) => topicMatchesQuery(t, localQuery));
        if (!chatMatches && !childMatches) return false;
      }

      return true;
    });

    return sortChatsTelegramStyle(matching);
  }, [activeFolder, chats, localQuery, pendingApprovalOnly, topicsByChatId, unreadOnly]);

  const pinnedChats = useMemo(
    () => filteredChats.filter((chat) => chat.pinnedRank > 0),
    [filteredChats],
  );
  const regularChats = useMemo(
    () => filteredChats.filter((chat) => chat.pinnedRank <= 0),
    [filteredChats],
  );

  const handleClearFilters = useCallback((): void => {
    onChangeSearchQuery('');
    onToggleFtsMode(false);
    setUnreadOnly(false);
    setPendingApprovalOnly(false);
  }, [onChangeSearchQuery, onToggleFtsMode]);

  const handleClearSearch = useCallback((): void => {
    onChangeSearchQuery('');
    onToggleFtsMode(false);
  }, [onChangeSearchQuery, onToggleFtsMode]);

  const setForumSubFilter = useCallback((chatId: string, filter: ForumTopicFilter): void => {
    setForumSubFilterByChatId((prev) => (prev[chatId] === filter ? prev : { ...prev, [chatId]: filter }));
  }, []);

  const [rowMenu, setRowMenu] = useState<
    | { readonly kind: 'chat'; readonly chat: LocalImChat; readonly x: number; readonly y: number }
    | { readonly kind: 'topic'; readonly topic: LocalImTopic; readonly x: number; readonly y: number }
    | null
  >(null);
  const rowMenuRef = useRef<HTMLDivElement | null>(null);

  const closeRowMenu = useCallback((): void => {
    setRowMenu(null);
  }, []);

  useDismissableLayer({
    open: rowMenu !== null,
    containerRef: rowMenuRef,
    onDismiss: closeRowMenu,
  });

  const openChatRowMenu = useCallback(
    (chat: LocalImChat, event: ReactMouseEvent<HTMLElement>): void => {
      event.preventDefault();
      const pos = clampMenuPosition(event.clientX, event.clientY, 176, 176);
      setRowMenu({ kind: 'chat', chat, x: pos.x, y: pos.y });
    },
    [],
  );

  const openTopicRowMenu = useCallback(
    (topic: LocalImTopic, event: ReactMouseEvent<HTMLElement>): void => {
      event.preventDefault();
      const pos = clampMenuPosition(event.clientX, event.clientY, 176, 142);
      setRowMenu({ kind: 'topic', topic, x: pos.x, y: pos.y });
    },
    [],
  );

  const renderTopicRow = (forum: LocalImChat, topic: LocalImTopic): ReactElement => {
    const active = !isSlackPaneActive && selectedChatId === forum.id && selectedTopicId === topic.id;
    const scope = chatScopeKey(forum.id, topic.id);
    const draftText = (localDraftTextByScope[scope] ?? topic.draftText ?? '').trim();
    const preview =
      topic.meta?.subtitle || formatImPlainPreview(topic.lastMessagePreview ?? '') || '暂无消息';
    const timeText = formatImListTime(topic.lastMessageAt ?? topic.updatedAt);
    const badgeMeta = getTopicBadgeMeta(topic.badgeState);
    const pendingApproval = topicHasPendingApproval(topic);
    const pendingCount = topic.pendingApprovalCount ?? (topic.hasPendingApproval ? 1 : 0);

    const statusDotClass = topic.isRunning
      ? 'bg-sf-emerald'
      : pendingApproval
        ? 'bg-sf-amber'
        : badgeMeta
          ? badgeMeta.dotClass
          : topic.status === 'closed'
            ? 'bg-sf-muted/60'
            : 'bg-sf-text/45';

    // Avoid duplicating "待审批" pill when badgeState is already awaiting_approval
    const showBadgePill =
      badgeMeta !== null &&
      !(badgeMeta.label === '待审批' && pendingApproval);

    return (
      <button
        key={topic.id}
        type="button"
        aria-current={active ? 'true' : undefined}
        onClick={() => onSelectTopic(forum.id, topic.id)}
        onContextMenu={(e) => openTopicRowMenu(topic, e)}
        className={`group relative flex w-full cursor-pointer items-start gap-2 rounded-lg border px-2 py-1.5 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sf-accent/40 ${
          active
            ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
            : 'border-transparent hover:bg-sf-recessed text-sf-text'
        } ${topic.status === 'closed' ? 'opacity-70' : ''}`}
      >
        {active ? (
          <span
            aria-hidden="true"
            className="absolute left-0.5 top-1/2 h-4 w-[2px] -translate-y-1/2 rounded-full bg-sf-accent"
          />
        ) : null}

        {/* Status dot */}
        <span className="relative mt-[5px] flex h-2 w-2 shrink-0 items-center justify-center">
          {topic.isRunning ? (
            <span className="absolute inline-flex h-2 w-2 animate-ping motion-reduce:animate-none rounded-full bg-sf-emerald opacity-60" />
          ) : null}
          <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${statusDotClass}`} />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1.5">
            <span
              title={topic.title}
              className={`min-w-0 flex-1 truncate text-[12px] tracking-tight ${
                active || topic.unreadCount > 0 ? 'font-semibold text-sf-text' : 'font-medium text-sf-text/90'
              }`}
            >
              {topic.title}
            </span>
            <span className="shrink-0 text-[10px] text-sf-muted sf-tabular">{timeText}</span>
          </div>

          <div className="mt-0.5 flex items-center justify-between gap-1.5">
            {draftText.length > 0 ? (
              <p className="min-w-0 flex-1 truncate text-[11px] leading-snug text-sf-muted">
                <span className="mr-1 font-medium text-sf-amber">[草稿]</span>
                {draftText}
              </p>
            ) : (
              <p className="min-w-0 flex-1 truncate text-[11px] leading-snug text-sf-muted">
                {preview}
              </p>
            )}

            <div className="flex shrink-0 items-center gap-1">
              {pendingApproval ? (
                <span className="rounded-full bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[9px] font-semibold leading-none text-sf-amber sf-tabular">
                  {pendingCount > 1 ? `待审批 ${pendingCount}` : '待审批'}
                </span>
              ) : null}
              {showBadgePill ? (
                <span
                  className={`shrink-0 rounded border px-1 py-[1px] text-[9px] font-medium leading-none ${badgeMeta.pillClass}`}
                >
                  {badgeMeta.label}
                </span>
              ) : topic.status === 'closed' && !badgeMeta ? (
                <span className="shrink-0 rounded border border-[var(--sf-border-subtle)] bg-sf-recessed px-1 py-[1px] text-[9px] font-medium leading-none text-sf-muted">
                  已归档
                </span>
              ) : null}
              {topic.unreadCount > 0 ? (
                <span className="flex h-4 min-w-[15px] items-center justify-center rounded-full bg-sf-accent px-1 text-[9.5px] font-semibold leading-none text-sf-on-accent sf-tabular">
                  {topic.unreadCount > 99 ? '99+' : topic.unreadCount}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      </button>
    );
  };

  const renderForumTree = (chat: LocalImChat): ReactElement => {
    const rawTopics = topicsByChatId[chat.id];
    const topicsLoaded = rawTopics !== undefined;
    const allTopics = rawTopics ?? [];
    const loadingThisForum = loadingTopicsChatIds.has(chat.id);
    const muted = isChatMuted(chat);
    const hasPending = chatHasPendingApproval(chat);
    const pendingCount = chat.pendingApprovalCount ?? (chat.hasPendingApproval ? 1 : 0);

    const openTopics = allTopics.filter((t) => t.status === 'open');
    const closedTopics = allTopics.filter((t) => t.status === 'closed');
    const openCount = topicsLoaded ? openTopics.length : (chat.openTopicCount ?? 0);
    const closedCount = topicsLoaded
      ? closedTopics.length
      : Math.max(0, (chat.topicCount ?? openCount) - openCount);
    const totalCount = topicsLoaded ? allTopics.length : (chat.topicCount ?? openCount);

    const override = forumExpandOverrides[chat.id];
    const autoExpanded = isForumDefaultExpanded(chat, rawTopics, selectedChatId);
    const forceExpandForFilter =
      (hasQuickInboxFilter || localQuery.length > 0) && allTopics.length > 0;
    const isExpanded = override !== undefined ? override : autoExpanded || forceExpandForFilter;

    // Determine effective sub-filter: when open===0 && closed>0 and user hasn't explicitly chosen,
    // default smartly to 'closed' so archived threads are directly discoverable; when inbox filters
    // or local search are active, show 'all' matching threads regardless of archive status.
    const explicitSubFilter = forumSubFilterByChatId[chat.id];
    const activeSubFilter: ForumTopicFilter =
      hasQuickInboxFilter || localQuery.length > 0
        ? 'all'
        : explicitSubFilter ?? (openCount === 0 && closedCount > 0 ? 'closed' : 'open');

    const visibleTopics = sortTopicsTelegramStyle(
      allTopics.filter((topic) => {
        if (activeSubFilter === 'open' && topic.status !== 'open') return false;
        if (activeSubFilter === 'closed' && topic.status !== 'closed') return false;
        if (unreadOnly && topic.unreadCount <= 0) return false;
        if (pendingApprovalOnly && !topicHasPendingApproval(topic)) return false;
        if (localQuery.length > 0 && !chat.title.toLowerCase().includes(localQuery)) {
          if (!topicMatchesQuery(topic, localQuery)) return false;
        }
        return true;
      }),
    );

    const forumHasActiveChild =
      !isSlackPaneActive && selectedChatId === chat.id && selectedTopicId !== null;
    const preview = formatImPlainPreview(chat.lastMessagePreview ?? '') || chat.subtitle || '';

    return (
      <div key={chat.id} className="space-y-0.5">
        {/* Forum Parent Row (Flex wrapper avoids nested <button>) */}
        <div
          onContextMenu={(e) => openChatRowMenu(chat, e)}
          className={`group relative flex w-full items-center gap-1 rounded-xl border pr-1.5 transition-all duration-150 ${
            !isSlackPaneActive && selectedChatId === chat.id && !selectedTopicId
              ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
              : forumHasActiveChild
                ? 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text'
                : 'border-transparent hover:bg-sf-recessed text-sf-text'
          }`}
        >
          <button
            type="button"
            aria-expanded={isExpanded}
            onClick={() => onToggleForumExpanded(chat.id)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2.5 pl-2.5 pr-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sf-accent/40 rounded-xl"
          >
            <ImAvatar
              chat={chat}
              size="md"
              isRunning={chat.isRunning}
              hasPendingApproval={hasPending}
            />

            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[12.5px] font-semibold tracking-tight text-sf-text">
                    {chat.title}
                  </span>
                  <span className="shrink-0 rounded bg-sf-recessed px-1.5 py-0.5 text-[9.5px] font-medium text-sf-muted sf-tabular">
                    {openCount > 0 ? `${openCount} 进行中` : `${totalCount} 专题`}
                  </span>
                  {muted ? (
                    <span title="已静音" className="shrink-0 text-sf-muted">
                      <CosmicIcon glyph="snoozeClock" size={11} />
                    </span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {hasPending ? (
                    <span className="rounded-full bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[9.5px] font-semibold leading-none text-sf-amber sf-tabular">
                      {pendingCount > 1 ? `待审批 ${pendingCount}` : '待审批'}
                    </span>
                  ) : null}
                  {chat.unreadCount > 0 ? (
                    <span
                      className={`flex h-4 min-w-[16px] items-center justify-center rounded-full px-1.5 text-[10px] font-semibold leading-none sf-tabular ${
                        muted
                          ? 'bg-sf-recessed text-sf-muted border border-[var(--sf-border)]'
                          : 'bg-sf-accent text-sf-on-accent'
                      }`}
                    >
                      {chat.unreadCount > 99 ? '99+' : chat.unreadCount}
                    </span>
                  ) : null}
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className={`shrink-0 text-sf-muted transition-transform duration-150 ${
                      isExpanded ? 'rotate-90 text-sf-text' : ''
                    }`}
                  >
                    <path d="M6 3.5 10.5 8 6 12.5" />
                  </svg>
                </div>
              </div>
              {!isExpanded && preview ? (
                <p className="mt-1 truncate text-[12px] leading-snug text-sf-muted">{preview}</p>
              ) : null}
            </div>
          </button>

          {/* Hover quick mark-forum-read action (only when forum has unread items) */}
          {chat.unreadCount > 0 && onMarkChatRead ? (
            <button
              type="button"
              disabled={disconnected || markAllReadBusy}
              onClick={(e) => {
                e.stopPropagation();
                void onMarkChatRead(chat);
              }}
              title={`将「${chat.title}」全部标为已读`}
              aria-label={`将 ${chat.title} 全部标为已读`}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-sf-muted opacity-0 transition hover:bg-sf-elevated hover:text-sf-text group-hover:opacity-100 focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-35"
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M1.75 8.5 5 11.75 11 5.25" />
                <path d="M6.75 11.75 8 13l6.25-6.75" />
              </svg>
            </button>
          ) : null}

          {/* Quick + create topic action */}
          <button
            type="button"
            disabled={disconnected}
            onClick={() => onOpenCreateTopic(chat)}
            title={`在「${chat.title}」新建专题`}
            aria-label={`在 ${chat.title} 新建专题`}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-sf-muted opacity-75 transition hover:bg-sf-elevated hover:text-sf-text hover:opacity-100 disabled:pointer-events-none disabled:opacity-35"
          >
            <CosmicIcon glyph="plus" size={12} />
          </button>
        </div>

        {/* Inline Indented Child Threads Container — vertical guide centered under 40px parent avatar */}
        {isExpanded ? (
          <div
            aria-label={`${chat.title} 专题列表`}
            className="ml-[30px] space-y-1 border-l border-[var(--sf-border-subtle)] pl-3 pt-1 pb-1.5"
          >
            {/* Compact Sub-bar: 进行中 / 已归档 / 全部 + Quick Create */}
            {!hasQuickInboxFilter && localQuery.length === 0 ? (
              <div className="flex items-center justify-between gap-1 px-0.5 pb-0.5">
                <div className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed p-0.5">
                  {(
                    [
                      { id: 'open', label: '进行中', count: openCount },
                      { id: 'closed', label: '已归档', count: closedCount },
                      { id: 'all', label: '全部', count: totalCount },
                    ] as const
                  ).map((tab) => {
                    const selected = activeSubFilter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setForumSubFilter(chat.id, tab.id)}
                        className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors sf-tabular ${
                          selected
                            ? 'bg-sf-elevated text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]'
                            : 'text-sf-muted hover:text-sf-text'
                        }`}
                      >
                        {tab.label}
                        {tab.count > 0 ? ` ${tab.count}` : ''}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  disabled={disconnected}
                  onClick={() => onOpenCreateTopic(chat)}
                  title={`在「${chat.title}」新建专题`}
                  className="inline-flex h-5 items-center gap-0.5 rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 text-[10px] font-medium text-sf-muted transition hover:border-[var(--sf-border-strong)] hover:text-sf-text disabled:pointer-events-none disabled:opacity-40"
                >
                  <CosmicIcon glyph="plus" size={10} />
                  <span>新建</span>
                </button>
              </div>
            ) : null}

            {/* Child Thread Rows / Loading / Smart Empty Hint */}
            {loadingThisForum && allTopics.length === 0 ? (
              <div className="space-y-1.5 py-0.5">
                {[0, 1].map((idx) => (
                  <div
                    key={idx}
                    className="h-10 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed"
                  />
                ))}
              </div>
            ) : visibleTopics.length === 0 ? (
              activeSubFilter === 'open' && closedCount > 0 ? (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed px-2.5 py-1.5 text-[11px] text-sf-muted">
                  <span>暂无进行中专题</span>
                  <button
                    type="button"
                    onClick={() => setForumSubFilter(chat.id, 'closed')}
                    className="shrink-0 font-medium text-sf-text underline decoration-sf-muted/60 underline-offset-2 hover:decoration-sf-text"
                  >
                    查看已归档 ({closedCount})
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed px-2.5 py-1.5 text-[11px] text-sf-muted">
                  <span>
                    {activeSubFilter === 'closed'
                      ? '暂无已归档专题'
                      : hasQuickInboxFilter
                        ? '无符合筛选条件的专题'
                        : '暂无专题'}
                  </span>
                  {!hasQuickInboxFilter && activeSubFilter !== 'closed' ? (
                    <button
                      type="button"
                      disabled={disconnected}
                      onClick={() => onOpenCreateTopic(chat)}
                      className="shrink-0 font-medium text-sf-text hover:underline disabled:opacity-40"
                    >
                      + 新建专题
                    </button>
                  ) : null}
                </div>
              )
            ) : (
              visibleTopics.map((topic) => renderTopicRow(chat, topic))
            )}
          </div>
        ) : null}
      </div>
    );
  };

  const renderChatRow = (chat: LocalImChat): ReactElement => {
    if (chat.kind === 'forum') {
      return renderForumTree(chat);
    }

    const selected = !isSlackPaneActive && selectedChatId === chat.id && selectedTopicId === null;
    const muted = isChatMuted(chat);
    const scope = chatScopeKey(chat.id, null);
    const draftText = (localDraftTextByScope[scope] ?? chat.draftText ?? '').trim();
    const preview = formatImPlainPreview(chat.lastMessagePreview ?? '') || chat.subtitle || '暂无消息';
    const timeText = formatImListTime(chat.lastMessageAt ?? chat.updatedAt);
    const hasPending = chatHasPendingApproval(chat);
    const pendingCount = chat.pendingApprovalCount ?? (chat.hasPendingApproval ? 1 : 0);

    return (
      <button
        key={chat.id}
        type="button"
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelectChat(chat.id)}
        onContextMenu={(e) => openChatRowMenu(chat, e)}
        className={`group relative flex w-full cursor-pointer items-center gap-3 rounded-xl border px-2.5 py-2.5 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sf-accent/40 ${
          selected
            ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
            : 'border-transparent hover:bg-sf-recessed text-sf-text'
        }`}
      >
        {selected ? (
          <span
            aria-hidden="true"
            className="absolute left-0.5 top-1/2 h-5 w-[2.5px] -translate-y-1/2 rounded-full bg-sf-accent"
          />
        ) : null}
        <ImAvatar
          chat={chat}
          size="md"
          isRunning={chat.isRunning}
          hasPendingApproval={hasPending}
        />

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[12.5px] font-semibold tracking-tight text-sf-text">
                {chat.title}
              </span>
              {chat.kind === 'channel' ? (
                <span className="shrink-0 rounded border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 text-[9.5px] font-medium text-sf-muted">
                  频道
                </span>
              ) : null}
              {muted ? (
                <span title="已静音" className="shrink-0 text-sf-muted">
                  <CosmicIcon glyph="snoozeClock" size={11} />
                </span>
              ) : null}
            </div>
            <span className="shrink-0 text-[10.5px] text-sf-muted sf-tabular">{timeText}</span>
          </div>

          <div className="mt-1 flex items-center justify-between gap-2">
            {draftText.length > 0 ? (
              <p className="min-w-0 flex-1 truncate text-[12px] leading-snug text-sf-muted">
                <span className="mr-1 font-medium text-sf-amber">[草稿]</span>
                {draftText}
              </p>
            ) : (
              <p className="min-w-0 flex-1 truncate text-[12px] leading-snug text-sf-muted">
                {preview}
              </p>
            )}

            <div className="flex shrink-0 items-center gap-1">
              {hasPending ? (
                <span className="rounded-full bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[9.5px] font-semibold leading-none text-sf-amber sf-tabular">
                  {pendingCount > 1 ? `待审批 ${pendingCount}` : '待审批'}
                </span>
              ) : null}
              {chat.unreadCount > 0 ? (
                <span
                  className={`flex h-4 min-w-[16px] items-center justify-center rounded-full px-1.5 text-[10px] font-semibold leading-none sf-tabular ${
                    muted
                      ? 'bg-sf-recessed text-sf-muted border border-[var(--sf-border)]'
                      : 'bg-sf-accent text-sf-on-accent'
                  }`}
                >
                  {chat.unreadCount > 99 ? '99+' : chat.unreadCount}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      </button>
    );
  };

  const connected = status?.connected === true;
  const activeRunsCount = status?.activeRunsCount ?? 0;

  const renderSlackTreeGroup = (): ReactElement | null => {
    if (!slackIntegration || !showSlackTreeInAll) {
      return null;
    }
    // Keep Slack 待办 collapsed by default in `全部` so PR/thread updates stay calm;
    // auto-expand only when the user is actively filtering with a search query.
    const autoExpanded = localQuery.length > 0;
    const isExpanded =
      slackTreeExpandOverride !== null ? slackTreeExpandOverride : autoExpanded;

    const pendingTotalMessages = slackIntegration.pendingTodos.length;
    const badgeCount = totalPendingSlackClusterCount;

    const listenerDotClass =
      slackIntegration.listenerState.status === 'connected'
        ? 'bg-sf-emerald'
        : slackIntegration.listenerState.status === 'error'
          ? 'bg-sf-crimson'
          : slackIntegration.listenerState.status === 'unconfigured'
            ? 'bg-sf-muted/60'
            : 'bg-sf-amber';

    return (
      <div
        data-testid="unified-slack-tree-group"
        aria-label="Slack 待办分组"
        className="space-y-0.5 pt-1"
      >
        <div
          className={`group relative flex w-full items-center gap-1 rounded-xl border pr-1.5 transition-all duration-150 ${
            slackIntegration.isSlackPaneActive
              ? 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text'
              : 'border-transparent hover:bg-sf-recessed text-sf-text'
          }`}
        >
          <button
            type="button"
            aria-expanded={isExpanded}
            onClick={() => setSlackTreeExpandOverride(!isExpanded)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2.5 pl-2.5 pr-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sf-accent/40 rounded-xl"
          >
            <div className="relative shrink-0">
              <ImAvatar glyphOverride="slack" size="md" />
              <span
                aria-hidden="true"
                className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-sf-bg ${listenerDotClass}`}
              />
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-1.5">
                <span className="truncate text-[12.5px] font-semibold tracking-tight text-sf-text">
                  Slack 待办
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  {badgeCount > 0 ? (
                    <span className="flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--sf-amber-soft)] px-1.5 text-[10px] font-semibold leading-none text-sf-amber sf-tabular">
                      {badgeCount > 99 ? '99+' : badgeCount}
                    </span>
                  ) : (
                    <span className="rounded bg-sf-recessed px-1.5 py-0.5 text-[9.5px] font-medium text-sf-muted">
                      已清空
                    </span>
                  )}
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className={`shrink-0 text-sf-muted transition-transform duration-150 ${
                      isExpanded ? 'rotate-90 text-sf-text' : ''
                    }`}
                  >
                    <path d="M6 3.5 10.5 8 6 12.5" />
                  </svg>
                </div>
              </div>
              {!isExpanded ? (
                <p className="mt-1 truncate text-[12px] leading-snug text-sf-muted">
                  {badgeCount > 0
                    ? pendingTotalMessages > badgeCount
                      ? `${badgeCount} 个待处理会话（共 ${pendingTotalMessages} 条）`
                      : `${badgeCount} 个待处理会话 · 点击展开`
                    : '暂无待处理 Slack 待办'}
                </p>
              ) : null}
            </div>
          </button>

          <button
            type="button"
            disabled={slackIntegration.syncing}
            onClick={slackIntegration.onSync}
            title="同步 Slack 待办"
            aria-label="同步 Slack 待办"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-sf-muted opacity-80 transition hover:bg-sf-elevated hover:text-sf-text hover:opacity-100 disabled:pointer-events-none disabled:opacity-45"
          >
            {slackIntegration.syncing ? (
              <SpacefoldOrb size={12} />
            ) : (
              <CosmicIcon glyph="orbitalSync" size={12} />
            )}
          </button>
        </div>

        {isExpanded ? (
          <div
            aria-label="Slack 待办子列表"
            className="ml-[30px] space-y-1 border-l border-[var(--sf-border-subtle)] pl-3 pt-1 pb-1.5"
          >
            {filteredSlackPendingClusters.length === 0 ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed px-2.5 py-1.5 text-[11px] text-sf-muted">
                <span>
                  {localQuery.length > 0 ? '无匹配 Slack 待办' : '暂无待处理 Slack 待办'}
                </span>
                <button
                  type="button"
                  onClick={slackIntegration.onOpenAllSlack}
                  className="shrink-0 font-medium text-sf-text underline decoration-sf-muted/60 underline-offset-2 hover:decoration-sf-text"
                >
                  查看全部
                </button>
              </div>
            ) : (
              filteredSlackPendingClusters.map((cluster) => {
                const item = cluster.representative;
                const active =
                  slackIntegration.isSlackPaneActive &&
                  slackIntegration.selectedTodoId !== null &&
                  cluster.items.some((entry) => entry.id === slackIntegration.selectedTodoId);
                const dm = cluster.isDm;
                const managed = slackIntegration.managedChannelMap.get(item.channelId);
                const rowTitle =
                  !dm && cluster.participantNames.length > 1
                    ? `${cluster.participantNames[0]} 等 ${cluster.participantNames.length} 人`
                    : item.senderName;
                return (
                  <button
                    key={cluster.key}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    data-unified-slack-todo-id={item.id}
                    data-unified-slack-cluster-key={cluster.key}
                    onClick={() => slackIntegration.onSelectTodo(item.id)}
                    className={`group relative flex w-full cursor-pointer items-start gap-2 rounded-lg border px-2 py-1.5 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sf-accent/40 ${
                      active
                        ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                        : 'border-transparent hover:bg-sf-recessed text-sf-text'
                    }`}
                  >
                    {active ? (
                      <span
                        aria-hidden="true"
                        className="absolute left-0.5 top-1/2 h-4 w-[2px] -translate-y-1/2 rounded-full bg-sf-amber"
                      />
                    ) : null}

                    <SlackAvatar
                      name={item.senderName}
                      avatarUrl={item.senderAvatarUrl}
                      sizeClass="mt-0.5 h-5 w-5 text-[9.5px]"
                      radiusClass="rounded-md"
                    />

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1">
                          <span
                            className={`truncate text-[12px] tracking-tight ${
                              active ? 'font-semibold text-sf-text' : 'font-medium text-sf-text/90'
                            }`}
                          >
                            {rowTitle}
                          </span>
                          {cluster.items.length > 1 ? (
                            <span
                              data-testid="unified-slack-cluster-count"
                              className="shrink-0 rounded-full border border-[var(--sf-border)] bg-sf-elevated px-1 py-[1px] text-[9px] font-semibold leading-none text-sf-text/85 sf-tabular"
                            >
                              ×{cluster.items.length}
                            </span>
                          ) : null}
                          <span className="truncate text-[10px] text-sf-muted">
                            {dm ? '私信' : formatChannelDisplayName(item.channelName)}
                          </span>
                          {managed ? (
                            <span
                              title={`自动化托管 · ${managed.sourceName || managed.reason}`}
                              className="shrink-0 rounded border border-[var(--sf-border)] bg-sf-elevated px-1 py-[1px] text-[8.5px] font-medium leading-none text-sf-muted"
                            >
                              托管
                            </span>
                          ) : null}
                        </div>
                        <span className="shrink-0 text-[10px] text-sf-muted sf-tabular">
                          {formatRelativeTime(item.messageCreatedAt)}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-[11px] leading-snug text-sf-muted">
                        <SlackInlinePreview
                          text={item.displayText}
                          customEmojiMap={slackIntegration.customEmojiMap}
                        />
                      </p>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        ) : null}
      </div>
    );
  };

  const folderTabItems: ReadonlyArray<{
    readonly id: LocalImFolder | 'slack';
    readonly label: string;
    readonly description: string;
    readonly badge: number;
    readonly emphasizeAmber: boolean;
  }> = slackIntegration
    ? [
        {
          id: 'all',
          label: '全部',
          description: '全部 Agent IM 会话与 Slack 待办',
          badge: folderCounts.all + slackIntegration.pendingCount,
          emphasizeAmber: folderCounts.approvalByFolder.all || slackIntegration.pendingCount > 0,
        },
        {
          id: 'chats',
          label: '对话',
          description: '独立助手私聊对话',
          badge: folderCounts.chats,
          emphasizeAmber: folderCounts.approvalByFolder.chats,
        },
        {
          id: 'topics',
          label: '专题',
          description: '多专题 Forum 群组',
          badge: folderCounts.topics,
          emphasizeAmber: folderCounts.approvalByFolder.topics,
        },
        {
          id: 'slack',
          label: 'Slack',
          description: 'Slack 待办收件箱',
          badge: slackIntegration.pendingCount,
          emphasizeAmber: slackIntegration.pendingCount > 0,
        },
        {
          id: 'channels',
          label: '推送',
          description: '早报、告警、定时与情报推送',
          badge: folderCounts.channels,
          emphasizeAmber: folderCounts.approvalByFolder.channels,
        },
      ]
    : IM_FOLDERS.map((folder) => ({
        id: folder.id,
        label: folder.label,
        description: folder.description,
        badge: folderCounts[folder.id],
        emphasizeAmber: folderCounts.approvalByFolder[folder.id],
      }));

  return (
    <section
      aria-label="会话列表"
      className="flex w-[312px] shrink-0 flex-col border-r border-[var(--sf-border)] bg-[var(--sf-hud-sheet)] overflow-hidden"
    >
      {/* Top Header + Search Bar + Horizontal Folder Tabs + Inbox Quick Filters */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--sf-border-subtle)] px-3 py-3">
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-sf-text">
              {title}
            </h2>
            {!isSlackFolderActive ? (
              <span className="rounded-full border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium text-sf-muted sf-tabular">
                {filteredChats.length + (showSlackTreeInAll ? filteredSlackPendingTodos.length : 0)}
              </span>
            ) : null}
            {activeRunsCount > 0 ? (
              <span className="rounded-full border border-sf-emerald/25 bg-[var(--sf-emerald-soft)] px-1.5 py-0.5 text-[10px] font-medium text-sf-emerald sf-tabular">
                {activeRunsCount} 运行中
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {!isSlackFolderActive && folderCounts.all > 0 ? (
              <button
                type="button"
                disabled={markAllReadBusy || disconnected}
                onClick={() => void onMarkAllRead()}
                title="将所有未读会话与专题标记为已读"
                className="inline-flex h-7 items-center rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2 text-[11px] font-medium text-sf-muted transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft hover:text-sf-text disabled:pointer-events-none disabled:opacity-45"
              >
                {markAllReadBusy ? '处理中…' : '全部已读'}
              </button>
            ) : null}
            {onOpenSettings ? (
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="astrolabe"
                aria-label="配置 Agent IM 引擎连接"
                title="Agent IM 引擎设置"
                onClick={onOpenSettings}
              />
            ) : null}
            <button
              type="button"
              onClick={onOpenCreateModal}
              disabled={!connected}
              title="新建助手对话或专题群组"
              aria-label="新建助手对话或专题群组"
              className="sf-btn-primary flex h-7 w-7 items-center justify-center rounded-lg transition-transform duration-150 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-45"
            >
              <CosmicIcon glyph="plus" size={14} />
            </button>
          </div>
        </div>

        {/* Search input with local / FTS5 mode switch (hidden in dedicated Slack filter tab) */}
        {!isSlackFolderActive ? (
          <div className="relative flex items-center">
            <CosmicIcon
              glyph="search"
              size={13}
              className="pointer-events-none absolute left-2.5 text-sf-muted"
            />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={(e) => onChangeSearchQuery(e.target.value)}
              placeholder={
                ftsMode
                  ? '全文检索消息 (FTS5)…'
                  : slackIntegration
                    ? '搜索会话、专题或 Slack (⌘F)'
                    : '搜索会话或专题 (⌘F)'
              }
              aria-label="搜索会话或消息"
              className="sf-input h-8 w-full rounded-xl pl-8 pr-16 text-xs"
            />
            <div className="absolute right-1.5 flex items-center gap-1">
              {searchQuery.length > 0 ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={handleClearSearch}
                  className="rounded p-0.5 text-sf-muted hover:text-sf-text"
                >
                  <CosmicIcon glyph="closeX" size={11} />
                </button>
              ) : null}
              <button
                type="button"
                aria-pressed={ftsMode}
                title={ftsMode ? '当前：全文消息搜索 (FTS5)，点击切回本地筛选' : '点击启用 FTS5 全文消息搜索'}
                onClick={() => onToggleFtsMode(!ftsMode)}
                className={`rounded-md border px-1.5 py-0.5 text-[9.5px] font-medium transition-colors ${
                  ftsMode
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                    : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                }`}
              >
                全文
              </button>
            </div>
          </div>
        ) : null}

        {/* Horizontal Folder Tabs */}
        <div
          role="tablist"
          aria-label={slackIntegration ? '消息中心分组' : 'Agent IM 会话分组'}
          className={`grid gap-0.5 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-0.5 select-none ${
            slackIntegration ? 'grid-cols-5' : 'grid-cols-4'
          }`}
        >
          {folderTabItems.map((folder) => {
            const active =
              folder.id === 'slack'
                ? isSlackFolderActive
                : !isSlackFolderActive && activeFolder === folder.id;
            const badge = folder.badge;
            const hasApproval = folder.emphasizeAmber;
            return (
              <button
                key={folder.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={folder.description}
                onClick={() => {
                  if (folder.id === 'slack') {
                    slackIntegration?.onSelectSlackFolder();
                  } else {
                    onSelectFolder(folder.id);
                  }
                }}
                className={`relative flex h-7 min-w-0 items-center justify-center gap-0.5 rounded-[9px] border font-medium transition-all duration-150 ${
                  slackIntegration ? 'px-0.5 text-[10.5px]' : 'px-1 text-[11px]'
                } ${
                  active
                    ? 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                    : 'border-transparent text-sf-muted hover:text-sf-text'
                }`}
              >
                <span className="truncate">{folder.label}</span>
                {badge > 0 || (folder.id !== 'slack' && hasApproval) ? (
                  <span
                    className={`shrink-0 inline-flex h-3.5 min-w-[14px] items-center justify-center rounded-full px-1 text-[9px] font-semibold leading-none sf-tabular ${
                      hasApproval
                        ? 'bg-sf-amber text-sf-on-accent'
                        : active
                          ? 'bg-sf-accent text-sf-on-accent'
                          : 'bg-sf-elevated text-sf-muted border border-[var(--sf-border)]'
                    }`}
                  >
                    {badge > 99 ? '99+' : badge > 0 ? badge : '!'}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* Quick Inbox Filter Toggles: 未读 / 待审批 */}
        {!isSlackFolderActive ? (
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-pressed={unreadOnly}
                onClick={() => setUnreadOnly((prev) => !prev)}
                className={`inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium transition-colors ${
                  unreadOnly
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                    : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
                }`}
              >
                <span>未读</span>
                {folderCounts.all > 0 ? (
                  <span
                    className={`text-[9.5px] font-semibold leading-none sf-tabular ${
                      unreadOnly ? 'text-sf-on-accent opacity-85' : 'text-sf-text'
                    }`}
                  >
                    {folderCounts.all > 99 ? '99+' : folderCounts.all}
                  </span>
                ) : null}
              </button>

              <button
                type="button"
                aria-pressed={pendingApprovalOnly}
                onClick={() => setPendingApprovalOnly((prev) => !prev)}
                className={`inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium transition-colors ${
                  pendingApprovalOnly
                    ? 'border-sf-amber/50 bg-[var(--sf-amber-soft)] text-sf-amber'
                    : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
                }`}
              >
                {folderCounts.pendingApprovalTotal > 0 ? (
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-sf-amber" />
                ) : null}
                <span>待审批</span>
                {folderCounts.pendingApprovalTotal > 0 ? (
                  <span className="text-[9.5px] font-semibold leading-none text-sf-amber sf-tabular">
                    {folderCounts.pendingApprovalTotal > 99 ? '99+' : folderCounts.pendingApprovalTotal}
                  </span>
                ) : null}
              </button>
            </div>

            {hasQuickInboxFilter ? (
              <button
                type="button"
                onClick={() => {
                  setUnreadOnly(false);
                  setPendingApprovalOnly(false);
                }}
                className="text-[10.5px] text-sf-muted transition hover:text-sf-text"
              >
                重置
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Main Scrollable Body: Dedicated Slack Folder OR FTS5 Results OR Inline 2-Level Collapsible Tree */}
      {isSlackFolderActive && slackIntegration ? (
        <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
          {slackIntegration.renderSlackFolderBody()}
        </div>
      ) : (
        <div onScroll={closeRowMenu} className="flex-1 overflow-y-auto p-2 space-y-1">
          {ftsMode && searchQuery.trim().length > 0 ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between px-1.5 py-0.5">
                <span className="text-[10px] font-medium uppercase tracking-wider text-sf-muted">
                  FTS5 全文检索结果
                </span>
                {ftsLoading ? <SpacefoldOrb size={13} /> : null}
              </div>
              {ftsError ? (
                <p className="rounded-xl border border-sf-crimson/20 bg-[var(--sf-crimson-soft)] px-2.5 py-2 text-[11px] text-sf-crimson">
                  {ftsError}
                </p>
              ) : !ftsLoading && ftsResults.length === 0 ? (
                <EmptyErrorState
                  kind="empty"
                  variant="bare"
                  size="sm"
                  title="未找到匹配消息"
                  description={`未在历史消息中检索到「${searchQuery.trim()}」`}
                />
              ) : (
                ftsResults.map((item) => (
                  <button
                    key={`${item.chatId}-${item.topicId ?? ''}-${item.message.id}`}
                    type="button"
                    onClick={() => onSelectSearchResult(item)}
                    className="w-full rounded-xl border border-transparent p-2.5 text-left transition-colors hover:border-[var(--sf-border)] hover:bg-sf-recessed"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[11.5px] font-semibold text-sf-text">
                        {item.chatTitle}
                        {item.topicTitle ? (
                          <span className="ml-1 font-normal text-sf-muted">/ {item.topicTitle}</span>
                        ) : null}
                      </span>
                      <span className="shrink-0 text-[10px] text-sf-muted sf-tabular">
                        {formatImListTime(item.message.createdAt)}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-sf-muted">
                      {formatImPlainPreview(item.snippet || item.message.textMd)}
                    </p>
                  </button>
                ))
              )}
            </div>
          ) : loadingChats && chats.length === 0 && !showSlackTreeInAll ? (
            <div className="space-y-2 p-1" aria-label="正在加载会话列表">
              {[0, 1, 2, 3, 4].map((idx) => (
                <div
                  key={idx}
                  className="flex items-center gap-2.5 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-2.5"
                >
                  <div className="h-9 w-9 shrink-0 rounded-xl bg-sf-accent-soft" />
                  <div className="flex-1 space-y-1.5">
                    <div className="h-3 w-24 rounded bg-sf-accent-soft" />
                    <div className="h-2.5 w-36 rounded bg-sf-accent-soft" />
                  </div>
                </div>
              ))}
            </div>
          ) : filteredChats.length === 0 && !showSlackTreeInAll ? (
            <EmptyErrorState
              kind="empty"
              variant="bare"
              size="sm"
              title={
                disconnected && !searchQuery.trim() && !hasQuickInboxFilter
                  ? '等待连接引擎'
                  : pendingApprovalOnly
                    ? '暂无待审批项'
                    : unreadOnly
                      ? '暂无未读会话'
                      : searchQuery.trim()
                        ? '无匹配会话'
                        : '当前分组暂无会话'
              }
              description={
                disconnected && !searchQuery.trim() && !hasQuickInboxFilter
                  ? '连接本地 local-im-agent 后自动同步全部对话、专题与主动推送频道。'
                  : hasQuickInboxFilter
                    ? '所有会话已处理完毕，可清除筛选查看全部对话与专题。'
                    : searchQuery.trim()
                      ? '可点击搜索框右侧「全文」启用 FTS5 历史消息检索。'
                      : '点击上方「+」按钮新建独立助手对话或专题群组。'
              }
              actions={
                searchQuery.trim() || hasQuickInboxFilter ? (
                  <SpacefoldButton variant="secondary" size="xs" onClick={handleClearFilters}>
                    清除筛选
                  </SpacefoldButton>
                ) : undefined
              }
            />
          ) : (
            <>
              {disconnected && chats.length === 0 && showSlackTreeInAll ? (
                <div className="mb-1.5 rounded-xl border border-sf-amber/25 bg-[var(--sf-amber-soft)] px-2.5 py-2 text-[11px] text-sf-amber">
                  Agent IM 引擎暂未连接，Slack 待办仍可正常收发。
                </div>
              ) : null}

              {pinnedChats.length > 0 ? (
                <div className="space-y-0.5">
                  <p className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-sf-muted">
                    置顶
                  </p>
                  {pinnedChats.map(renderChatRow)}
                </div>
              ) : null}

              {regularChats.length > 0 ? (
                <div className="space-y-0.5">
                  {pinnedChats.length > 0 ? (
                    <p className="px-2 pt-2 pb-1 text-[10px] font-medium uppercase tracking-wider text-sf-muted">
                      最近对话
                    </p>
                  ) : null}
                  {regularChats.map(renderChatRow)}
                </div>
              ) : null}

              {renderSlackTreeGroup()}
            </>
          )}
        </div>
      )}

      {/* Right-Click Telegram-Style Chat / Topic Context Menu */}
      {rowMenu ? (
        <div
          ref={rowMenuRef}
          role="menu"
          aria-label="会话操作菜单"
          style={{ left: `${rowMenu.x}px`, top: `${rowMenu.y}px` }}
          className="sf-popover fixed z-50 w-[168px] rounded-2xl border border-[var(--sf-border-strong)] p-1.5 shadow-sf-glass"
        >
          {rowMenu.kind === 'chat' ? (
            <>
              {rowMenu.chat.unreadCount > 0 && onMarkChatRead ? (
                <button
                  type="button"
                  role="menuitem"
                  disabled={markAllReadBusy || disconnected}
                  onClick={() => {
                    void onMarkChatRead(rowMenu.chat);
                    closeRowMenu();
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft disabled:pointer-events-none disabled:opacity-45"
                >
                  <span>{rowMenu.chat.kind === 'forum' ? '本组全部标为已读' : '标为已读'}</span>
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  void onTogglePinChat(rowMenu.chat);
                  closeRowMenu();
                }}
                className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
              >
                <span>{rowMenu.chat.pinnedRank > 0 ? '取消置顶' : '置顶会话'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  void onToggleMuteChat(rowMenu.chat);
                  closeRowMenu();
                }}
                className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
              >
                <span>{isChatMuted(rowMenu.chat) ? '取消静音' : '静音 24 小时'}</span>
              </button>
              {!isChatProtected(rowMenu.chat.id) ? (
                <>
                  <div className="my-1 h-px bg-[var(--sf-border-subtle)]" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onDeleteChat(rowMenu.chat);
                      closeRowMenu();
                    }}
                    className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-crimson transition-colors hover:bg-[var(--sf-crimson-soft)]"
                  >
                    <CosmicIcon glyph="trash" size={13} className="shrink-0" />
                    <span>删除会话</span>
                  </button>
                </>
              ) : null}
            </>
          ) : (
            <>
              {rowMenu.topic.unreadCount > 0 && onMarkTopicRead ? (
                <button
                  type="button"
                  role="menuitem"
                  disabled={disconnected}
                  onClick={() => {
                    void onMarkTopicRead(rowMenu.topic);
                    closeRowMenu();
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft disabled:pointer-events-none disabled:opacity-45"
                >
                  <span>标为已读</span>
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  void onTogglePinTopic(rowMenu.topic);
                  closeRowMenu();
                }}
                className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
              >
                <span>{rowMenu.topic.pinnedRank > 0 ? '取消置顶' : '置顶专题'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  void onToggleCloseTopic(rowMenu.topic);
                  closeRowMenu();
                }}
                className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
              >
                <span>{rowMenu.topic.status === 'closed' ? '重新打开专题' : '归档专题'}</span>
              </button>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
});
