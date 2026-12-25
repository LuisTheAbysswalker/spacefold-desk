import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type {
  LocalImChat,
  LocalImPtsEvent,
  LocalImReactionState,
  LocalImSessionRuntime,
  LocalImTopic,
} from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import { getErrorMessage } from '../../lib/bridge';
import {
  EMPTY_MESSAGES,
  hasRunningScopeForChat,
  hydratePendingReaction,
  patchChatInList,
  patchScopeEntity,
  patchTopicInMap,
  pruneInactiveMessageScopes,
  recordSeenMessageId,
} from './im-pts-reducer';
import {
  applyRemoteImDraftUpdate,
  chatScopeKey,
  reconcileCanonicalMessage,
  sortChatsTelegramStyle,
  sortTopicsTelegramStyle,
  type ImComposerCache,
  type ImDisplayMessage,
} from './im-ui-utils';
import { drainBufferedPts } from './useImRealtimeSync';

export interface UseImScopeLoaderOptions {
  readonly api: SpacefoldDeskApi;
  readonly isActive: boolean;
  readonly mountedRef: RefObject<boolean>;
  readonly isActiveRef: RefObject<boolean>;
  readonly chatsRef: RefObject<LocalImChat[]>;
  readonly topicsByChatIdRef: MutableRefObject<Record<string, LocalImTopic[]>>;
  readonly messagesByScopeRef: RefObject<Record<string, readonly ImDisplayMessage[]>>;
  readonly selectedChatIdRef: MutableRefObject<string | null>;
  readonly selectedTopicIdRef: MutableRefObject<string | null>;
  readonly selectionTokenRef: MutableRefObject<number>;
  readonly composerCacheRef: RefObject<ImComposerCache>;
  readonly latestPtsRef: MutableRefObject<number>;
  readonly hasInitializedPtsRef: MutableRefObject<boolean>;
  readonly hydrateInFlightRef: MutableRefObject<Promise<void> | null>;
  readonly bufferedPtsEventsRef: MutableRefObject<LocalImPtsEvent[]>;
  readonly seenMessageIdsRef: MutableRefObject<Set<string>>;
  readonly pendingReactionsByMsgIdRef: MutableRefObject<Map<string, LocalImReactionState>>;
  readonly streamingScopesRef: MutableRefObject<Set<string>>;
  readonly appliedTopicReadRef: MutableRefObject<
    Map<string, { readonly readSeq: number; readonly unreadCount: number }>
  >;
  readonly scopeAccessOrderRef: RefObject<string[]>;
  readonly applyPtsEventRef: RefObject<(event: LocalImPtsEvent) => void>;
  readonly syncIncrementalRef: RefObject<() => Promise<void>>;
  readonly setChats: Dispatch<SetStateAction<LocalImChat[]>>;
  readonly setHasHydratedChats: Dispatch<SetStateAction<boolean>>;
  readonly setTopicsByChatId: Dispatch<SetStateAction<Record<string, LocalImTopic[]>>>;
  readonly setSelectedChatId: Dispatch<SetStateAction<string | null>>;
  readonly setSelectedTopicId: Dispatch<SetStateAction<string | null>>;
  readonly ensureForumExpanded: (chatId: string) => void;
  readonly setMessagesByScope: Dispatch<SetStateAction<Record<string, readonly ImDisplayMessage[]>>>;
  readonly setHasMoreByScope: Dispatch<SetStateAction<Record<string, boolean>>>;
  readonly setSessionByScope: Dispatch<SetStateAction<Record<string, LocalImSessionRuntime>>>;
  readonly setErrorBanner: Dispatch<SetStateAction<string | null>>;
  readonly touchScopeAccess: (scope: string) => void;
}

export function useImScopeLoader({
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
}: UseImScopeLoaderOptions) {
  const [loadingChats, setLoadingChats] = useState(false);
  const [loadingTopicsChatIds, setLoadingTopicsChatIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [loadingMessages, setLoadingMessages] = useState(false);

  const loadTopicsSeqRef = useRef<number>(0);
  const loadTopicsSeqByChatRef = useRef<Map<string, number>>(new Map());
  const loadingTopicsChatIdsRef = useRef<Set<string>>(new Set());
  const loadScopeSeqRef = useRef<number>(0);

  const applyReadCursorUpdate = useCallback(
    (chatId: string, topicId: string | null, unreadCount: number, readSeq?: number): void => {
      if (topicId) {
        const scope = chatScopeKey(chatId, topicId);
        const existingTopic = topicsByChatIdRef.current[chatId]?.find((t) => t.id === topicId);
        const applied = appliedTopicReadRef.current.get(scope);
        const effectiveReadSeq = Math.max(existingTopic?.readSeq ?? 0, applied?.readSeq ?? 0);
        if (readSeq !== undefined && readSeq < effectiveReadSeq) return;
        const effectivePrevUnread = applied?.unreadCount ?? existingTopic?.unreadCount ?? 0;
        const unreadDelta = Math.max(0, effectivePrevUnread - unreadCount);
        const nextReadSeq = readSeq !== undefined ? Math.max(effectiveReadSeq, readSeq) : effectiveReadSeq;
        appliedTopicReadRef.current.set(scope, { readSeq: nextReadSeq, unreadCount });

        setTopicsByChatId((prev) =>
          patchTopicInMap(prev, chatId, topicId, (t) => {
            if (readSeq !== undefined && readSeq < t.readSeq) return null;
            const resolvedReadSeq = readSeq !== undefined ? Math.max(t.readSeq, readSeq) : t.readSeq;
            if (t.unreadCount === unreadCount && t.readSeq === resolvedReadSeq) return null;
            return { ...t, unreadCount, readSeq: resolvedReadSeq };
          }),
        );
        if (unreadDelta > 0) {
          setChats((prev) =>
            patchChatInList(prev, chatId, (c) => {
              const nextUnread = Math.max(0, c.unreadCount - unreadDelta);
              return nextUnread === c.unreadCount ? null : { ...c, unreadCount: nextUnread };
            }),
          );
        }
      } else {
        setChats((prev) =>
          patchChatInList(prev, chatId, (c) => {
            if (readSeq !== undefined && readSeq < c.readSeq) return null;
            const resolvedReadSeq = readSeq !== undefined ? Math.max(c.readSeq, readSeq) : c.readSeq;
            if (c.unreadCount === unreadCount && c.readSeq === resolvedReadSeq) return null;
            return { ...c, unreadCount, readSeq: resolvedReadSeq };
          }),
        );
      }
    },
    [appliedTopicReadRef, setChats, setTopicsByChatId, topicsByChatIdRef],
  );

  const markScopeRead = useCallback(
    (chatId: string, topicId: string | null, readSeq: number): void => {
      if (readSeq <= 0) return;
      void api.im
        .markRead({ chatId, topicId: topicId ?? undefined, readSeq })
        .then((res) => {
          if (!mountedRef.current || !res.ok) return;
          applyReadCursorUpdate(chatId, topicId, res.unreadCount, readSeq);
        })
        .catch(() => undefined);
    },
    [api.im, applyReadCursorUpdate, mountedRef],
  );

  // Mark currently viewed scope read when returning to the Agent IM tab
  const prevIsActiveRef = useRef<boolean>(isActive);
  useEffect(() => {
    const wasActive = prevIsActiveRef.current;
    prevIsActiveRef.current = isActive;
    if (!isActive || wasActive) return;
    const chatId = selectedChatIdRef.current;
    if (!chatId) return;
    const topicId = selectedTopicIdRef.current;
    const list = messagesByScopeRef.current[chatScopeKey(chatId, topicId)];
    if (!list || list.length === 0) return;
    let maxCanonical = 0;
    for (const m of list) {
      if (!m._optimistic && !m._isStreamPlaceholder && m.seq > maxCanonical) {
        maxCanonical = m.seq;
      }
    }
    if (maxCanonical <= 0) return;
    const currentReadSeq = topicId
      ? (topicsByChatIdRef.current[chatId]?.find((t) => t.id === topicId)?.readSeq ?? 0)
      : (chatsRef.current.find((c) => c.id === chatId)?.readSeq ?? 0);
    if (maxCanonical > currentReadSeq) {
      markScopeRead(chatId, topicId, maxCanonical);
    }
  }, [chatsRef, isActive, markScopeRead, messagesByScopeRef, selectedChatIdRef, selectedTopicIdRef, topicsByChatIdRef]);

  const loadTopicsForForum = useCallback(
    async (
      chatId: string,
      options?: { readonly silentError?: boolean },
    ): Promise<LocalImTopic[]> => {
      const reqSeq = ++loadTopicsSeqRef.current;
      loadTopicsSeqByChatRef.current.set(chatId, reqSeq);
      loadingTopicsChatIdsRef.current.add(chatId);
      setLoadingTopicsChatIds(new Set(loadingTopicsChatIdsRef.current));
      try {
        const res = await api.im.listTopics(chatId);
        if (!mountedRef.current || loadTopicsSeqByChatRef.current.get(chatId) !== reqSeq) {
          return [];
        }
        if (res.ok) {
          const sorted = sortTopicsTelegramStyle(res.topics);
          const prefix = `${chatId}::`;
          for (const key of Array.from(appliedTopicReadRef.current.keys())) {
            if (key.startsWith(prefix)) appliedTopicReadRef.current.delete(key);
          }
          topicsByChatIdRef.current = { ...topicsByChatIdRef.current, [chatId]: sorted };
          setTopicsByChatId((prev) => ({ ...prev, [chatId]: sorted }));
          for (const topic of sorted) {
            applyRemoteImDraftUpdate(composerCacheRef.current, chatId, topic.id, topic.draftText ?? '');
          }
          return sorted;
        }
        if (!options?.silentError) {
          setErrorBanner(res.message);
        }
        return [];
      } catch (error: unknown) {
        if (
          mountedRef.current &&
          loadTopicsSeqByChatRef.current.get(chatId) === reqSeq &&
          !options?.silentError
        ) {
          setErrorBanner(getErrorMessage(error, '加载专题列表失败'));
        }
        return [];
      } finally {
        if (loadTopicsSeqByChatRef.current.get(chatId) === reqSeq) {
          loadingTopicsChatIdsRef.current.delete(chatId);
          if (mountedRef.current) {
            setLoadingTopicsChatIds(new Set(loadingTopicsChatIdsRef.current));
          }
        }
      }
    },
    [api.im, appliedTopicReadRef, composerCacheRef, mountedRef, setErrorBanner, setTopicsByChatId, topicsByChatIdRef],
  );

  const loadMessagesForScope = useCallback(
    async (chatId: string, topicId: string | null): Promise<boolean> => {
      const seq = ++loadScopeSeqRef.current;
      const scope = chatScopeKey(chatId, topicId);
      setLoadingMessages(true);
      try {
        const res = await api.im.getMessages({ chatId, topicId: topicId ?? undefined, limit: 60 });
        if (!mountedRef.current || loadScopeSeqRef.current !== seq) return false;
        if (res.ok) {
          const hydratedMessages = res.messages.map((msg) => {
            recordSeenMessageId(seenMessageIdsRef.current, msg.id);
            return hydratePendingReaction(msg, pendingReactionsByMsgIdRef.current);
          });
          const hadCachedScope = Boolean(messagesByScopeRef.current[scope]);
          touchScopeAccess(scope);
          const currentActiveScope = selectedChatIdRef.current
            ? chatScopeKey(selectedChatIdRef.current, selectedTopicIdRef.current)
            : scope;
          const protectedSnapshot = new Set(streamingScopesRef.current);
          const orderSnapshot = [...scopeAccessOrderRef.current];
          setMessagesByScope((prev) => {
            let merged: readonly ImDisplayMessage[] = (prev[scope] ?? EMPTY_MESSAGES).filter(
              (m) => !(m._isStreamPlaceholder && m.status !== 'streaming'),
            );
            for (const msg of hydratedMessages) {
              merged = reconcileCanonicalMessage(merged, msg);
            }
            return pruneInactiveMessageScopes(
              { ...prev, [scope]: merged },
              currentActiveScope,
              protectedSnapshot,
              orderSnapshot,
            );
          });
          setHasMoreByScope((prev) => ({
            ...prev,
            [scope]: hadCachedScope && prev[scope] === false ? false : res.hasMore,
          }));
          setSessionByScope((prev) => ({ ...prev, [scope]: res.session }));

          const sessionRunning = res.session.status === 'running';
          if (sessionRunning) streamingScopesRef.current.add(scope);
          else streamingScopesRef.current.delete(scope);
          const nextRunning = topicId
            ? sessionRunning
            : hasRunningScopeForChat(streamingScopesRef.current, chatId);
          patchScopeEntity(setChats, setTopicsByChatId, chatId, topicId, (entity) =>
            entity.isRunning === nextRunning ? null : { ...entity, isRunning: nextRunning },
          );
          setErrorBanner(null);

          const maxSeq = res.messages.reduce((acc, m) => Math.max(acc, m.seq), 0);
          if (isActiveRef.current && maxSeq > 0) {
            markScopeRead(chatId, topicId, maxSeq);
          }
          return true;
        }
        setErrorBanner(res.message);
        return false;
      } catch (error: unknown) {
        if (mountedRef.current && loadScopeSeqRef.current === seq) {
          setErrorBanner(getErrorMessage(error, '加载消息记录失败'));
        }
        return false;
      } finally {
        if (mountedRef.current && loadScopeSeqRef.current === seq) {
          setLoadingMessages(false);
        }
      }
    },
    [
      api.im,
      isActiveRef,
      markScopeRead,
      messagesByScopeRef,
      mountedRef,
      pendingReactionsByMsgIdRef,
      scopeAccessOrderRef,
      seenMessageIdsRef,
      selectedChatIdRef,
      selectedTopicIdRef,
      setChats,
      setErrorBanner,
      setHasMoreByScope,
      setMessagesByScope,
      setSessionByScope,
      setTopicsByChatId,
      streamingScopesRef,
      touchScopeAccess,
    ],
  );

  const hydrateChats = useCallback(
    async (preferredSelectChatId?: string | null): Promise<void> => {
      if (hydrateInFlightRef.current && !preferredSelectChatId) {
        return hydrateInFlightRef.current;
      }
      const run = (async (): Promise<void> => {
        const bootToken = selectionTokenRef.current;
        setLoadingChats(true);
        try {
          const res = await api.im.listChats('all');
          if (!mountedRef.current) return;
          if (res.ok) {
            latestPtsRef.current = res.latestPts;
            hasInitializedPtsRef.current = true;
            streamingScopesRef.current.clear();
            appliedTopicReadRef.current.clear();
            const sorted = sortChatsTelegramStyle(res.chats);
            setChats(sorted);
            setHasHydratedChats(true);
            for (const chat of sorted) {
              applyRemoteImDraftUpdate(composerCacheRef.current, chat.id, null, chat.draftText ?? '');
            }
            setErrorBanner(null);

            if (drainBufferedPts(bufferedPtsEventsRef.current, latestPtsRef, applyPtsEventRef.current)) {
              void syncIncrementalRef.current();
            }

            // Preload topics for visible Forum chats so the inline collapsible 2-level tree
            // renders child threads immediately without manual drill-down.
            const currentSelected = preferredSelectChatId ?? selectedChatIdRef.current;
            const stillExists = currentSelected && sorted.some((c) => c.id === currentSelected);
            let autoLoadedForumId: string | null = null;
            if (!stillExists && sorted.length > 0 && selectionTokenRef.current === bootToken) {
              const mainOrFirst =
                sorted.find((c) => c.id === 'assistant:main') ??
                sorted.find((c) => c.kind !== 'forum') ??
                sorted[0]!;
              if (mainOrFirst.kind === 'forum') {
                autoLoadedForumId = mainOrFirst.id;
              }
            }
            for (const forum of sorted) {
              if (forum.kind === 'forum' && forum.id !== autoLoadedForumId) {
                void loadTopicsForForum(forum.id, { silentError: true });
              }
            }

            if (selectionTokenRef.current !== bootToken) return;

            if (!stillExists && sorted.length > 0) {
              const mainOrFirst =
                sorted.find((c) => c.id === 'assistant:main') ??
                sorted.find((c) => c.kind !== 'forum') ??
                sorted[0]!;
              const nextToken = ++selectionTokenRef.current;
              selectedChatIdRef.current = mainOrFirst.id;
              setSelectedChatId(mainOrFirst.id);
              if (mainOrFirst.kind === 'forum') {
                ensureForumExpanded(mainOrFirst.id);
                selectedTopicIdRef.current = null;
                setSelectedTopicId(null);
                const topics = await loadTopicsForForum(mainOrFirst.id);
                if (!mountedRef.current || selectionTokenRef.current !== nextToken) return;
                if (topics.length > 0) {
                  selectedTopicIdRef.current = topics[0]!.id;
                  setSelectedTopicId(topics[0]!.id);
                  void loadMessagesForScope(mainOrFirst.id, topics[0]!.id);
                }
              } else {
                selectedTopicIdRef.current = null;
                setSelectedTopicId(null);
                void loadMessagesForScope(mainOrFirst.id, null);
              }
            }
          } else {
            setErrorBanner(res.message);
          }
        } catch (error: unknown) {
          if (mountedRef.current) {
            setErrorBanner(getErrorMessage(error, '加载会话列表失败'));
          }
        } finally {
          if (mountedRef.current) setLoadingChats(false);
        }
      })();

      hydrateInFlightRef.current = run;
      try {
        await run;
      } finally {
        if (hydrateInFlightRef.current === run) hydrateInFlightRef.current = null;
      }
    },
    [
      api.im,
      appliedTopicReadRef,
      applyPtsEventRef,
      bufferedPtsEventsRef,
      composerCacheRef,
      hasInitializedPtsRef,
      hydrateInFlightRef,
      latestPtsRef,
      loadMessagesForScope,
      loadTopicsForForum,
      mountedRef,
      selectedChatIdRef,
      selectedTopicIdRef,
      selectionTokenRef,
      setChats,
      ensureForumExpanded,
      setErrorBanner,
      setHasHydratedChats,
      setSelectedChatId,
      setSelectedTopicId,
      streamingScopesRef,
      syncIncrementalRef,
    ],
  );

  return {
    loadingChats,
    loadingTopics: loadingTopicsChatIds.size > 0,
    loadingTopicsChatIds,
    applyReadCursorUpdate,
    markScopeRead,
    loadTopicsForForum,
    loadMessagesForScope,
    hydrateChats,
    loadingMessages,
  };
}
