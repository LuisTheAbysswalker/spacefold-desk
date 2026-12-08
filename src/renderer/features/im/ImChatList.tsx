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
  LocalImSearchResultItem,
  LocalImStatus,
  LocalImTopic,
} from '../../../shared/local-im-types';
import { CosmicIcon, EmptyErrorState, SpacefoldButton, SpacefoldOrb } from '../../components/ui';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import { ImAvatar } from './ImAvatar';
import { formatImPlainPreview } from './im-markdown';
import {
  IM_FOLDERS,
  chatScopeKey,
  formatImListTime,
  isChatMuted,
  isChatProtected,
  sortChatsTelegramStyle,
  sortTopicsTelegramStyle,
  type ImFolderCounts,
} from './im-ui-utils';

export interface ImChatListProps {
  readonly activeFolder: LocalImFolder;
  readonly folderCounts: ImFolderCounts;
  readonly status: LocalImStatus | null;
  readonly chats: readonly LocalImChat[];
  readonly topicsByChatId: Readonly<Record<string, readonly LocalImTopic[]>>;
  readonly selectedChatId: string | null;
  readonly selectedTopicId: string | null;
  readonly drilledForumChatId: string | null;
  readonly loadingChats: boolean;
  readonly loadingTopics: boolean;
  readonly disconnected?: boolean;
  readonly localDraftTextByScope: Readonly<Record<string, string>>;
  readonly searchQuery: string;
  readonly ftsMode: boolean;
  readonly ftsLoading: boolean;
  readonly ftsResults: readonly LocalImSearchResultItem[];
  readonly ftsError: string | null;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onSelectFolder: (folder: LocalImFolder) => void;
  readonly onOpenCreateModal: () => void;
  readonly onOpenSettings?: () => void;
  readonly onChangeSearchQuery: (query: string) => void;
  readonly onToggleFtsMode: (enabled: boolean) => void;
  readonly onSelectChat: (chatId: string) => void | Promise<void>;
  readonly onSelectTopic: (chatId: string, topicId: string) => void;
  readonly onExitForumDrill: () => void;
  readonly onSelectSearchResult: (item: LocalImSearchResultItem) => void | Promise<void>;
  readonly onOpenCreateTopic: (chat: LocalImChat) => void;
  readonly onTogglePinChat: (chat: LocalImChat) => void | Promise<void>;
  readonly onToggleMuteChat: (chat: LocalImChat) => void | Promise<void>;
  readonly onDeleteChat: (chat: LocalImChat) => void;
  readonly onTogglePinTopic: (topic: LocalImTopic) => void | Promise<void>;
  readonly onToggleCloseTopic: (topic: LocalImTopic) => void | Promise<void>;
}

export const ImChatList = memo(function ImChatList({
  activeFolder,
  folderCounts,
  status,
  chats,
  topicsByChatId,
  selectedChatId,
  selectedTopicId,
  drilledForumChatId,
  loadingChats,
  loadingTopics,
  disconnected = false,
  localDraftTextByScope,
  searchQuery,
  ftsMode,
  ftsLoading,
  ftsResults,
  ftsError,
  searchInputRef,
  onSelectFolder,
  onOpenCreateModal,
  onOpenSettings,
  onChangeSearchQuery,
  onToggleFtsMode,
  onSelectChat,
  onSelectTopic,
  onExitForumDrill,
  onSelectSearchResult,
  onOpenCreateTopic,
  onTogglePinChat,
  onToggleMuteChat,
  onDeleteChat,
  onTogglePinTopic,
  onToggleCloseTopic,
}: ImChatListProps): ReactElement {
  const drilledForum = useMemo(
    () => (drilledForumChatId ? chats.find((c) => c.id === drilledForumChatId) ?? null : null),
    [chats, drilledForumChatId],
  );

  const filteredChats = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const byFolder =
      activeFolder === 'all' ? chats : chats.filter((chat) => chat.folder === activeFolder);
    const matching =
      q.length === 0 || ftsMode
        ? byFolder
        : byFolder.filter(
            (chat) =>
              chat.title.toLowerCase().includes(q) ||
              (chat.subtitle ?? '').toLowerCase().includes(q) ||
              (chat.lastMessagePreview ?? '').toLowerCase().includes(q),
          );
    return sortChatsTelegramStyle(matching);
  }, [activeFolder, chats, ftsMode, searchQuery]);

  const pinnedChats = useMemo(
    () => filteredChats.filter((chat) => chat.pinnedRank > 0),
    [filteredChats],
  );
  const regularChats = useMemo(
    () => filteredChats.filter((chat) => chat.pinnedRank <= 0),
    [filteredChats],
  );

  const drilledTopics = useMemo(() => {
    if (!drilledForum) {
      return [];
    }
    const raw = topicsByChatId[drilledForum.id] ?? [];
    const q = searchQuery.trim().toLowerCase();
    const filtered =
      q.length === 0 || ftsMode
        ? raw
        : raw.filter(
            (topic) =>
              topic.title.toLowerCase().includes(q) ||
              (topic.lastMessagePreview ?? '').toLowerCase().includes(q),
          );
    return sortTopicsTelegramStyle(filtered);
  }, [drilledForum, ftsMode, searchQuery, topicsByChatId]);

  const handleClearSearch = useCallback((): void => {
    onChangeSearchQuery('');
    onToggleFtsMode(false);
  }, [onChangeSearchQuery, onToggleFtsMode]);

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

  const openChatRowMenu = useCallback((chat: LocalImChat, event: ReactMouseEvent<HTMLElement>): void => {
    event.preventDefault();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    setRowMenu({
      kind: 'chat',
      chat,
      x: Math.max(8, Math.min(event.clientX, vw - 176)),
      y: Math.max(8, Math.min(event.clientY, vh - 140)),
    });
  }, []);

  const openTopicRowMenu = useCallback((topic: LocalImTopic, event: ReactMouseEvent<HTMLElement>): void => {
    event.preventDefault();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    setRowMenu({
      kind: 'topic',
      topic,
      x: Math.max(8, Math.min(event.clientX, vw - 176)),
      y: Math.max(8, Math.min(event.clientY, vh - 110)),
    });
  }, []);

  const renderChatRow = (chat: LocalImChat): ReactElement => {
    const selected = selectedChatId === chat.id && !drilledForum;
    const muted = isChatMuted(chat);
    const scope = chatScopeKey(chat.id, null);
    const draftText = (localDraftTextByScope[scope] ?? chat.draftText ?? '').trim();
    const preview = formatImPlainPreview(chat.lastMessagePreview ?? '') || chat.subtitle || '暂无消息';
    const timeText = formatImListTime(chat.lastMessageAt ?? chat.updatedAt);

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
        {/* Avatar + Live Running Dot */}
        <ImAvatar
          chat={chat}
          size="md"
          isRunning={chat.isRunning}
          hasPendingApproval={chat.hasPendingApproval}
        />

        {/* Center text */}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[12.5px] font-semibold tracking-tight text-sf-text">
                {chat.title}
              </span>
              {chat.kind === 'forum' ? (
                <span className="shrink-0 rounded bg-sf-recessed px-1.5 py-0.5 text-[9.5px] font-medium text-sf-muted sf-tabular">
                  {chat.topicCount ?? (topicsByChatId[chat.id]?.length ?? 0)} 专题
                </span>
              ) : chat.kind === 'channel' ? (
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
              {chat.hasPendingApproval ? (
                <span className="rounded-full bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[9.5px] font-semibold leading-none text-sf-amber">
                  待审批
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

  return (
    <section
      aria-label={drilledForum ? `${drilledForum.title} 专题列表` : '会话列表'}
      className="flex w-[304px] shrink-0 flex-col border-r border-[var(--sf-border)] bg-[var(--sf-hud-sheet)] overflow-hidden"
    >
      {/* Top Header + Search Bar + Horizontal Folder Tabs (Unified single sidebar, zero extra rail) */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--sf-border-subtle)] px-3 py-3">
        {drilledForum ? (
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={onExitForumDrill}
              className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-xs font-medium text-sf-muted transition hover:bg-sf-recessed hover:text-sf-text"
            >
              <span>←</span>
              <span className="truncate max-w-[140px] text-sf-text font-semibold">
                {drilledForum.title}
              </span>
            </button>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="plus"
              disabled={disconnected}
              onClick={() => onOpenCreateTopic(drilledForum)}
            >
              新建专题
            </SpacefoldButton>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-sf-text">
                Agent IM
              </h2>
              <span className="rounded-full border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium text-sf-muted sf-tabular">
                {filteredChats.length}
              </span>
              {activeRunsCount > 0 ? (
                <span className="rounded-full border border-sf-emerald/25 bg-[var(--sf-emerald-soft)] px-1.5 py-0.5 text-[10px] font-medium text-sf-emerald sf-tabular">
                  {activeRunsCount} 运行中
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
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
        )}

        {/* Search input with local / FTS5 mode switch */}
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
            placeholder={ftsMode ? '全文检索消息 (FTS5)…' : '搜索会话 (⌘F)'}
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

        {/* Horizontal Telegram-style Folder Tabs */}
        {!drilledForum ? (
          <div
            role="tablist"
            aria-label="Agent IM 会话分组"
            className="grid grid-cols-4 gap-0.5 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-0.5 select-none"
          >
            {IM_FOLDERS.map((folder) => {
              const active = activeFolder === folder.id;
              const unread = folderCounts[folder.id];
              const hasApproval = folderCounts.approvalByFolder[folder.id];
              return (
                <button
                  key={folder.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={folder.description}
                  onClick={() => onSelectFolder(folder.id)}
                  className={`relative flex h-7 items-center justify-center gap-1 rounded-[9px] border px-1 text-[11.5px] font-medium transition-all duration-150 ${
                    active
                      ? 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                      : 'border-transparent text-sf-muted hover:text-sf-text'
                  }`}
                >
                  <span>{folder.label}</span>
                  {unread > 0 || hasApproval ? (
                    <span
                      className={`inline-flex h-4 min-w-[15px] items-center justify-center rounded-full px-1 text-[9px] font-semibold leading-none sf-tabular ${
                        hasApproval
                          ? 'bg-sf-amber text-[#0B0B0F]'
                          : active
                            ? 'bg-sf-accent text-sf-on-accent'
                            : 'bg-sf-elevated text-sf-muted border border-[var(--sf-border)]'
                      }`}
                    >
                      {unread > 99 ? '99+' : unread > 0 ? unread : '!'}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Main Scrollable Body: FTS5 Results OR Topic Drill-down OR Chat List */}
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
        ) : drilledForum ? (
          loadingTopics && drilledTopics.length === 0 ? (
            <div className="space-y-2 p-1">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="h-14 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed"
                />
              ))}
            </div>
          ) : drilledTopics.length === 0 ? (
            <EmptyErrorState
              kind="empty"
              variant="bare"
              size="sm"
              title="暂无专题"
              description="在该 Forum 群组内新建专题，按任务隔离上下文。"
              actions={
                <SpacefoldButton
                  variant="primary"
                  size="xs"
                  icon="plus"
                  disabled={disconnected}
                  onClick={() => onOpenCreateTopic(drilledForum)}
                >
                  新建专题
                </SpacefoldButton>
              }
            />
          ) : (
            drilledTopics.map((topic) => {
              const active = selectedChatId === drilledForum.id && selectedTopicId === topic.id;
              const scope = chatScopeKey(drilledForum.id, topic.id);
              const draftText = (localDraftTextByScope[scope] ?? topic.draftText ?? '').trim();
              const preview = formatImPlainPreview(topic.lastMessagePreview ?? '') || '暂无消息';
              return (
                <button
                  key={topic.id}
                  type="button"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onSelectTopic(drilledForum.id, topic.id)}
                  onContextMenu={(e) => openTopicRowMenu(topic, e)}
                  className={`group relative flex w-full cursor-pointer items-center gap-2.5 rounded-xl border px-2.5 py-2.5 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sf-accent/40 ${
                    active
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                      : 'border-transparent hover:bg-sf-recessed text-sf-text'
                  } ${topic.status === 'closed' ? 'opacity-65' : ''}`}
                >
                  {active ? (
                    <span
                      aria-hidden="true"
                      className="absolute left-0.5 top-1/2 h-5 w-[2.5px] -translate-y-1/2 rounded-full bg-sf-accent"
                    />
                  ) : null}
                  <ImAvatar
                    chat={drilledForum}
                    topic={topic}
                    size="sm"
                    isRunning={topic.isRunning}
                    hasPendingApproval={topic.hasPendingApproval}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-semibold text-sf-text">
                        {topic.title}
                      </span>
                      <span className="shrink-0 text-[10px] text-sf-muted sf-tabular">
                        {formatImListTime(topic.lastMessageAt ?? topic.updatedAt)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      {draftText ? (
                        <p className="min-w-0 flex-1 truncate text-[11px] text-sf-muted">
                          <span className="mr-1 font-medium text-sf-amber">[草稿]</span>
                          {draftText}
                        </p>
                      ) : (
                        <p className="min-w-0 flex-1 truncate text-[11px] text-sf-muted">
                          {topic.status === 'closed' ? '[已关闭] ' : ''}
                          {preview}
                        </p>
                      )}
                      {topic.unreadCount > 0 ? (
                        <span className="flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-full bg-sf-accent px-1.5 text-[10px] font-semibold leading-none text-sf-on-accent sf-tabular">
                          {topic.unreadCount > 99 ? '99+' : topic.unreadCount}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </button>
              );
            })
          )
        ) : loadingChats && chats.length === 0 ? (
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
        ) : filteredChats.length === 0 ? (
          <EmptyErrorState
            kind="empty"
            variant="bare"
            size="sm"
            title={
              disconnected && !searchQuery.trim()
                ? '等待连接引擎'
                : searchQuery.trim()
                  ? '无匹配会话'
                  : '当前分组暂无会话'
            }
            description={
              disconnected && !searchQuery.trim()
                ? '连接本地 local-im-agent 后自动同步全部对话、专题与主动推送频道。'
                : searchQuery.trim()
                  ? '可点击搜索框右侧「全文」启用 FTS5 历史消息检索。'
                  : '点击上方「+」按钮新建独立助手对话或专题群组。'
            }
            actions={
              searchQuery.trim() ? (
                <SpacefoldButton variant="secondary" size="xs" onClick={handleClearSearch}>
                  清除筛选
                </SpacefoldButton>
              ) : undefined
            }
          />
        ) : (
          <>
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
          </>
        )}
      </div>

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
                <span>{rowMenu.topic.status === 'closed' ? '重新打开专题' : '关闭专题'}</span>
              </button>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
});
