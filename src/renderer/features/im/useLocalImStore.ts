import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  LocalImChat,
  LocalImFolder,
  LocalImMessage,
  LocalImPtsEvent,
  LocalImReactionState,
  LocalImSessionRuntime,
  LocalImTopic,
} from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import type { StatusTone } from '../../components/ui';
import type { ImAttachmentImage } from './ImAttachmentGallery';
import { formatImPlainPreview } from './im-markdown';
import {
  EMPTY_MESSAGES,
  areStringRecordsEqual,
  computeFolderCounts,
  removePrefixFromRecord,
} from './im-pts-reducer';
import {
  chatScopeKey,
  createImComposerCache,
  flushAllPendingImDrafts,
  getDraftEntry,
  isForumDefaultExpanded,
  notifyImComposerCache,
  type ImComposerCache,
  type ImDisplayMessage,
  type ImDraftEntry,
} from './im-ui-utils';
import { useImMutations } from './useImMutations';
import { useImRealtimeSync } from './useImRealtimeSync';
import { useImScopeLoader } from './useImScopeLoader';
import { useImSearch } from './useImSearch';
import { useImServiceLifecycle } from './useImServiceLifecycle';

const DRAFT_PREVIEW_DEBOUNCE_MS = 350;

export interface ImFocusTarget {
  readonly chatId: string;
  readonly topicId?: string | null;
  readonly messageId?: string | null;
}

export interface UseLocalImStoreOptions {
  readonly api: SpacefoldDeskApi;
  readonly isActive: boolean;
  readonly focusTarget: ImFocusTarget | null;
  readonly onClearFocusTarget: () => void;
  readonly onUnreadTotalChange?: (total: number) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export function useLocalImStore({
  api,
  isActive,
  focusTarget,
  onClearFocusTarget,
  onUnreadTotalChange,
  onNotify,
}: UseLocalImStoreOptions) {
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [activeFolder, setActiveFolder] = useState<LocalImFolder>('all');
  const [chats, setChats] = useState<LocalImChat[]>([]);
  const [hasHydratedChats, setHasHydratedChats] = useState(false);
  const [topicsByChatId, setTopicsByChatId] = useState<Record<string, LocalImTopic[]>>({});
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null);
  const [forumExpandOverrides, setForumExpandOverrides] = useState<Record<string, boolean>>({});
  const [messagesByScope, setMessagesByScope] = useState<
    Record<string, readonly ImDisplayMessage[]>
  >({});
  const [hasMoreByScope, setHasMoreByScope] = useState<Record<string, boolean>>({});
  const [sessionByScope, setSessionByScope] = useState<Record<string, LocalImSessionRuntime>>({});

  // Parent-owned persistent refs (PITFALLS.md compliance)
  const composerCacheRef = useRef<ImComposerCache>(createImComposerCache());
  const imageCacheRef = useRef<Map<string, ImAttachmentImage>>(new Map());
  const [localDraftTextByScope, setLocalDraftTextByScope] = useState<Record<string, string>>({});

  // Sync & race-control refs shared across sub-hooks
  const latestPtsRef = useRef<number>(0);
  const hasInitializedPtsRef = useRef<boolean>(false);
  const hydrateInFlightRef = useRef<Promise<void> | null>(null);
  const bufferedPtsEventsRef = useRef<LocalImPtsEvent[]>([]);
  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const pendingReactionsByMsgIdRef = useRef<Map<string, LocalImReactionState>>(new Map());
  const streamingScopesRef = useRef<Set<string>>(new Set());
  const selectionTokenRef = useRef<number>(0);
  const appliedTopicReadRef = useRef<
    Map<string, { readonly readSeq: number; readonly unreadCount: number }>
  >(new Map());
  const applyPtsEventRef = useRef<(event: LocalImPtsEvent) => void>(() => undefined);
  const syncIncrementalRef = useRef<() => Promise<void>>(async () => undefined);
  const purgeLoadingEarlierRef = useRef<(chatId: string) => void>(() => undefined);

  const mountedRef = useRef(true);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const selectedChatIdRef = useRef<string | null>(selectedChatId);
  selectedChatIdRef.current = selectedChatId;
  const selectedTopicIdRef = useRef<string | null>(selectedTopicId);
  selectedTopicIdRef.current = selectedTopicId;
  const chatsRef = useRef<LocalImChat[]>(chats);
  chatsRef.current = chats;
  const topicsByChatIdRef = useRef<Record<string, LocalImTopic[]>>(topicsByChatId);
  topicsByChatIdRef.current = topicsByChatId;
  const forumExpandOverridesRef = useRef<Record<string, boolean>>(forumExpandOverrides);
  forumExpandOverridesRef.current = forumExpandOverrides;
  const messagesByScopeRef = useRef<Record<string, readonly ImDisplayMessage[]>>(messagesByScope);
  messagesByScopeRef.current = messagesByScope;

  const ensureForumExpanded = useCallback((chatId: string): void => {
    setForumExpandOverrides((prev) => (prev[chatId] === true ? prev : { ...prev, [chatId]: true }));
  }, []);

  const clearForumExpandOverride = useCallback((chatId: string): void => {
    setForumExpandOverrides((prev) => {
      if (!(chatId in prev)) return prev;
      const next = { ...prev };
      delete next[chatId];
      return next;
    });
  }, []);
  const scopeAccessOrderRef = useRef<string[]>([]);
  const localDraftTextByScopeRef = useRef<Record<string, string>>(localDraftTextByScope);
  localDraftTextByScopeRef.current = localDraftTextByScope;
  const draftPreviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const touchScopeAccess = useCallback((scope: string): void => {
    const list = scopeAccessOrderRef.current;
    const existingIdx = list.indexOf(scope);
    if (existingIdx >= 0) list.splice(existingIdx, 1);
    list.push(scope);
    if (list.length > 64) list.splice(0, list.length - 64);
  }, []);

  const flushDraftPreviews = useCallback((): void => {
    if (draftPreviewTimerRef.current !== null) {
      clearTimeout(draftPreviewTimerRef.current);
      draftPreviewTimerRef.current = null;
    }
    if (!mountedRef.current) return;
    const next: Record<string, string> = {};
    for (const [key, entry] of Object.entries(composerCacheRef.current.draftsByScope)) {
      next[key] = entry.text;
    }
    setLocalDraftTextByScope((prev) => (areStringRecordsEqual(prev, next) ? prev : next));
  }, []);

  // Debounce draft preview sync (~350ms) so typing doesn't re-render sidebar every keystroke
  useEffect(() => {
    const cache = composerCacheRef.current;
    const syncDraftPreviews = (): void => {
      const prevMap = localDraftTextByScopeRef.current;
      for (const [key, prevText] of Object.entries(prevMap)) {
        if (prevText && !cache.draftsByScope[key]?.text) {
          flushDraftPreviews();
          return;
        }
      }
      if (draftPreviewTimerRef.current !== null) {
        clearTimeout(draftPreviewTimerRef.current);
      }
      draftPreviewTimerRef.current = setTimeout(() => {
        draftPreviewTimerRef.current = null;
        flushDraftPreviews();
      }, DRAFT_PREVIEW_DEBOUNCE_MS);
    };
    cache.listeners.add(syncDraftPreviews);
    return () => {
      cache.listeners.delete(syncDraftPreviews);
      if (draftPreviewTimerRef.current !== null) {
        clearTimeout(draftPreviewTimerRef.current);
        draftPreviewTimerRef.current = null;
      }
    };
  }, [flushDraftPreviews]);

  // Flush all pending draft timers on unmount
  useEffect(() => {
    mountedRef.current = true;
    const cache = composerCacheRef.current;
    return () => {
      mountedRef.current = false;
      if (draftPreviewTimerRef.current !== null) {
        clearTimeout(draftPreviewTimerRef.current);
        draftPreviewTimerRef.current = null;
      }
      flushAllPendingImDrafts(api.im, cache);
    };
  }, [api.im]);

  const purgeChatLocalState = useCallback(
    (chatId: string): void => {
      const prefix = `${chatId}::`;
      setMessagesByScope((prev) => removePrefixFromRecord(prev, prefix));
      setHasMoreByScope((prev) => removePrefixFromRecord(prev, prefix));
      setSessionByScope((prev) => removePrefixFromRecord(prev, prefix));
      scopeAccessOrderRef.current = scopeAccessOrderRef.current.filter(
        (scope) => !scope.startsWith(prefix),
      );
      for (const scope of Array.from(streamingScopesRef.current)) {
        if (scope.startsWith(prefix)) streamingScopesRef.current.delete(scope);
      }
      purgeLoadingEarlierRef.current(chatId);
      for (const scope of Array.from(appliedTopicReadRef.current.keys())) {
        if (scope.startsWith(prefix)) appliedTopicReadRef.current.delete(scope);
      }
      const cache = composerCacheRef.current;
      for (const [scope, pending] of Array.from(cache.pendingSaveTimers.entries())) {
        if (scope.startsWith(prefix)) {
          clearTimeout(pending.timer);
          cache.pendingSaveTimers.delete(scope);
        }
      }
      for (const scope of Array.from(cache.inFlightDraftSaves.keys())) {
        if (scope.startsWith(prefix)) cache.inFlightDraftSaves.delete(scope);
      }
      const nextDrafts = removePrefixFromRecord<ImDraftEntry>(cache.draftsByScope, prefix);
      const draftsChanged = nextDrafts !== cache.draftsByScope;
      if (draftsChanged) cache.draftsByScope = nextDrafts;
      for (const scope of Array.from(cache.sendingScopes)) {
        if (scope.startsWith(prefix)) cache.sendingScopes.delete(scope);
      }
      for (const scope of Array.from(cache.uploadingScopes)) {
        if (scope.startsWith(prefix)) cache.uploadingScopes.delete(scope);
      }
      if (draftsChanged) notifyImComposerCache(cache);
      flushDraftPreviews();
    },
    [flushDraftPreviews],
  );

  const loader = useImScopeLoader({
    api,
    isActive,
    mountedRef,
    isActiveRef,
    chatsRef,
    topicsByChatIdRef,
    messagesByScopeRef,
    selectedChatIdRef,
    selectedTopicIdRef,
    selectionTokenRef,
    composerCacheRef,
    latestPtsRef,
    hasInitializedPtsRef,
    hydrateInFlightRef,
    bufferedPtsEventsRef,
    seenMessageIdsRef,
    pendingReactionsByMsgIdRef,
    streamingScopesRef,
    appliedTopicReadRef,
    scopeAccessOrderRef,
    applyPtsEventRef,
    syncIncrementalRef,
    setChats,
    setHasHydratedChats,
    setTopicsByChatId,
    setSelectedChatId,
    setSelectedTopicId,
    ensureForumExpanded,
    setMessagesByScope,
    setHasMoreByScope,
    setSessionByScope,
    setErrorBanner,
    touchScopeAccess,
  });

  const lifecycle = useImServiceLifecycle({
    api,
    mountedRef,
    hydrateChats: loader.hydrateChats,
    setErrorBanner,
    onNotify,
  });

  const realtime = useImRealtimeSync({
    api,
    mountedRef,
    isActiveRef,
    chatsRef,
    topicsByChatIdRef,
    messagesByScopeRef,
    selectedChatIdRef,
    selectedTopicIdRef,
    selectionTokenRef,
    composerCacheRef,
    latestPtsRef,
    hasInitializedPtsRef,
    hydrateInFlightRef,
    bufferedPtsEventsRef,
    seenMessageIdsRef,
    pendingReactionsByMsgIdRef,
    streamingScopesRef,
    appliedTopicReadRef,
    scopeAccessOrderRef,
    setChats,
    setHasHydratedChats,
    setTopicsByChatId,
    setSelectedChatId,
    setSelectedTopicId,
    clearForumExpandOverride,
    setMessagesByScope,
    setHasMoreByScope,
    setSessionByScope,
    setErrorBanner,
    setStatus: lifecycle.setStatus,
    setServiceStatus: lifecycle.setServiceStatus,
    touchScopeAccess,
    purgeChatLocalState,
    applyReadCursorUpdate: loader.applyReadCursorUpdate,
    markScopeRead: loader.markScopeRead,
    loadTopicsForForum: loader.loadTopicsForForum,
    loadMessagesForScope: loader.loadMessagesForScope,
    hydrateChats: loader.hydrateChats,
  });
  applyPtsEventRef.current = realtime.applyPtsEvent;
  syncIncrementalRef.current = realtime.syncIncremental;

  const search = useImSearch({
    api,
    mountedRef,
    selectionTokenRef,
    selectedChatIdRef,
    selectedTopicIdRef,
    setSelectedChatId,
    setSelectedTopicId,
    ensureForumExpanded,
    flushDraftPreviews,
    loadTopicsForForum: loader.loadTopicsForForum,
    loadMessagesForScope: loader.loadMessagesForScope,
  });

  const mutations = useImMutations({
    api,
    mountedRef,
    chatsRef,
    topicsByChatIdRef,
    composerCacheRef,
    seenMessageIdsRef,
    pendingReactionsByMsgIdRef,
    streamingScopesRef,
    appliedTopicReadRef,
    selectionTokenRef,
    selectedChatIdRef,
    selectedTopicIdRef,
    messagesByScopeRef,
    setChats,
    setTopicsByChatId,
    setSelectedChatId,
    setSelectedTopicId,
    ensureForumExpanded,
    clearForumExpandOverride,
    setMessagesByScope,
    setHasMoreByScope,
    setSessionByScope,
    flushDraftPreviews,
    purgeChatLocalState,
    loadTopicsForForum: loader.loadTopicsForForum,
    loadMessagesForScope: loader.loadMessagesForScope,
    onNotify,
  });
  purgeLoadingEarlierRef.current = mutations.purgeLoadingEarlierForChat;

  // Handle focusTarget forwarded from App.tsx (e.g. macOS notification click)
  const { highlightMessage } = search;
  const { hydrateChats, loadMessagesForScope, loadTopicsForForum } = loader;

  const focusScope = useCallback(
    (chatId: string, topicId?: string | null, messageId?: string | null): void => {
      flushDraftPreviews();
      const selToken = ++selectionTokenRef.current;
      const normalizedTopicId = topicId ?? null;
      selectedChatIdRef.current = chatId;
      selectedTopicIdRef.current = normalizedTopicId;
      setSelectedChatId(chatId);
      setSelectedTopicId(normalizedTopicId);
      if (!chatsRef.current.some((c) => c.id === chatId)) {
        void hydrateChats(chatId);
      }
      if (normalizedTopicId) {
        ensureForumExpanded(chatId);
        void loadTopicsForForum(chatId);
      }
      const targetMessageId = messageId ?? null;
      void loadMessagesForScope(chatId, normalizedTopicId).then((loaded) => {
        if (loaded && targetMessageId && mountedRef.current && selectionTokenRef.current === selToken) {
          highlightMessage(targetMessageId);
        }
      });
    },
    [
      ensureForumExpanded,
      flushDraftPreviews,
      highlightMessage,
      hydrateChats,
      loadMessagesForScope,
      loadTopicsForForum,
    ],
  );

  useEffect(() => {
    if (!focusTarget) return;
    focusScope(focusTarget.chatId, focusTarget.topicId ?? null, focusTarget.messageId ?? null);
    onClearFocusTarget();
  }, [focusScope, focusTarget, onClearFocusTarget]);

  const folderCounts = useMemo(() => computeFolderCounts(chats), [chats]);

  useEffect(() => {
    if (hasHydratedChats && onUnreadTotalChange) {
      onUnreadTotalChange(folderCounts.all);
    }
  }, [folderCounts.all, hasHydratedChats, onUnreadTotalChange]);

  const handleToggleForumExpanded = useCallback(
    (chatId: string): void => {
      const target = chatsRef.current.find((c) => c.id === chatId);
      if (!target || target.kind !== 'forum') return;
      const currentOverride = forumExpandOverridesRef.current[chatId];
      const currentlyExpanded =
        currentOverride !== undefined
          ? currentOverride
          : isForumDefaultExpanded(
              target,
              topicsByChatIdRef.current[chatId],
              selectedChatIdRef.current,
            );
      const nextExpanded = !currentlyExpanded;
      setForumExpandOverrides((prev) => ({ ...prev, [chatId]: nextExpanded }));
      if (nextExpanded && !(chatId in topicsByChatIdRef.current)) {
        void loadTopicsForForum(chatId);
      }
    },
    [loadTopicsForForum],
  );

  const handleSelectChat = useCallback(
    async (chatId: string): Promise<void> => {
      const target = chatsRef.current.find((c) => c.id === chatId);
      if (target?.kind === 'forum') {
        handleToggleForumExpanded(chatId);
        return;
      }
      flushDraftPreviews();
      selectionTokenRef.current += 1;
      selectedChatIdRef.current = chatId;
      selectedTopicIdRef.current = null;
      setSelectedChatId(chatId);
      setSelectedTopicId(null);
      void loadMessagesForScope(chatId, null);
    },
    [flushDraftPreviews, handleToggleForumExpanded, loadMessagesForScope],
  );

  const handleSelectTopic = useCallback(
    (chatId: string, topicId: string): void => {
      flushDraftPreviews();
      selectionTokenRef.current += 1;
      ensureForumExpanded(chatId);
      selectedChatIdRef.current = chatId;
      selectedTopicIdRef.current = topicId;
      setSelectedChatId(chatId);
      setSelectedTopicId(topicId);
      void loadMessagesForScope(chatId, topicId);
    },
    [ensureForumExpanded, flushDraftPreviews, loadMessagesForScope],
  );

  const handleMarkChatRead = useCallback(
    async (chat: LocalImChat): Promise<boolean> =>
      mutations.handleMarkAllRead({ chatId: chat.id }),
    [mutations],
  );

  const handleMarkTopicRead = useCallback(
    (topic: LocalImTopic): void => {
      const targetSeq = Math.max(topic.lastSeq, topic.readSeq, 1);
      loader.markScopeRead(topic.chatId, topic.id, targetSeq);
    },
    [loader],
  );

  const handleRetryHydrate = useCallback((): void => {
    void hydrateChats();
  }, [hydrateChats]);

  const handleSetReplyTarget = useCallback((message: LocalImMessage): void => {
    const scope = chatScopeKey(message.chatId, message.topicId ?? null);
    const cache = composerCacheRef.current;
    const cur = getDraftEntry(cache, scope);
    cache.draftsByScope = {
      ...cache.draftsByScope,
      [scope]: {
        ...cur,
        replyTo: {
          id: message.id,
          senderRole: message.senderRole,
          senderName: message.senderName ?? null,
          preview: formatImPlainPreview(message.textMd).slice(0, 120) || '(附件消息)',
        },
      },
    };
    notifyImComposerCache(cache);
  }, []);

  const selectedChat = useMemo(
    () => (selectedChatId ? chats.find((c) => c.id === selectedChatId) ?? null : null),
    [chats, selectedChatId],
  );
  const selectedTopic = useMemo(() => {
    if (!selectedChatId || !selectedTopicId) return null;
    return (topicsByChatId[selectedChatId] ?? []).find((t) => t.id === selectedTopicId) ?? null;
  }, [selectedChatId, selectedTopicId, topicsByChatId]);

  const activeScope = selectedChat ? chatScopeKey(selectedChat.id, selectedTopic?.id ?? null) : null;
  const activeMessages = activeScope ? (messagesByScope[activeScope] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES;
  const activeHasMore = activeScope ? Boolean(hasMoreByScope[activeScope]) : false;
  const activeSession = activeScope ? (sessionByScope[activeScope] ?? null) : null;
  const loadingEarlier = activeScope ? mutations.loadingEarlierScopes.has(activeScope) : false;
  const stopBusy = activeScope ? mutations.inFlightActionKeys.has(`${activeScope}:stop`) : false;
  const actionBusy = useMemo(() => {
    if (!activeScope) return false;
    const prefix = `${activeScope}:`;
    const stopKey = `${activeScope}:stop`;
    const unifiedPrefix = `${activeScope}:unified_approval:`;
    for (const key of mutations.inFlightActionKeys) {
      if (key.startsWith(prefix) && key !== stopKey && !key.startsWith(unifiedPrefix)) {
        return true;
      }
    }
    return false;
  }, [activeScope, mutations.inFlightActionKeys]);

  return {
    status: lifecycle.status,
    serviceStatus: lifecycle.serviceStatus,
    serviceActionBusy: lifecycle.serviceActionBusy,
    initialLoading: lifecycle.initialLoading,
    reconnecting: lifecycle.reconnecting,
    errorBanner,
    setErrorBanner,
    activeFolder,
    setActiveFolder,
    folderCounts,
    chats,
    topicsByChatId,
    selectedChat,
    selectedTopic,
    selectedChatId,
    selectedTopicId,
    forumExpandOverrides,
    loadingChats: loader.loadingChats,
    loadingTopics: loader.loadingTopics,
    loadingTopicsChatIds: loader.loadingTopicsChatIds,
    activeMessages,
    activeHasMore,
    activeSession,
    loadingMessages: loader.loadingMessages,
    loadingEarlier,
    actionBusy,
    stopBusy,
    busyApprovalIds: mutations.busyApprovalIds,
    markAllReadBusy: mutations.markAllReadBusy,
    createBusy: mutations.createBusy,
    searchQuery: search.searchQuery,
    setSearchQuery: search.setSearchQuery,
    ftsMode: search.ftsMode,
    setFtsMode: search.setFtsMode,
    ftsLoading: search.ftsLoading,
    ftsResults: search.ftsResults,
    ftsError: search.ftsError,
    highlightedMessageId: search.highlightedMessageId,
    highlightNonce: search.highlightNonce,
    highlightMessage: search.highlightMessage,
    composerCacheRef,
    imageCacheRef,
    localDraftTextByScope,
    handleSelectChat,
    handleSelectTopic,
    focusScope,
    handleToggleForumExpanded,
    handleSelectSearchResult: search.handleSelectSearchResult,
    handleLoadEarlier: mutations.handleLoadEarlier,
    handleSendMessage: mutations.handleSendMessage,
    handleSendAction: mutations.handleSendAction,
    handleMarkAllRead: mutations.handleMarkAllRead,
    handleMarkChatRead,
    handleMarkTopicRead,
    handleCreateChat: mutations.handleCreateChat,
    handleCreateTopic: mutations.handleCreateTopic,
    handleTogglePinChat: mutations.handleTogglePinChat,
    handleToggleMuteChat: mutations.handleToggleMuteChat,
    handleDeleteChat: mutations.handleDeleteChat,
    handlePatchTopic: mutations.handlePatchTopic,
    handleTogglePinTopic: mutations.handleTogglePinTopic,
    handleToggleCloseTopic: mutations.handleToggleCloseTopic,
    handleReconnect: lifecycle.handleReconnect,
    handleRetryHydrate,
    handlePickProjectDir: lifecycle.handlePickProjectDir,
    handleStartService: lifecycle.handleStartService,
    handlePickAndStartService: lifecycle.handlePickAndStartService,
    handleSetReplyTarget,
  };
}
