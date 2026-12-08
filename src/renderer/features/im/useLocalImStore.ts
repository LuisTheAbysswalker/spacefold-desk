import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LocalImChatSchema,
  LocalImMessageSchema,
  LocalImReactionStateSchema,
  LocalImTopicSchema,
  type LocalImActionPayload,
  type LocalImAttachment,
  type LocalImChat,
  type LocalImCreateChatInput,
  type LocalImCreateTopicInput,
  type LocalImFolder,
  type LocalImMessage,
  type LocalImPtsEvent,
  type LocalImPushEvent,
  type LocalImReactionState,
  type LocalImSearchResultItem,
  type LocalImServiceStatus,
  type LocalImSessionRuntime,
  type LocalImStatus,
  type LocalImTopic,
  type SpacefoldDeskApi,
} from '../../../shared/types';
import type { StatusTone } from '../../components/ui';
import { createClientId, getErrorMessage } from '../../lib/bridge';
import { assertNever } from '../../lib/exhaustive';
import type { CachedImImage } from './ImMessageBubble';
import { formatImPlainPreview } from './im-markdown';
import {
  applyRemoteImDraftUpdate,
  applyStreamFrameToMessages,
  chatScopeKey,
  createImComposerCache,
  flushAllPendingImDrafts,
  getDraftEntry,
  insertOptimisticUserMessage,
  markOptimisticMessageFailed,
  notifyImComposerCache,
  reconcileCanonicalMessage,
  sortChatsTelegramStyle,
  sortTopicsTelegramStyle,
  type ImComposerCache,
  type ImDisplayMessage,
  type ImFolderCounts,
} from './im-ui-utils';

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

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null ? (val as Record<string, unknown>) : null;
}

function parseChatPayload(payload: unknown): LocalImChat | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  const candidate = 'chat' in rec ? rec.chat : rec;
  const parsed = LocalImChatSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function parseTopicPayload(payload: unknown): LocalImTopic | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  const candidate = 'topic' in rec ? rec.topic : rec;
  const parsed = LocalImTopicSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function parseMessagePayload(payload: unknown): LocalImMessage | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  const candidate = 'message' in rec ? rec.message : rec;
  const parsed = LocalImMessageSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function areStringRecordsEqual(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function useLocalImStore({
  api,
  isActive,
  focusTarget,
  onClearFocusTarget,
  onUnreadTotalChange,
  onNotify,
}: UseLocalImStoreOptions) {
  const [status, setStatus] = useState<LocalImStatus | null>(null);
  const [serviceStatus, setServiceStatus] = useState<LocalImServiceStatus | null>(null);
  const [serviceActionBusy, setServiceActionBusy] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [reconnecting, setReconnecting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [activeFolder, setActiveFolder] = useState<LocalImFolder>('all');
  const [chats, setChats] = useState<LocalImChat[]>([]);
  const [hasHydratedChats, setHasHydratedChats] = useState(false);
  const [topicsByChatId, setTopicsByChatId] = useState<Record<string, LocalImTopic[]>>({});
  const [loadingChats, setLoadingChats] = useState(false);
  const [loadingTopics, setLoadingTopics] = useState(false);

  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null);
  const [drilledForumChatId, setDrilledForumChatId] = useState<string | null>(null);

  const [messagesByScope, setMessagesByScope] = useState<Record<string, ImDisplayMessage[]>>({});
  const [hasMoreByScope, setHasMoreByScope] = useState<Record<string, boolean>>({});
  const [sessionByScope, setSessionByScope] = useState<Record<string, LocalImSessionRuntime>>({});
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [ftsMode, setFtsMode] = useState(false);
  const [ftsLoading, setFtsLoading] = useState(false);
  const [ftsResults, setFtsResults] = useState<LocalImSearchResultItem[]>([]);
  const [ftsError, setFtsError] = useState<string | null>(null);
  const [highlightState, setHighlightState] = useState<{
    readonly id: string | null;
    readonly nonce: number;
  }>({ id: null, nonce: 0 });

  // Parent-owned persistent refs (PITFALLS.md compliance)
  const composerCacheRef = useRef<ImComposerCache>(createImComposerCache());
  const imageCacheRef = useRef<Map<string, CachedImImage>>(new Map());
  const [localDraftTextByScope, setLocalDraftTextByScope] = useState<Record<string, string>>({});

  // Sync & race-control refs
  const latestPtsRef = useRef<number>(0);
  const syncInFlightRef = useRef<boolean>(false);
  const bufferedPtsEventsRef = useRef<LocalImPtsEvent[]>([]);
  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const pendingReactionsByMsgIdRef = useRef<Map<string, LocalImReactionState>>(new Map());
  const streamingScopesRef = useRef<Set<string>>(new Set());
  const selectionTokenRef = useRef<number>(0);

  const mountedRef = useRef(true);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const selectedChatIdRef = useRef<string | null>(selectedChatId);
  selectedChatIdRef.current = selectedChatId;
  const selectedTopicIdRef = useRef<string | null>(selectedTopicId);
  selectedTopicIdRef.current = selectedTopicId;
  const chatsRef = useRef<LocalImChat[]>(chats);
  chatsRef.current = chats;
  const messagesByScopeRef = useRef<Record<string, ImDisplayMessage[]>>(messagesByScope);
  messagesByScopeRef.current = messagesByScope;
  const loadingEarlierRef = useRef<boolean>(loadingEarlier);
  loadingEarlierRef.current = loadingEarlier;
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadScopeSeqRef = useRef<number>(0);
  const ftsSeqRef = useRef<number>(0);

  // Keep lightweight draft preview map synced with shallow-equality guard (avoids re-render storms)
  // Stores explicit '' for cleared scopes so sidebar never falls back to stale server draftText.
  useEffect(() => {
    const cache = composerCacheRef.current;
    const syncDraftPreviews = (): void => {
      const next: Record<string, string> = {};
      for (const [key, entry] of Object.entries(cache.draftsByScope)) {
        next[key] = entry.text;
      }
      setLocalDraftTextByScope((prev) => (areStringRecordsEqual(prev, next) ? prev : next));
    };
    cache.listeners.add(syncDraftPreviews);
    return () => {
      cache.listeners.delete(syncDraftPreviews);
    };
  }, []);

  // Flush all pending draft timers on unmount
  useEffect(() => {
    mountedRef.current = true;
    const cache = composerCacheRef.current;
    return () => {
      mountedRef.current = false;
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
      }
      flushAllPendingImDrafts(api.im, cache);
    };
  }, [api.im]);

  const highlightMessage = useCallback((messageId: string): void => {
    setHighlightState((prev) => ({ id: messageId, nonce: prev.nonce + 1 }));
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      if (mountedRef.current) {
        setHighlightState((prev) => ({ id: null, nonce: prev.nonce }));
      }
    }, 2400);
  }, []);

  const markScopeRead = useCallback(
    (chatId: string, topicId: string | null, readSeq: number): void => {
      if (readSeq <= 0) return;
      void api.im
        .markRead({
          chatId,
          topicId: topicId ?? undefined,
          readSeq,
        })
        .then((res) => {
          if (!mountedRef.current) return;
          if (!res.ok) {
            return;
          }
          if (topicId) {
            setTopicsByChatId((prev) => {
              const list = prev[chatId];
              if (!list) return prev;
              return {
                ...prev,
                [chatId]: list.map((t) =>
                  t.id === topicId ? { ...t, unreadCount: res.unreadCount, readSeq } : t,
                ),
              };
            });
          } else {
            setChats((prev) =>
              prev.map((c) =>
                c.id === chatId ? { ...c, unreadCount: res.unreadCount, readSeq } : c,
              ),
            );
          }
        })
        .catch(() => undefined);
    },
    [api.im],
  );

  const loadTopicsForForum = useCallback(
    async (chatId: string): Promise<LocalImTopic[]> => {
      setLoadingTopics(true);
      try {
        const res = await api.im.listTopics(chatId);
        if (!mountedRef.current) return [];
        if (res.ok) {
          const sorted = sortTopicsTelegramStyle(res.topics);
          setTopicsByChatId((prev) => ({ ...prev, [chatId]: sorted }));
          for (const topic of sorted) {
            if (topic.draftText) {
              applyRemoteImDraftUpdate(
                composerCacheRef.current,
                chatId,
                topic.id,
                topic.draftText,
              );
            }
          }
          return sorted;
        }
        setErrorBanner(res.message);
        return [];
      } catch (error: unknown) {
        if (mountedRef.current) {
          setErrorBanner(getErrorMessage(error, '加载专题列表失败'));
        }
        return [];
      } finally {
        if (mountedRef.current) {
          setLoadingTopics(false);
        }
      }
    },
    [api.im],
  );

  // Returns true if this load completed as the current request (not superseded)
  const loadMessagesForScope = useCallback(
    async (chatId: string, topicId: string | null): Promise<boolean> => {
      const seq = ++loadScopeSeqRef.current;
      const scope = chatScopeKey(chatId, topicId);
      setLoadingMessages(true);
      try {
        const res = await api.im.getMessages({
          chatId,
          topicId: topicId ?? undefined,
          limit: 60,
        });
        if (!mountedRef.current || loadScopeSeqRef.current !== seq) return false;
        if (res.ok) {
          // NOTE: Do NOT advance latestPtsRef from single-scope HTTP getMessages (U1)
          for (const msg of res.messages) {
            seenMessageIdsRef.current.add(msg.id);
          }
          // Merge into existing scope list so in-flight SSE messages & earlier pages survive (U5),
          // while pruning any stale terminal ephemeral placeholders that never got a canonical row.
          setMessagesByScope((prev) => {
            let merged: ImDisplayMessage[] = (prev[scope] ?? []).filter(
              (m) => !(m._isStreamPlaceholder && m.status !== 'streaming'),
            );
            for (const msg of res.messages) {
              const bufferedReaction = pendingReactionsByMsgIdRef.current.get(msg.id);
              const hydratedMsg =
                bufferedReaction !== undefined && msg.reactionState === null
                  ? { ...msg, reactionState: bufferedReaction }
                  : msg;
              if (bufferedReaction !== undefined) {
                pendingReactionsByMsgIdRef.current.delete(msg.id);
              }
              merged = reconcileCanonicalMessage(merged, hydratedMsg);
            }
            return { ...prev, [scope]: merged };
          });
          setHasMoreByScope((prev) => ({
            ...prev,
            [scope]: prev[scope] === false ? false : res.hasMore,
          }));
          setSessionByScope((prev) => ({ ...prev, [scope]: res.session }));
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
    [api.im, markScopeRead],
  );

  const hydrateChats = useCallback(
    async (preferredSelectChatId?: string | null): Promise<void> => {
      const bootToken = selectionTokenRef.current;
      setLoadingChats(true);
      try {
        const res = await api.im.listChats('all');
        if (!mountedRef.current) return;
        if (res.ok) {
          // Advance cursor to snapshot's latestPts so reconnect/cold hydrate never double-counts via sync
          latestPtsRef.current = Math.max(latestPtsRef.current, res.latestPts);
          const sorted = sortChatsTelegramStyle(res.chats);
          setChats(sorted);
          setHasHydratedChats(true);
          for (const chat of sorted) {
            if (chat.draftText) {
              applyRemoteImDraftUpdate(composerCacheRef.current, chat.id, null, chat.draftText);
            }
          }
          setErrorBanner(null);

          // Respect any user/notification selection that occurred while listChats was in flight (U4)
          if (selectionTokenRef.current !== bootToken) {
            return;
          }

          const currentSelected = preferredSelectChatId ?? selectedChatIdRef.current;
          const stillExists = currentSelected && sorted.some((c) => c.id === currentSelected);
          if (!stillExists && sorted.length > 0) {
            const mainOrFirst =
              sorted.find((c) => c.id === 'assistant:main') ??
              sorted.find((c) => c.kind !== 'forum') ??
              sorted[0]!;
            const nextToken = ++selectionTokenRef.current;
            selectedChatIdRef.current = mainOrFirst.id;
            setSelectedChatId(mainOrFirst.id);
            if (mainOrFirst.kind === 'forum') {
              setDrilledForumChatId(mainOrFirst.id);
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
              setDrilledForumChatId(null);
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
        if (mountedRef.current) {
          setLoadingChats(false);
        }
      }
    },
    [api.im, loadMessagesForScope, loadTopicsForForum],
  );

  const applyPtsEvent = useCallback(
    (event: LocalImPtsEvent): void => {
      // Strict monotonic pts dedupe (U1): never apply the same or older event twice
      if (event.pts <= latestPtsRef.current) {
        return;
      }
      latestPtsRef.current = event.pts;

      const { eventType, chatId, topicId, payload } = event;

      switch (eventType) {
        case 'chat_upserted': {
          const chat = parseChatPayload(payload);
          if (chat) {
            setChats((prev) => {
              const exists = prev.some((c) => c.id === chat.id);
              const next = exists
                ? prev.map((c) => (c.id === chat.id ? chat : c))
                : [chat, ...prev];
              return sortChatsTelegramStyle(next);
            });
          }
          break;
        }

        case 'chat_deleted': {
          setChats((prev) => prev.filter((c) => c.id !== chatId));
          setTopicsByChatId((prev) => {
            if (!(chatId in prev)) return prev;
            const next = { ...prev };
            delete next[chatId];
            return next;
          });
          if (selectedChatIdRef.current === chatId) {
            selectionTokenRef.current += 1;
            selectedChatIdRef.current = null;
            selectedTopicIdRef.current = null;
            setSelectedChatId(null);
            setSelectedTopicId(null);
            setDrilledForumChatId(null);
          }
          break;
        }

        case 'topic_upserted': {
          const topic = parseTopicPayload(payload);
          if (topic) {
            setTopicsByChatId((prev) => {
              const list = prev[topic.chatId] ?? [];
              const exists = list.some((t) => t.id === topic.id);
              const next = exists
                ? list.map((t) => (t.id === topic.id ? topic : t))
                : [topic, ...list];
              return { ...prev, [topic.chatId]: sortTopicsTelegramStyle(next) };
            });
          }
          break;
        }

        case 'message_created':
        case 'message_updated': {
          const msg = parseMessagePayload(payload);
          if (msg) {
            const msgScope = chatScopeKey(msg.chatId, msg.topicId ?? null);
            const alreadySeen =
              seenMessageIdsRef.current.has(msg.id) ||
              (messagesByScopeRef.current[msgScope]?.some(
                (m) => m.id === msg.id && !m._isStreamPlaceholder && !m._optimistic,
              ) ??
                false);
            seenMessageIdsRef.current.add(msg.id);

            const bufferedReaction = pendingReactionsByMsgIdRef.current.get(msg.id);
            const hydratedMsg =
              bufferedReaction !== undefined && msg.reactionState === null
                ? { ...msg, reactionState: bufferedReaction }
                : msg;
            if (bufferedReaction !== undefined) {
              pendingReactionsByMsgIdRef.current.delete(msg.id);
            }

            setMessagesByScope((prev) => {
              const existing = prev[msgScope] ?? [];
              return {
                ...prev,
                [msgScope]: reconcileCanonicalMessage(existing, hydratedMsg),
              };
            });

            // Clear streaming lock if canonical assistant message (or abort system pill) reached terminal status
            const isTerminalAssistant =
              (msg.senderRole === 'assistant' &&
                (msg.status === 'final' || msg.status === 'aborted' || msg.status === 'failed')) ||
              (msg.senderRole === 'system' && msg.status === 'aborted');
            let nextChatRunning: boolean | undefined;
            if (isTerminalAssistant && streamingScopesRef.current.has(msgScope)) {
              streamingScopesRef.current.delete(msgScope);
              const chatPrefix = `${msg.chatId}::`;
              nextChatRunning = Array.from(streamingScopesRef.current).some((s) =>
                s.startsWith(chatPrefix),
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

            setChats((prev) =>
              sortChatsTelegramStyle(
                prev.map((c) => {
                  if (c.id !== msg.chatId) return c;
                  return {
                    ...c,
                    lastSeq: Math.max(c.lastSeq, msg.seq),
                    lastMessagePreview: formatImPlainPreview(msg.textMd) || c.lastMessagePreview,
                    lastMessageAt: msg.createdAt,
                    unreadCount: shouldIncrementUnread ? c.unreadCount + 1 : c.unreadCount,
                    isRunning: nextChatRunning !== undefined ? nextChatRunning : c.isRunning,
                    hasPendingApproval:
                      msg.card?.approval?.status === 'pending'
                        ? true
                        : msg.card?.approval
                          ? false
                          : c.hasPendingApproval,
                  };
                }),
              ),
            );

            if (msg.topicId) {
              setTopicsByChatId((prev) => {
                const list = prev[msg.chatId];
                if (!list) return prev;
                return {
                  ...prev,
                  [msg.chatId]: sortTopicsTelegramStyle(
                    list.map((t) => {
                      if (t.id !== msg.topicId) return t;
                      return {
                        ...t,
                        lastSeq: Math.max(t.lastSeq, msg.seq),
                        lastMessagePreview:
                          formatImPlainPreview(msg.textMd) || t.lastMessagePreview,
                        lastMessageAt: msg.createdAt,
                        unreadCount: shouldIncrementUnread ? t.unreadCount + 1 : t.unreadCount,
                        isRunning: isTerminalAssistant ? false : t.isRunning,
                        hasPendingApproval:
                          msg.card?.approval?.status === 'pending'
                            ? true
                            : msg.card?.approval
                              ? false
                              : t.hasPendingApproval,
                      };
                    }),
                  ),
                };
              });
            }
          }
          break;
        }

        case 'message_reaction': {
          const rec = asRecord(payload);
          const messageId = typeof rec?.messageId === 'string' ? rec.messageId : null;
          const parsedReaction = LocalImReactionStateSchema.safeParse(
            rec?.reactionState ?? null,
          );
          if (messageId && parsedReaction.success) {
            const reactionState = parsedReaction.data;
            const scope = chatScopeKey(chatId, topicId ?? null);
            setMessagesByScope((prev) => {
              const list = prev[scope];
              if (!list || !list.some((m) => m.id === messageId)) {
                pendingReactionsByMsgIdRef.current.set(messageId, reactionState);
                if (pendingReactionsByMsgIdRef.current.size > 64) {
                  const oldest = pendingReactionsByMsgIdRef.current.keys().next().value;
                  if (oldest !== undefined) {
                    pendingReactionsByMsgIdRef.current.delete(oldest);
                  }
                }
                return prev;
              }
              pendingReactionsByMsgIdRef.current.delete(messageId);
              return {
                ...prev,
                [scope]: list.map((m) =>
                  m.id === messageId ? { ...m, reactionState } : m,
                ),
              };
            });
          }
          break;
        }

        case 'draft_updated': {
          const rec = asRecord(payload);
          const remoteText = typeof rec?.text === 'string' ? rec.text : '';
          applyRemoteImDraftUpdate(composerCacheRef.current, chatId, topicId ?? null, remoteText);
          // Sync entity draftText so sidebar preview never displays stale draft after clear/send
          if (topicId) {
            setTopicsByChatId((prev) => {
              const list = prev[chatId];
              if (!list) return prev;
              return {
                ...prev,
                [chatId]: list.map((t) =>
                  t.id === topicId ? { ...t, draftText: remoteText || null } : t,
                ),
              };
            });
          } else {
            setChats((prev) =>
              prev.map((c) =>
                c.id === chatId ? { ...c, draftText: remoteText || null } : c,
              ),
            );
          }
          break;
        }

        case 'read_updated': {
          const rec = asRecord(payload);
          const unreadCount = typeof rec?.unreadCount === 'number' ? rec.unreadCount : 0;
          const readSeq = typeof rec?.readSeq === 'number' ? rec.readSeq : undefined;
          if (topicId) {
            setTopicsByChatId((prev) => {
              const list = prev[chatId];
              if (!list) return prev;
              return {
                ...prev,
                [chatId]: list.map((t) =>
                  t.id === topicId
                    ? { ...t, unreadCount, readSeq: readSeq ?? t.readSeq }
                    : t,
                ),
              };
            });
          } else {
            setChats((prev) =>
              prev.map((c) =>
                c.id === chatId
                  ? { ...c, unreadCount, readSeq: readSeq ?? c.readSeq }
                  : c,
              ),
            );
          }
          break;
        }

        default:
          assertNever(eventType, 'Unhandled LocalImPtsEventType');
      }
    },
    [markScopeRead],
  );

  // Single-flight incremental sync with event buffering during in-flight requests (U1)
  const syncIncremental = useCallback(async (): Promise<void> => {
    if (syncInFlightRef.current) {
      return;
    }
    syncInFlightRef.current = true;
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
          setChats(sortChatsTelegramStyle(res.snapshot.chats));
          setHasHydratedChats(true);
          const grouped: Record<string, LocalImTopic[]> = {};
          for (const t of res.snapshot.topics) {
            if (!grouped[t.chatId]) grouped[t.chatId] = [];
            grouped[t.chatId]!.push(t);
          }
          for (const key of Object.keys(grouped)) {
            grouped[key] = sortTopicsTelegramStyle(grouped[key]!);
          }
          setTopicsByChatId(grouped);
          // Drop stale cached messages for non-active scopes so switching loads a contiguous page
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

        // Drain any SSE events buffered while sync was in flight
        if (bufferedPtsEventsRef.current.length > 0) {
          const pending = bufferedPtsEventsRef.current.splice(0);
          pending.sort((a, b) => a.pts - b.pts);
          for (const ev of pending) {
            if (ev.pts <= latestPtsRef.current) {
              continue;
            }
            if (ev.pts === latestPtsRef.current + 1) {
              applyPtsEvent(ev);
            } else {
              needsAnotherPass = true;
              break;
            }
          }
        }
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        setErrorBanner(getErrorMessage(error, '同步消息增量失败'));
      }
    } finally {
      syncInFlightRef.current = false;
    }
  }, [api.im, applyPtsEvent, loadMessagesForScope]);

  // Initial bootstrap load
  useEffect(() => {
    let active = true;
    setInitialLoading(true);
    void api.im
      .getServiceStatus?.()
      .then((svc) => {
        if (active) {
          setServiceStatus(svc);
        }
      })
      .catch(() => undefined);
    void api.im
      .getStatus()
      .then(async (initialStatus) => {
        if (!active) return;
        setStatus(initialStatus);
        if (initialStatus.connected) {
          await hydrateChats();
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        setErrorBanner(getErrorMessage(error, '读取 Agent IM 状态失败'));
      })
      .finally(() => {
        if (active) {
          setInitialLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [api.im, hydrateChats]);

  // Subscribe to realtime bridge push events
  useEffect(() => {
    const unsubscribe = api.im.onEvent((event: LocalImPushEvent) => {
      if (!mountedRef.current) return;
      switch (event.type) {
        case 'im_status': {
          setStatus(event.status);
          if (event.status.connected && chatsRef.current.length === 0) {
            void hydrateChats();
          }
          break;
        }
        case 'im_service': {
          setServiceStatus(event.service);
          break;
        }
        case 'im_ready': {
          if (chatsRef.current.length === 0) {
            void hydrateChats();
          } else if (event.latestPts !== latestPtsRef.current) {
            void syncIncremental();
          }
          break;
        }
        case 'im_pts': {
          if (syncInFlightRef.current) {
            bufferedPtsEventsRef.current.push(event.event);
          } else if (event.event.pts <= latestPtsRef.current) {
            // Already applied
          } else if (latestPtsRef.current > 0 && event.event.pts > latestPtsRef.current + 1) {
            bufferedPtsEventsRef.current.push(event.event);
            void syncIncremental();
          } else {
            applyPtsEvent(event.event);
          }
          break;
        }
        case 'im_stream': {
          const { frame } = event;
          const scope = chatScopeKey(frame.chatId, frame.topicId ?? null);
          setMessagesByScope((prev) => ({
            ...prev,
            [scope]: applyStreamFrameToMessages(prev[scope] ?? [], frame),
          }));
          const isStreaming =
            frame.status !== 'final' &&
            frame.status !== 'completed' &&
            frame.status !== 'failed' &&
            frame.status !== 'aborted';

          if (isStreaming) {
            streamingScopesRef.current.add(scope);
          } else {
            streamingScopesRef.current.delete(scope);
          }

          // Multi-topic safe running check (m7): chat stays running if ANY other topic is streaming
          const chatPrefix = `${frame.chatId}::`;
          const chatStillRunning = Array.from(streamingScopesRef.current).some((s) =>
            s.startsWith(chatPrefix),
          );

          setChats((prev) =>
            prev.map((c) =>
              c.id === frame.chatId && c.isRunning !== chatStillRunning
                ? { ...c, isRunning: chatStillRunning }
                : c,
            ),
          );
          if (frame.topicId) {
            setTopicsByChatId((prev) => {
              const list = prev[frame.chatId];
              if (!list) return prev;
              return {
                ...prev,
                [frame.chatId]: list.map((t) =>
                  t.id === frame.topicId && t.isRunning !== isStreaming
                    ? { ...t, isRunning: isStreaming }
                    : t,
                ),
              };
            });
          }
          break;
        }
        case 'im_navigate':
          // Routed centrally through App.tsx -> focusTarget prop so tab switch & scroll happen once
          break;
        default:
          assertNever(event, 'Unhandled LocalImPushEvent');
      }
    });
    return unsubscribe;
  }, [api.im, applyPtsEvent, hydrateChats, syncIncremental]);

  // Handle focusTarget forwarded from App.tsx (e.g. macOS notification click)
  useEffect(() => {
    if (!focusTarget) return;
    const selToken = ++selectionTokenRef.current;
    selectedChatIdRef.current = focusTarget.chatId;
    selectedTopicIdRef.current = focusTarget.topicId ?? null;
    setSelectedChatId(focusTarget.chatId);
    setSelectedTopicId(focusTarget.topicId ?? null);
    if (focusTarget.topicId) {
      setDrilledForumChatId(focusTarget.chatId);
      void loadTopicsForForum(focusTarget.chatId);
    } else {
      setDrilledForumChatId(null);
    }
    const targetMessageId = focusTarget.messageId ?? null;
    void loadMessagesForScope(focusTarget.chatId, focusTarget.topicId ?? null).then((loaded) => {
      if (loaded && targetMessageId && mountedRef.current && selectionTokenRef.current === selToken) {
        highlightMessage(targetMessageId);
      }
    });
    onClearFocusTarget();
  }, [focusTarget, highlightMessage, loadMessagesForScope, loadTopicsForForum, onClearFocusTarget]);

  // Debounced FTS5 search
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!ftsMode || trimmed.length === 0) {
      setFtsResults([]);
      setFtsError(null);
      setFtsLoading(false);
      return undefined;
    }
    const reqSeq = ++ftsSeqRef.current;
    setFtsLoading(true);
    setFtsError(null);
    const timer = setTimeout(() => {
      void api.im
        .search({ q: trimmed, limit: 30 })
        .then((res) => {
          if (!mountedRef.current || ftsSeqRef.current !== reqSeq) return;
          if (res.ok) {
            setFtsResults(res.results);
          } else {
            setFtsError(res.message);
          }
        })
        .catch((error: unknown) => {
          if (!mountedRef.current || ftsSeqRef.current !== reqSeq) return;
          setFtsError(getErrorMessage(error, '全文搜索失败'));
        })
        .finally(() => {
          if (mountedRef.current && ftsSeqRef.current === reqSeq) {
            setFtsLoading(false);
          }
        });
    }, 260);
    return () => clearTimeout(timer);
  }, [api.im, ftsMode, searchQuery]);

  // Folder counts & total unread badge propagation (only after chats have hydrated!)
  const folderCounts = useMemo<ImFolderCounts>(() => {
    let all = 0;
    let chatsCount = 0;
    let topicsCount = 0;
    let channelsCount = 0;
    const approvalByFolder: Record<LocalImFolder, boolean> = {
      all: false,
      chats: false,
      topics: false,
      channels: false,
    };
    for (const chat of chats) {
      all += chat.unreadCount;
      if (chat.folder === 'chats') chatsCount += chat.unreadCount;
      if (chat.folder === 'topics') topicsCount += chat.unreadCount;
      if (chat.folder === 'channels') channelsCount += chat.unreadCount;
      if (chat.hasPendingApproval) {
        approvalByFolder.all = true;
        approvalByFolder[chat.folder] = true;
      }
    }
    return {
      all,
      chats: chatsCount,
      topics: topicsCount,
      channels: channelsCount,
      approvalByFolder,
    };
  }, [chats]);

  useEffect(() => {
    if (hasHydratedChats && onUnreadTotalChange) {
      onUnreadTotalChange(folderCounts.all);
    }
  }, [folderCounts.all, hasHydratedChats, onUnreadTotalChange]);

  // Selection handlers (guarded with monotonic selectionTokenRef for U4 fast-switch safety)
  const handleSelectChat = useCallback(
    async (chatId: string): Promise<void> => {
      const selToken = ++selectionTokenRef.current;
      const target = chatsRef.current.find((c) => c.id === chatId);
      selectedChatIdRef.current = chatId;
      setSelectedChatId(chatId);
      if (target?.kind === 'forum') {
        setDrilledForumChatId(chatId);
        selectedTopicIdRef.current = null;
        setSelectedTopicId(null);
        const topics = await loadTopicsForForum(chatId);
        if (!mountedRef.current || selectionTokenRef.current !== selToken) return;
        if (topics.length > 0) {
          const firstTopic = topics[0]!;
          selectedTopicIdRef.current = firstTopic.id;
          setSelectedTopicId(firstTopic.id);
          void loadMessagesForScope(chatId, firstTopic.id);
        }
      } else {
        setDrilledForumChatId(null);
        selectedTopicIdRef.current = null;
        setSelectedTopicId(null);
        void loadMessagesForScope(chatId, null);
      }
    },
    [loadMessagesForScope, loadTopicsForForum],
  );

  const handleSelectTopic = useCallback(
    (chatId: string, topicId: string): void => {
      selectionTokenRef.current += 1;
      selectedChatIdRef.current = chatId;
      selectedTopicIdRef.current = topicId;
      setSelectedChatId(chatId);
      setSelectedTopicId(topicId);
      void loadMessagesForScope(chatId, topicId);
    },
    [loadMessagesForScope],
  );

  const handleExitForumDrill = useCallback((): void => {
    setDrilledForumChatId(null);
  }, []);

  const handleSelectSearchResult = useCallback(
    async (item: LocalImSearchResultItem): Promise<void> => {
      const selToken = ++selectionTokenRef.current;
      selectedChatIdRef.current = item.chatId;
      selectedTopicIdRef.current = item.topicId ?? null;
      setSelectedChatId(item.chatId);
      setSelectedTopicId(item.topicId ?? null);
      if (item.topicId) {
        setDrilledForumChatId(item.chatId);
        await loadTopicsForForum(item.chatId);
        if (!mountedRef.current || selectionTokenRef.current !== selToken) return;
      } else {
        setDrilledForumChatId(null);
      }
      const loaded = await loadMessagesForScope(item.chatId, item.topicId ?? null);
      if (loaded && mountedRef.current && selectionTokenRef.current === selToken) {
        highlightMessage(item.message.id);
      }
    },
    [highlightMessage, loadMessagesForScope, loadTopicsForForum],
  );

  const handleLoadEarlier = useCallback(async (): Promise<void> => {
    const chatId = selectedChatIdRef.current;
    const topicId = selectedTopicIdRef.current;
    if (!chatId || loadingEarlierRef.current) return;
    const scope = chatScopeKey(chatId, topicId);
    const currentList = messagesByScopeRef.current[scope] ?? [];
    const earliestSeq = currentList.reduce(
      (min, m) => (!m._optimistic && m.seq > 0 && m.seq < min ? m.seq : min),
      Number.MAX_SAFE_INTEGER,
    );
    if (!Number.isFinite(earliestSeq) || earliestSeq === Number.MAX_SAFE_INTEGER) {
      return;
    }
    loadingEarlierRef.current = true;
    setLoadingEarlier(true);
    try {
      const res = await api.im.getMessages({
        chatId,
        topicId: topicId ?? undefined,
        beforeSeq: earliestSeq,
        limit: 50,
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        for (const msg of res.messages) {
          seenMessageIdsRef.current.add(msg.id);
        }
        setMessagesByScope((prev) => {
          let merged = prev[scope] ?? [];
          for (const msg of res.messages) {
            merged = reconcileCanonicalMessage(merged, msg);
          }
          return { ...prev, [scope]: merged };
        });
        setHasMoreByScope((prev) => ({ ...prev, [scope]: res.hasMore }));
      } else {
        onNotify(res.message, 'crimson');
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        onNotify(getErrorMessage(error, '加载更早消息失败'), 'crimson');
      }
    } finally {
      loadingEarlierRef.current = false;
      if (mountedRef.current) {
        setLoadingEarlier(false);
      }
    }
  }, [api.im, onNotify]);

  // Send message with shared parent-ref sendingScopes mutex (U6) & SSE/HTTP race reconciliation (U3)
  const handleSendMessage = useCallback(
    async (input: {
      readonly chatId: string;
      readonly topicId: string | null;
      readonly text: string;
      readonly replyToId: string | null;
      readonly attachments: readonly LocalImAttachment[];
    }): Promise<boolean> => {
      const scope = chatScopeKey(input.chatId, input.topicId);
      const cache = composerCacheRef.current;
      if (cache.sendingScopes.has(scope)) {
        return false;
      }
      cache.sendingScopes.add(scope);
      notifyImComposerCache(cache);

      const clientMsgId = createClientId('im');
      const draftEntry = getDraftEntry(cache, scope);
      const matchedReplyTo =
        input.replyToId && draftEntry.replyTo?.id === input.replyToId ? draftEntry.replyTo : null;

      // Optimistically insert anchored BEFORE any incoming SSE assistant frame
      setMessagesByScope((prev) => ({
        ...prev,
        [scope]: insertOptimisticUserMessage(prev[scope] ?? [], {
          chatId: input.chatId,
          topicId: input.topicId,
          clientMsgId,
          text: input.text,
          replyTo: matchedReplyTo,
          attachments: input.attachments,
        }),
      }));

      try {
        const res = await api.im.sendMessage({
          chatId: input.chatId,
          topicId: input.topicId ?? undefined,
          text: input.text,
          clientMsgId,
          replyToId: input.replyToId ?? undefined,
          attachmentIds:
            input.attachments.length > 0 ? input.attachments.map((a) => a.id) : undefined,
        });
        if (!mountedRef.current) return false;
        if (res.ok) {
          seenMessageIdsRef.current.add(res.message.id);
          const bufferedReaction = pendingReactionsByMsgIdRef.current.get(res.message.id);
          const hydratedMsg =
            bufferedReaction !== undefined && res.message.reactionState === null
              ? { ...res.message, reactionState: bufferedReaction }
              : res.message;
          if (bufferedReaction !== undefined) {
            pendingReactionsByMsgIdRef.current.delete(res.message.id);
          }
          setMessagesByScope((prev) => ({
            ...prev,
            [scope]: reconcileCanonicalMessage(prev[scope] ?? [], hydratedMsg),
          }));
          // Clear entity draftText on send so sidebar never shows stale server draft
          if (input.topicId) {
            setTopicsByChatId((prev) => {
              const list = prev[input.chatId];
              if (!list) return prev;
              return {
                ...prev,
                [input.chatId]: list.map((t) =>
                  t.id === input.topicId ? { ...t, draftText: null } : t,
                ),
              };
            });
          } else {
            setChats((prev) =>
              prev.map((c) => (c.id === input.chatId ? { ...c, draftText: null } : c)),
            );
          }
          return true;
        }
        setMessagesByScope((prev) => ({
          ...prev,
          [scope]: markOptimisticMessageFailed(prev[scope] ?? [], clientMsgId),
        }));
        onNotify(res.message, 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          setMessagesByScope((prev) => ({
            ...prev,
            [scope]: markOptimisticMessageFailed(prev[scope] ?? [], clientMsgId),
          }));
          onNotify(getErrorMessage(error, '发送消息失败'), 'crimson');
        }
        return false;
      } finally {
        cache.sendingScopes.delete(scope);
        notifyImComposerCache(cache);
      }
    },
    [api.im, onNotify],
  );

  // Actions: approval / model_select / effort_select / stop / retry / workspace_set
  const handleSendAction = useCallback(
    async (chatId: string, action: LocalImActionPayload, successToast?: string): Promise<void> => {
      setActionBusy(true);
      try {
        const res = await api.im.sendAction({ chatId, action });
        if (!mountedRef.current) return;
        if (res.ok) {
          const scope = chatScopeKey(chatId, action.topicId ?? null);
          if (res.session) {
            setSessionByScope((prev) => ({ ...prev, [scope]: res.session! }));
          }
          if (res.updatedMessage) {
            seenMessageIdsRef.current.add(res.updatedMessage.id);
            setMessagesByScope((prev) => ({
              ...prev,
              [scope]: reconcileCanonicalMessage(prev[scope] ?? [], res.updatedMessage!),
            }));
          }
          if (successToast || res.message) {
            onNotify(successToast || res.message || '操作已完成', 'emerald');
          }
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '执行操作失败'), 'crimson');
        }
      } finally {
        if (mountedRef.current) {
          setActionBusy(false);
        }
      }
    },
    [api.im, onNotify],
  );

  // Chat / Topic mutations (all wrapped in try/catch to prevent unhandled rejections)
  const handleCreateChat = useCallback(
    async (input: LocalImCreateChatInput): Promise<boolean> => {
      setCreateBusy(true);
      try {
        const res = await api.im.createChat(input);
        if (!mountedRef.current) return false;
        if (res.ok) {
          selectionTokenRef.current += 1;
          setChats((prev) =>
            sortChatsTelegramStyle([res.chat, ...prev.filter((c) => c.id !== res.chat.id)]),
          );
          selectedChatIdRef.current = res.chat.id;
          setSelectedChatId(res.chat.id);
          if (res.chat.kind === 'forum') {
            setDrilledForumChatId(res.chat.id);
            selectedTopicIdRef.current = null;
            setSelectedTopicId(null);
            void loadTopicsForForum(res.chat.id);
          } else {
            setDrilledForumChatId(null);
            selectedTopicIdRef.current = null;
            setSelectedTopicId(null);
            void loadMessagesForScope(res.chat.id, null);
          }
          onNotify(`已创建「${res.chat.title}」`, 'emerald');
          return true;
        }
        onNotify(res.message, 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '创建会话失败'), 'crimson');
        }
        return false;
      } finally {
        if (mountedRef.current) {
          setCreateBusy(false);
        }
      }
    },
    [api.im, loadMessagesForScope, loadTopicsForForum, onNotify],
  );

  const handleCreateTopic = useCallback(
    async (input: LocalImCreateTopicInput): Promise<boolean> => {
      setCreateBusy(true);
      try {
        const res = await api.im.createTopic(input);
        if (!mountedRef.current) return false;
        if (res.ok) {
          selectionTokenRef.current += 1;
          setTopicsByChatId((prev) => ({
            ...prev,
            [input.chatId]: sortTopicsTelegramStyle([
              res.topic,
              ...(prev[input.chatId] ?? []).filter((t) => t.id !== res.topic.id),
            ]),
          }));
          selectedChatIdRef.current = input.chatId;
          selectedTopicIdRef.current = res.topic.id;
          setSelectedChatId(input.chatId);
          setSelectedTopicId(res.topic.id);
          void loadMessagesForScope(input.chatId, res.topic.id);
          onNotify(`已新建专题「${res.topic.title}」`, 'emerald');
          return true;
        }
        onNotify(res.message, 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '新建专题失败'), 'crimson');
        }
        return false;
      } finally {
        if (mountedRef.current) {
          setCreateBusy(false);
        }
      }
    },
    [api.im, loadMessagesForScope, onNotify],
  );

  const handleTogglePinChat = useCallback(
    async (chat: LocalImChat): Promise<void> => {
      try {
        const nextRank = chat.pinnedRank > 0 ? 0 : 10;
        const res = await api.im.patchChat({ chatId: chat.id, pinnedRank: nextRank });
        if (!mountedRef.current) return;
        if (res.ok) {
          setChats((prev) =>
            sortChatsTelegramStyle(prev.map((c) => (c.id === res.chat.id ? res.chat : c))),
          );
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '更新置顶状态失败'), 'crimson');
        }
      }
    },
    [api.im, onNotify],
  );

  const handleToggleMuteChat = useCallback(
    async (chat: LocalImChat): Promise<void> => {
      try {
        const mutedNow = chat.mutedUntil !== null && chat.mutedUntil > Date.now();
        const nextMutedUntil = mutedNow ? null : Date.now() + 24 * 60 * 60 * 1000;
        const res = await api.im.patchChat({ chatId: chat.id, mutedUntil: nextMutedUntil });
        if (!mountedRef.current) return;
        if (res.ok) {
          setChats((prev) =>
            sortChatsTelegramStyle(prev.map((c) => (c.id === res.chat.id ? res.chat : c))),
          );
          onNotify(
            mutedNow ? `已恢复「${chat.title}」提醒` : `已静音「${chat.title}」24 小时`,
            'neutral',
          );
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '更新静音状态失败'), 'crimson');
        }
      }
    },
    [api.im, onNotify],
  );

  const handleDeleteChat = useCallback(
    async (chat: LocalImChat): Promise<boolean> => {
      try {
        const res = await api.im.deleteChat(chat.id);
        if (!mountedRef.current) return false;
        if (res.ok) {
          setChats((prev) => prev.filter((c) => c.id !== chat.id));
          if (selectedChatIdRef.current === chat.id) {
            selectionTokenRef.current += 1;
            selectedChatIdRef.current = null;
            selectedTopicIdRef.current = null;
            setSelectedChatId(null);
            setSelectedTopicId(null);
            setDrilledForumChatId(null);
          }
          onNotify(`已删除会话「${chat.title}」`, 'neutral');
          return true;
        }
        onNotify(res.message, 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '删除会话失败'), 'crimson');
        }
        return false;
      }
    },
    [api.im, onNotify],
  );

  const handleTogglePinTopic = useCallback(
    async (topic: LocalImTopic): Promise<void> => {
      try {
        const nextRank = topic.pinnedRank > 0 ? 0 : 10;
        const res = await api.im.patchTopic({
          chatId: topic.chatId,
          topicId: topic.id,
          pinnedRank: nextRank,
        });
        if (!mountedRef.current) return;
        if (res.ok) {
          setTopicsByChatId((prev) => ({
            ...prev,
            [topic.chatId]: sortTopicsTelegramStyle(
              (prev[topic.chatId] ?? []).map((t) => (t.id === res.topic.id ? res.topic : t)),
            ),
          }));
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '更新专题置顶失败'), 'crimson');
        }
      }
    },
    [api.im, onNotify],
  );

  const handleToggleCloseTopic = useCallback(
    async (topic: LocalImTopic): Promise<void> => {
      try {
        const nextStatus = topic.status === 'closed' ? 'open' : 'closed';
        const res = await api.im.patchTopic({
          chatId: topic.chatId,
          topicId: topic.id,
          status: nextStatus,
        });
        if (!mountedRef.current) return;
        if (res.ok) {
          setTopicsByChatId((prev) => ({
            ...prev,
            [topic.chatId]: sortTopicsTelegramStyle(
              (prev[topic.chatId] ?? []).map((t) => (t.id === res.topic.id ? res.topic : t)),
            ),
          }));
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '更新专题状态失败'), 'crimson');
        }
      }
    },
    [api.im, onNotify],
  );

  const handleReconnect = useCallback(async (): Promise<void> => {
    if (reconnecting) return;
    setReconnecting(true);
    setErrorBanner(null);
    try {
      const next = await api.im.reconnect();
      if (!mountedRef.current) return;
      setStatus(next);
      if (next.connected) {
        onNotify('已重新连接本地 Agent IM 引擎', 'emerald');
        await hydrateChats();
      } else {
        onNotify(next.error || '未能连接到 local-im-agent，请检查服务是否启动', 'amber');
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        onNotify(getErrorMessage(error, '重连 Agent IM 失败'), 'crimson');
      }
    } finally {
      if (mountedRef.current) {
        setReconnecting(false);
      }
    }
  }, [api.im, hydrateChats, onNotify, reconnecting]);

  const handleRetryHydrate = useCallback((): void => {
    void hydrateChats();
  }, [hydrateChats]);

  const handlePickProjectDir = useCallback(async (): Promise<LocalImServiceStatus | null> => {
    if (!api.im.pickProjectDir) return null;
    try {
      const res = await api.im.pickProjectDir();
      if (res.canceled) {
        return null;
      }
      if (mountedRef.current) {
        setServiceStatus(res.service);
      }
      if (!res.service.projectValid && res.service.projectError) {
        onNotify?.(res.service.projectError, 'amber');
      } else {
        onNotify?.('已绑定 local-im-agent 项目目录', 'emerald');
      }
      return res.service;
    } catch (error: unknown) {
      onNotify?.(getErrorMessage(error, '选择项目目录失败'), 'crimson');
      return null;
    }
  }, [api.im, onNotify]);

  const handleStartService = useCallback(async (): Promise<void> => {
    if (!api.im.startService || serviceActionBusy) return;
    setServiceActionBusy(true);
    setErrorBanner(null);
    try {
      const res = await api.im.startService();
      if (!mountedRef.current) return;
      if (res.service) {
        setServiceStatus(res.service);
      }
      if (res.ok) {
        if (res.status) {
          setStatus(res.status);
        }
        onNotify?.(res.message ?? '已启动本地 Agent IM 服务', 'emerald');
        if (res.status?.connected) {
          await hydrateChats();
        }
      } else {
        setErrorBanner(res.message);
        onNotify?.(res.message, 'crimson');
      }
    } catch (error: unknown) {
      const msg = getErrorMessage(error, '启动本地 Agent IM 服务失败');
      if (mountedRef.current) {
        setErrorBanner(msg);
      }
      onNotify?.(msg, 'crimson');
    } finally {
      if (mountedRef.current) {
        setServiceActionBusy(false);
      }
    }
  }, [api.im, hydrateChats, onNotify, serviceActionBusy]);

  const handlePickAndStartService = useCallback(async (): Promise<void> => {
    const picked = await handlePickProjectDir();
    if (!picked || !picked.projectValid) {
      return;
    }
    await handleStartService();
  }, [handlePickProjectDir, handleStartService]);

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
  const activeMessages = activeScope ? (messagesByScope[activeScope] ?? []) : [];
  const activeHasMore = activeScope ? Boolean(hasMoreByScope[activeScope]) : false;
  const activeSession = activeScope ? (sessionByScope[activeScope] ?? null) : null;

  return {
    status,
    serviceStatus,
    serviceActionBusy,
    initialLoading,
    reconnecting,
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
    drilledForumChatId,
    loadingChats,
    loadingTopics,
    activeMessages,
    activeHasMore,
    activeSession,
    loadingMessages,
    loadingEarlier,
    actionBusy,
    createBusy,
    searchQuery,
    setSearchQuery,
    ftsMode,
    setFtsMode,
    ftsLoading,
    ftsResults,
    ftsError,
    highlightedMessageId: highlightState.id,
    highlightNonce: highlightState.nonce,
    highlightMessage,
    composerCacheRef,
    imageCacheRef,
    localDraftTextByScope,
    handleSelectChat,
    handleSelectTopic,
    handleExitForumDrill,
    handleSelectSearchResult,
    handleLoadEarlier,
    handleSendMessage,
    handleSendAction,
    handleCreateChat,
    handleCreateTopic,
    handleTogglePinChat,
    handleToggleMuteChat,
    handleDeleteChat,
    handleTogglePinTopic,
    handleToggleCloseTopic,
    handleReconnect,
    handleRetryHydrate,
    handlePickProjectDir,
    handleStartService,
    handlePickAndStartService,
    handleSetReplyTarget,
  };
}
