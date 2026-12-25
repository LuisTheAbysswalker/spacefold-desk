import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import {
  LocalImReactionStateSchema,
  type LocalImChat,
  type LocalImPtsEvent,
  type LocalImPushEvent,
  type LocalImReactionState,
  type LocalImServiceStatus,
  type LocalImSessionRuntime,
  type LocalImStatus,
  type LocalImTopic,
} from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import { getErrorMessage } from '../../lib/bridge';
import { assertNever } from '../../lib/exhaustive';
import {
  EMPTY_MESSAGES,
  asRecord,
  bufferPendingReaction,
  clearRunningInChats,
  clearRunningInSessions,
  clearRunningInTopicsMap,
  groupAndSortTopics,
  hasRunningScopeForChat,
  hydratePendingReaction,
  isStreamingFrameStatus,
  isTerminalAssistantMessage,
  parseChatPayload,
  parseMessagePayload,
  parseTopicPayload,
  patchChatInList,
  patchScopeEntity,
  patchTopicInMap,
  pruneInactiveMessageScopes,
  pushBoundedPtsEvent,
  recordSeenMessageId,
  reduceChatsForMessage,
  reduceSessionForMessage,
  reduceSessionForStreamFrame,
  reduceTopicsForMessage,
  removeChatFromTopicsMap,
  upsertChatInList,
  upsertTopicInMap,
} from './im-pts-reducer';
import {
  applyRemoteImDraftUpdate,
  applyStreamFrameToMessages,
  chatScopeKey,
  reconcileCanonicalMessage,
  sortChatsTelegramStyle,
  type ImComposerCache,
  type ImDisplayMessage,
} from './im-ui-utils';

const SYNC_RETRY_DELAY_MS = 250;

export function drainBufferedPts(
  buffered: LocalImPtsEvent[],
  latestPtsRef: { current: number },
  applyEvent: (event: LocalImPtsEvent) => void,
): boolean {
  if (buffered.length === 0) return false;
  const pending = buffered.splice(0);
  pending.sort((a, b) => a.pts - b.pts);
  for (let i = 0; i < pending.length; i += 1) {
    const ev = pending[i]!;
    if (ev.pts <= latestPtsRef.current) continue;
    if (ev.pts === latestPtsRef.current + 1) {
      applyEvent(ev);
    } else {
      for (let j = i; j < pending.length; j += 1) {
        pushBoundedPtsEvent(buffered, pending[j]!);
      }
      return true;
    }
  }
  return false;
}

export interface UseImRealtimeSyncOptions {
  readonly api: SpacefoldDeskApi;
  readonly mountedRef: RefObject<boolean>;
  readonly isActiveRef: RefObject<boolean>;
  readonly chatsRef: RefObject<LocalImChat[]>;
  readonly topicsByChatIdRef: RefObject<Record<string, LocalImTopic[]>>;
  readonly messagesByScopeRef: RefObject<Record<string, readonly ImDisplayMessage[]>>;
  readonly selectedChatIdRef: MutableRefObject<string | null>;
  readonly selectedTopicIdRef: MutableRefObject<string | null>;
  readonly selectionTokenRef: MutableRefObject<number>;
  readonly composerCacheRef: RefObject<ImComposerCache>;
  readonly latestPtsRef: MutableRefObject<number>;
  readonly hasInitializedPtsRef: MutableRefObject<boolean>;
  readonly hydrateInFlightRef: RefObject<Promise<void> | null>;
  readonly bufferedPtsEventsRef: MutableRefObject<LocalImPtsEvent[]>;
  readonly seenMessageIdsRef: MutableRefObject<Set<string>>;
  readonly pendingReactionsByMsgIdRef: MutableRefObject<Map<string, LocalImReactionState>>;
  readonly streamingScopesRef: MutableRefObject<Set<string>>;
  readonly appliedTopicReadRef: MutableRefObject<
    Map<string, { readonly readSeq: number; readonly unreadCount: number }>
  >;
  readonly scopeAccessOrderRef: RefObject<string[]>;
  readonly setChats: Dispatch<SetStateAction<LocalImChat[]>>;
  readonly setHasHydratedChats: Dispatch<SetStateAction<boolean>>;
  readonly setTopicsByChatId: Dispatch<SetStateAction<Record<string, LocalImTopic[]>>>;
  readonly setSelectedChatId: Dispatch<SetStateAction<string | null>>;
  readonly setSelectedTopicId: Dispatch<SetStateAction<string | null>>;
  readonly clearForumExpandOverride: (chatId: string) => void;
  readonly setMessagesByScope: Dispatch<SetStateAction<Record<string, readonly ImDisplayMessage[]>>>;
  readonly setHasMoreByScope: Dispatch<SetStateAction<Record<string, boolean>>>;
  readonly setSessionByScope: Dispatch<SetStateAction<Record<string, LocalImSessionRuntime>>>;
  readonly setErrorBanner: Dispatch<SetStateAction<string | null>>;
  readonly setStatus: Dispatch<SetStateAction<LocalImStatus | null>>;
  readonly setServiceStatus: Dispatch<SetStateAction<LocalImServiceStatus | null>>;
  readonly touchScopeAccess: (scope: string) => void;
  readonly purgeChatLocalState: (chatId: string) => void;
  readonly applyReadCursorUpdate: (
    chatId: string,
    topicId: string | null,
    unreadCount: number,
    readSeq?: number,
  ) => void;
  readonly markScopeRead: (chatId: string, topicId: string | null, readSeq: number) => void;
  readonly loadTopicsForForum: (
    chatId: string,
    options?: { readonly silentError?: boolean },
  ) => Promise<LocalImTopic[]>;
  readonly loadMessagesForScope: (chatId: string, topicId: string | null) => Promise<boolean>;
  readonly hydrateChats: (preferredSelectChatId?: string | null) => Promise<void>;
}

export function useImRealtimeSync({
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
  setStatus,
  setServiceStatus,
  touchScopeAccess,
  purgeChatLocalState,
  applyReadCursorUpdate,
  markScopeRead,
  loadTopicsForForum,
  loadMessagesForScope,
  hydrateChats,
}: UseImRealtimeSyncOptions) {
  const syncInFlightRef = useRef<boolean>(false);
  const syncRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncIncrementalRef = useRef<() => Promise<void>>(async () => undefined);

  useEffect(() => {
    return () => {
      if (syncRetryTimerRef.current !== null) {
        clearTimeout(syncRetryTimerRef.current);
        syncRetryTimerRef.current = null;
      }
    };
  }, []);

  const applyPtsEvent = useCallback(
    (event: LocalImPtsEvent): void => {
      if (event.pts <= latestPtsRef.current) return;
      latestPtsRef.current = event.pts;

      const { eventType, chatId, topicId, payload } = event;
      switch (eventType) {
        case 'chat_upserted': {
          const chat = parseChatPayload(payload);
          if (chat) {
            setChats((prev) => upsertChatInList(prev, chat));
            if (chat.kind === 'forum' && !(chat.id in topicsByChatIdRef.current)) {
              void loadTopicsForForum(chat.id, { silentError: true });
            }
          }
          break;
        }
        case 'chat_deleted': {
          setChats((prev) => prev.filter((c) => c.id !== chatId));
          setTopicsByChatId((prev) => removeChatFromTopicsMap(prev, chatId));
          purgeChatLocalState(chatId);
          clearForumExpandOverride(chatId);
          if (selectedChatIdRef.current === chatId) {
            selectionTokenRef.current += 1;
            selectedChatIdRef.current = null;
            selectedTopicIdRef.current = null;
            setSelectedChatId(null);
            setSelectedTopicId(null);
          }
          break;
        }
        case 'topic_upserted': {
          const topic = parseTopicPayload(payload);
          if (topic) setTopicsByChatId((prev) => upsertTopicInMap(prev, topic));
          break;
        }
        case 'message_created':
        case 'message_updated': {
          const msg = parseMessagePayload(payload);
          if (!msg) break;
          const msgScope = chatScopeKey(msg.chatId, msg.topicId ?? null);
          const existingScopeMessages = messagesByScopeRef.current[msgScope];
          const prevMsg = existingScopeMessages?.find((m) => m.id === msg.id);
          const wasPendingUnifiedApproval = prevMsg?.card?.unifiedApproval?.status === 'pending';
          const alreadySeen =
            seenMessageIdsRef.current.has(msg.id) ||
            (existingScopeMessages?.some(
              (m) => m.id === msg.id && !m._isStreamPlaceholder && !m._optimistic,
            ) ??
              false);
          recordSeenMessageId(seenMessageIdsRef.current, msg.id);
          if (eventType === 'message_created') {
            appliedTopicReadRef.current.delete(msgScope);
          }

          const hydratedMsg = hydratePendingReaction(msg, pendingReactionsByMsgIdRef.current);
          touchScopeAccess(msgScope);
          const activeScopeSnap = selectedChatIdRef.current
            ? chatScopeKey(selectedChatIdRef.current, selectedTopicIdRef.current)
            : null;
          const protectedSnap = new Set(streamingScopesRef.current);
          const orderSnap = [...scopeAccessOrderRef.current];
          setMessagesByScope((prev) =>
            pruneInactiveMessageScopes(
              {
                ...prev,
                [msgScope]: reconcileCanonicalMessage(prev[msgScope] ?? EMPTY_MESSAGES, hydratedMsg, {
                  preserveLiveReaction: eventType === 'message_created',
                }),
              },
              activeScopeSnap,
              protectedSnap,
              orderSnap,
            ),
          );

          if (eventType === 'message_created' && msg.senderRole === 'user') {
            applyRemoteImDraftUpdate(
              composerCacheRef.current,
              msg.chatId,
              msg.topicId ?? null,
              '',
              null,
            );
          }

          const isTerminalAssistant = isTerminalAssistantMessage(msg);
          let nextChatRunning: boolean | undefined;
          if (isTerminalAssistant) {
            streamingScopesRef.current.delete(msgScope);
            nextChatRunning = hasRunningScopeForChat(streamingScopesRef.current, msg.chatId);
          }
          if (msg.card?.approval || isTerminalAssistant) {
            const stillStreaming = streamingScopesRef.current.has(msgScope);
            setSessionByScope((prev) =>
              reduceSessionForMessage(prev, msgScope, msg, isTerminalAssistant, stillStreaming),
            );
          }

          const isViewingThisScope =
            isActiveRef.current &&
            selectedChatIdRef.current === msg.chatId &&
            (selectedTopicIdRef.current ?? null) === (msg.topicId ?? null);
          if (isViewingThisScope && msg.seq > 0) {
            markScopeRead(msg.chatId, msg.topicId ?? null, msg.seq);
          }
          const shouldIncrementUnread =
            eventType === 'message_created' &&
            !alreadySeen &&
            !isViewingThisScope &&
            msg.senderRole !== 'user';

          const msgOptions = {
            isCreated: eventType === 'message_created',
            alreadySeen,
            wasPendingUnifiedApproval,
          };
          setChats((prev) =>
            reduceChatsForMessage(prev, msg, shouldIncrementUnread, nextChatRunning, msgOptions),
          );
          if (msg.topicId) {
            setTopicsByChatId((prev) =>
              reduceTopicsForMessage(prev, msg, shouldIncrementUnread, isTerminalAssistant, msgOptions),
            );
          }
          break;
        }
        case 'message_reaction': {
          const rec = asRecord(payload);
          const messageId = typeof rec?.messageId === 'string' ? rec.messageId : null;
          const parsedReaction = LocalImReactionStateSchema.safeParse(rec?.reactionState ?? null);
          if (messageId && parsedReaction.success) {
            const reactionState = parsedReaction.data;
            const scope = chatScopeKey(chatId, topicId ?? null);
            const inLoadedScope =
              messagesByScopeRef.current[scope]?.some((m) => m.id === messageId) ?? false;
            if (!seenMessageIdsRef.current.has(messageId) && !inLoadedScope) {
              bufferPendingReaction(pendingReactionsByMsgIdRef.current, messageId, reactionState);
            }
            setMessagesByScope((prev) => {
              const list = prev[scope];
              if (!list || !list.some((m) => m.id === messageId)) return prev;
              return {
                ...prev,
                [scope]: list.map((m) => (m.id === messageId ? { ...m, reactionState } : m)),
              };
            });
          }
          break;
        }
        case 'draft_updated': {
          const rec = asRecord(payload);
          const remoteText = typeof rec?.text === 'string' ? rec.text : '';
          applyRemoteImDraftUpdate(composerCacheRef.current, chatId, topicId ?? null, remoteText);
          const nextDraft = remoteText || null;
          patchScopeEntity(setChats, setTopicsByChatId, chatId, topicId ?? null, (entity) =>
            entity.draftText === nextDraft ? null : { ...entity, draftText: nextDraft },
          );
          break;
        }
        case 'read_updated': {
          const rec = asRecord(payload);
          const unreadCount = typeof rec?.unreadCount === 'number' ? rec.unreadCount : 0;
          const readSeq = typeof rec?.readSeq === 'number' ? rec.readSeq : undefined;
          applyReadCursorUpdate(chatId, topicId ?? null, unreadCount, readSeq);
          break;
        }
        default:
          assertNever(eventType, 'Unhandled LocalImPtsEventType');
      }
    },
    [
      appliedTopicReadRef,
      applyReadCursorUpdate,
      composerCacheRef,
      isActiveRef,
      latestPtsRef,
      markScopeRead,
      messagesByScopeRef,
      pendingReactionsByMsgIdRef,
      purgeChatLocalState,
      scopeAccessOrderRef,
      seenMessageIdsRef,
      selectedChatIdRef,
      selectedTopicIdRef,
      selectionTokenRef,
      setChats,
      clearForumExpandOverride,
      loadTopicsForForum,
      setMessagesByScope,
      setSelectedChatId,
      setSelectedTopicId,
      setSessionByScope,
      setTopicsByChatId,
      streamingScopesRef,
      topicsByChatIdRef,
      touchScopeAccess,
    ],
  );

  const syncIncremental = useCallback(async (): Promise<void> => {
    if (syncInFlightRef.current) return;
    if (syncRetryTimerRef.current !== null) {
      clearTimeout(syncRetryTimerRef.current);
      syncRetryTimerRef.current = null;
    }
    syncInFlightRef.current = true;
    let scheduleRetry = false;
    try {
      let needsAnotherPass = true;
      let passCount = 0;
      while (needsAnotherPass && passCount < 4 && mountedRef.current) {
        needsAnotherPass = false;
        passCount += 1;
        const res = await api.im.sync(latestPtsRef.current);
        if (!mountedRef.current) return;
        if (!res.ok) {
          setErrorBanner(res.message);
          return;
        }
        if (res.fullResyncRequired && res.snapshot) {
          latestPtsRef.current = res.latestPts;
          hasInitializedPtsRef.current = true;
          streamingScopesRef.current.clear();
          appliedTopicReadRef.current.clear();
          setChats(sortChatsTelegramStyle(res.snapshot.chats));
          setHasHydratedChats(true);
          setTopicsByChatId(groupAndSortTopics(res.snapshot.topics));
          for (const chat of res.snapshot.chats) {
            applyRemoteImDraftUpdate(composerCacheRef.current, chat.id, null, chat.draftText ?? '');
          }
          for (const topic of res.snapshot.topics) {
            applyRemoteImDraftUpdate(composerCacheRef.current, topic.chatId, topic.id, topic.draftText ?? '');
          }
          const activeScopeKey = selectedChatIdRef.current
            ? chatScopeKey(selectedChatIdRef.current, selectedTopicIdRef.current)
            : null;
          setMessagesByScope((prev) =>
            activeScopeKey && prev[activeScopeKey] ? { [activeScopeKey]: prev[activeScopeKey]! } : {},
          );
          setHasMoreByScope({});
          if (selectedChatIdRef.current) {
            void loadMessagesForScope(selectedChatIdRef.current, selectedTopicIdRef.current);
          }
        } else {
          for (const ev of res.events) {
            applyPtsEvent(ev);
          }
          if (res.latestPts > latestPtsRef.current) {
            latestPtsRef.current = res.latestPts;
          }
        }
        if (drainBufferedPts(bufferedPtsEventsRef.current, latestPtsRef, applyPtsEvent)) {
          needsAnotherPass = true;
        }
      }
      if (needsAnotherPass && mountedRef.current) {
        scheduleRetry = true;
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        setErrorBanner(getErrorMessage(error, '同步消息增量失败'));
      }
    } finally {
      syncInFlightRef.current = false;
      if (scheduleRetry && mountedRef.current) {
        syncRetryTimerRef.current = setTimeout(() => {
          syncRetryTimerRef.current = null;
          if (mountedRef.current) {
            void syncIncrementalRef.current();
          }
        }, SYNC_RETRY_DELAY_MS);
      }
    }
  }, [
    api.im,
    appliedTopicReadRef,
    applyPtsEvent,
    bufferedPtsEventsRef,
    composerCacheRef,
    hasInitializedPtsRef,
    latestPtsRef,
    loadMessagesForScope,
    mountedRef,
    selectedChatIdRef,
    selectedTopicIdRef,
    setChats,
    setErrorBanner,
    setHasHydratedChats,
    setHasMoreByScope,
    setMessagesByScope,
    setTopicsByChatId,
    streamingScopesRef,
  ]);
  syncIncrementalRef.current = syncIncremental;

  // Subscribe to realtime bridge push events
  useEffect(() => {
    const unsubscribe = api.im.onEvent((event: LocalImPushEvent) => {
      if (!mountedRef.current) return;
      switch (event.type) {
        case 'im_status': {
          setStatus(event.status);
          if (!event.status.connected) {
            streamingScopesRef.current.clear();
            setChats(clearRunningInChats);
            setTopicsByChatId(clearRunningInTopicsMap);
            setSessionByScope(clearRunningInSessions);
          } else if (chatsRef.current.length === 0) {
            void hydrateChats();
          }
          break;
        }
        case 'im_service':
          setServiceStatus(event.service);
          break;
        case 'im_ready':
          if (chatsRef.current.length === 0) {
            void hydrateChats();
          } else if (event.latestPts !== latestPtsRef.current) {
            void syncIncremental();
          }
          break;
        case 'im_pts':
          if (
            syncInFlightRef.current ||
            hydrateInFlightRef.current !== null ||
            !hasInitializedPtsRef.current
          ) {
            pushBoundedPtsEvent(bufferedPtsEventsRef.current, event.event);
          } else if (event.event.pts > latestPtsRef.current + 1) {
            pushBoundedPtsEvent(bufferedPtsEventsRef.current, event.event);
            void syncIncremental();
          } else if (event.event.pts > latestPtsRef.current) {
            applyPtsEvent(event.event);
          }
          break;
        case 'im_stream': {
          const { frame } = event;
          const scope = chatScopeKey(frame.chatId, frame.topicId ?? null);
          const isStreaming = isStreamingFrameStatus(frame.status);
          if (isStreaming) {
            streamingScopesRef.current.add(scope);
          } else {
            streamingScopesRef.current.delete(scope);
          }

          touchScopeAccess(scope);
          const activeScopeSnap = selectedChatIdRef.current
            ? chatScopeKey(selectedChatIdRef.current, selectedTopicIdRef.current)
            : null;
          const protectedSnap = new Set(streamingScopesRef.current);
          const orderSnap = [...scopeAccessOrderRef.current];
          setMessagesByScope((prev) => {
            const prevList = prev[scope] ?? EMPTY_MESSAGES;
            const nextList = applyStreamFrameToMessages(prevList, frame);
            if (nextList === prevList) return prev;
            return pruneInactiveMessageScopes(
              { ...prev, [scope]: nextList },
              activeScopeSnap,
              protectedSnap,
              orderSnap,
            );
          });
          setSessionByScope((prev) => reduceSessionForStreamFrame(prev, scope, frame, isStreaming));

          const chatStillRunning = hasRunningScopeForChat(streamingScopesRef.current, frame.chatId);
          setChats((prev) =>
            patchChatInList(prev, frame.chatId, (c) =>
              c.isRunning === chatStillRunning ? null : { ...c, isRunning: chatStillRunning },
            ),
          );
          if (frame.topicId) {
            setTopicsByChatId((prev) =>
              patchTopicInMap(prev, frame.chatId, frame.topicId!, (t) =>
                t.isRunning === isStreaming ? null : { ...t, isRunning: isStreaming },
              ),
            );
          }
          break;
        }
        case 'im_navigate':
        case 'im_slack_bridge':
          break;
        default:
          assertNever(event, 'Unhandled LocalImPushEvent');
      }
    });
    return unsubscribe;
  }, [
    api.im,
    applyPtsEvent,
    bufferedPtsEventsRef,
    chatsRef,
    hasInitializedPtsRef,
    hydrateChats,
    hydrateInFlightRef,
    latestPtsRef,
    mountedRef,
    scopeAccessOrderRef,
    selectedChatIdRef,
    selectedTopicIdRef,
    setChats,
    setMessagesByScope,
    setServiceStatus,
    setSessionByScope,
    setStatus,
    setTopicsByChatId,
    streamingScopesRef,
    syncIncremental,
    touchScopeAccess,
  ]);

  return { applyPtsEvent, syncIncremental };
}
