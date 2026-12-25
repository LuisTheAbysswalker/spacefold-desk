import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type {
  LocalImActionPayload,
  LocalImAttachment,
  LocalImChat,
  LocalImCreateChatInput,
  LocalImCreateTopicInput,
  LocalImMarkAllReadInput,
  LocalImPatchTopicInput,
  LocalImReactionState,
  LocalImSessionRuntime,
  LocalImTopic,
} from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import type { StatusTone } from '../../components/ui';
import { createClientId, getErrorMessage } from '../../lib/bridge';
import {
  EMPTY_MESSAGES,
  doesChatMatchMarkAllRead,
  hasRunningScopeForChat,
  hydratePendingReaction,
  patchChatInList,
  patchScopeEntity,
  recordSeenMessageId,
  reduceChatsForMessage,
  reduceMarkAllReadInChats,
  reduceMarkAllReadInTopics,
  reduceTopicsForMessage,
  removeChatFromTopicsMap,
  upsertChatInList,
  upsertTopicInMap,
} from './im-pts-reducer';
import {
  chatScopeKey,
  getDraftEntry,
  insertOptimisticUserMessage,
  markOptimisticMessageFailed,
  notifyImComposerCache,
  reconcileCanonicalMessage,
  sortChatsTelegramStyle,
  sortTopicsTelegramStyle,
  type ImComposerCache,
  type ImDisplayMessage,
} from './im-ui-utils';

export interface UseImMutationsOptions {
  readonly api: SpacefoldDeskApi;
  readonly mountedRef: RefObject<boolean>;
  readonly chatsRef: RefObject<LocalImChat[]>;
  readonly topicsByChatIdRef: RefObject<Record<string, LocalImTopic[]>>;
  readonly composerCacheRef: RefObject<ImComposerCache>;
  readonly seenMessageIdsRef: MutableRefObject<Set<string>>;
  readonly pendingReactionsByMsgIdRef: MutableRefObject<Map<string, LocalImReactionState>>;
  readonly streamingScopesRef: MutableRefObject<Set<string>>;
  readonly appliedTopicReadRef: MutableRefObject<
    Map<string, { readonly readSeq: number; readonly unreadCount: number }>
  >;
  readonly selectionTokenRef: MutableRefObject<number>;
  readonly selectedChatIdRef: MutableRefObject<string | null>;
  readonly selectedTopicIdRef: MutableRefObject<string | null>;
  readonly messagesByScopeRef: RefObject<Record<string, readonly ImDisplayMessage[]>>;
  readonly setChats: Dispatch<SetStateAction<LocalImChat[]>>;
  readonly setTopicsByChatId: Dispatch<SetStateAction<Record<string, LocalImTopic[]>>>;
  readonly setSelectedChatId: Dispatch<SetStateAction<string | null>>;
  readonly setSelectedTopicId: Dispatch<SetStateAction<string | null>>;
  readonly ensureForumExpanded: (chatId: string) => void;
  readonly clearForumExpandOverride: (chatId: string) => void;
  readonly setMessagesByScope: Dispatch<SetStateAction<Record<string, readonly ImDisplayMessage[]>>>;
  readonly setHasMoreByScope: Dispatch<SetStateAction<Record<string, boolean>>>;
  readonly setSessionByScope: Dispatch<SetStateAction<Record<string, LocalImSessionRuntime>>>;
  readonly flushDraftPreviews: () => void;
  readonly purgeChatLocalState: (chatId: string) => void;
  readonly loadTopicsForForum: (
    chatId: string,
    options?: { readonly silentError?: boolean },
  ) => Promise<LocalImTopic[]>;
  readonly loadMessagesForScope: (chatId: string, topicId: string | null) => Promise<boolean>;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export function useImMutations({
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
  loadTopicsForForum,
  loadMessagesForScope,
  onNotify,
}: UseImMutationsOptions) {
  const [loadingEarlierScopes, setLoadingEarlierScopes] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [inFlightActionKeys, setInFlightActionKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [busyApprovalIds, setBusyApprovalIds] = useState<ReadonlySet<string>>(() => new Set());
  const [markAllReadBusy, setMarkAllReadBusy] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);

  const actionInFlightKeysRef = useRef<Set<string>>(new Set());
  const busyApprovalIdsRef = useRef<Set<string>>(new Set());
  const markAllReadInFlightRef = useRef<boolean>(false);
  const loadingEarlierScopesRef = useRef<Set<string>>(new Set());

  const purgeLoadingEarlierForChat = useCallback((chatId: string): void => {
    const prefix = `${chatId}::`;
    for (const scope of Array.from(loadingEarlierScopesRef.current)) {
      if (scope.startsWith(prefix)) {
        loadingEarlierScopesRef.current.delete(scope);
      }
    }
    setLoadingEarlierScopes((prev) => {
      let changed = false;
      for (const s of prev) {
        if (s.startsWith(prefix)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set(prev);
      for (const s of next) {
        if (s.startsWith(prefix)) next.delete(s);
      }
      return next;
    });
  }, []);

  const handleLoadEarlier = useCallback(async (): Promise<void> => {
    const chatId = selectedChatIdRef.current;
    const topicId = selectedTopicIdRef.current;
    if (!chatId) return;
    const scope = chatScopeKey(chatId, topicId);
    if (loadingEarlierScopesRef.current.has(scope)) return;
    const currentList = messagesByScopeRef.current[scope] ?? EMPTY_MESSAGES;
    const earliestSeq = currentList.reduce(
      (min, m) => (!m._optimistic && m.seq > 0 && m.seq < min ? m.seq : min),
      Number.MAX_SAFE_INTEGER,
    );
    if (!Number.isFinite(earliestSeq) || earliestSeq === Number.MAX_SAFE_INTEGER) {
      return;
    }
    loadingEarlierScopesRef.current.add(scope);
    setLoadingEarlierScopes(new Set(loadingEarlierScopesRef.current));
    try {
      const res = await api.im.getMessages({
        chatId,
        topicId: topicId ?? undefined,
        beforeSeq: earliestSeq,
        limit: 50,
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        const hydratedMessages = res.messages.map((msg) => {
          recordSeenMessageId(seenMessageIdsRef.current, msg.id);
          return hydratePendingReaction(msg, pendingReactionsByMsgIdRef.current);
        });
        setMessagesByScope((prev) => {
          let merged = prev[scope] ?? EMPTY_MESSAGES;
          for (const msg of hydratedMessages) {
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
      loadingEarlierScopesRef.current.delete(scope);
      if (mountedRef.current) {
        setLoadingEarlierScopes(new Set(loadingEarlierScopesRef.current));
      }
    }
  }, [
    api.im,
    messagesByScopeRef,
    mountedRef,
    onNotify,
    pendingReactionsByMsgIdRef,
    seenMessageIdsRef,
    selectedChatIdRef,
    selectedTopicIdRef,
    setHasMoreByScope,
    setMessagesByScope,
  ]);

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
        [scope]: insertOptimisticUserMessage(prev[scope] ?? EMPTY_MESSAGES, {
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
          recordSeenMessageId(seenMessageIdsRef.current, res.message.id);
          const hydratedMsg = hydratePendingReaction(
            res.message,
            pendingReactionsByMsgIdRef.current,
          );
          setMessagesByScope((prev) => ({
            ...prev,
            [scope]: reconcileCanonicalMessage(prev[scope] ?? EMPTY_MESSAGES, hydratedMsg, {
              preserveLiveReaction: true,
            }),
          }));
          // Clear entity draftText on send so sidebar never shows stale server draft
          patchScopeEntity(setChats, setTopicsByChatId, input.chatId, input.topicId, (entity) =>
            entity.draftText === null ? null : { ...entity, draftText: null },
          );
          flushDraftPreviews();
          return true;
        }
        setMessagesByScope((prev) => ({
          ...prev,
          [scope]: markOptimisticMessageFailed(prev[scope] ?? EMPTY_MESSAGES, clientMsgId),
        }));
        onNotify(res.message, 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          setMessagesByScope((prev) => ({
            ...prev,
            [scope]: markOptimisticMessageFailed(prev[scope] ?? EMPTY_MESSAGES, clientMsgId),
          }));
          onNotify(getErrorMessage(error, '发送消息失败'), 'crimson');
        }
        return false;
      } finally {
        cache.sendingScopes.delete(scope);
        notifyImComposerCache(cache);
      }
    },
    [
      api.im,
      composerCacheRef,
      flushDraftPreviews,
      mountedRef,
      onNotify,
      pendingReactionsByMsgIdRef,
      seenMessageIdsRef,
      setChats,
      setMessagesByScope,
      setTopicsByChatId,
    ],
  );

  // Actions: approval / unified_approval / model_select / effort_select / stop / retry / workspace_set
  // Tracked per `${scopeKey}:${actionType}` (and per approvalId for unified_approval) so non-stop
  // actions NEVER block `stop` and independent approval cards do not lock each other!
  const handleSendAction = useCallback(
    async (chatId: string, action: LocalImActionPayload, successToast?: string): Promise<void> => {
      const topicId = action.topicId ?? null;
      const scope = chatScopeKey(chatId, topicId);
      const isUnifiedApproval = action.type === 'unified_approval';
      const actionKey = isUnifiedApproval
        ? `${scope}:unified_approval:${action.approvalId}`
        : `${scope}:${action.type}`;

      if (actionInFlightKeysRef.current.has(actionKey)) return;
      if (action.type !== 'stop' && !isUnifiedApproval) {
        const scopePrefix = `${scope}:`;
        for (const key of actionInFlightKeysRef.current) {
          if (
            key.startsWith(scopePrefix) &&
            key !== `${scope}:stop` &&
            !key.startsWith(`${scope}:unified_approval:`)
          ) {
            return;
          }
        }
      }

      actionInFlightKeysRef.current.add(actionKey);
      setInFlightActionKeys(new Set(actionInFlightKeysRef.current));
      if (isUnifiedApproval) {
        busyApprovalIdsRef.current.add(action.approvalId);
        setBusyApprovalIds(new Set(busyApprovalIdsRef.current));
      }
      try {
        const res = await api.im.sendAction({ chatId, action });
        if (!mountedRef.current) return;
        if (res.ok) {
          if (res.session) {
            setSessionByScope((prev) => ({ ...prev, [scope]: res.session! }));
            if (res.session.status === 'running') {
              streamingScopesRef.current.add(scope);
            } else {
              streamingScopesRef.current.delete(scope);
            }
          }
          if (action.type === 'stop' && res.session?.status !== 'running') {
            streamingScopesRef.current.delete(scope);
            if (topicId) {
              patchScopeEntity(setChats, setTopicsByChatId, chatId, topicId, (entity) =>
                entity.isRunning ? { ...entity, isRunning: false } : null,
              );
              if (!hasRunningScopeForChat(streamingScopesRef.current, chatId)) {
                patchScopeEntity(setChats, setTopicsByChatId, chatId, null, (entity) =>
                  entity.isRunning ? { ...entity, isRunning: false } : null,
                );
              }
            } else {
              patchScopeEntity(setChats, setTopicsByChatId, chatId, null, (entity) =>
                entity.isRunning ? { ...entity, isRunning: false } : null,
              );
            }
          }
          if (res.updatedMessage) {
            const existingMsg = messagesByScopeRef.current[scope]?.find(
              (m) => m.id === res.updatedMessage!.id,
            );
            const wasPendingUnifiedApproval =
              existingMsg?.card?.unifiedApproval?.status === 'pending';
            recordSeenMessageId(seenMessageIdsRef.current, res.updatedMessage.id);
            const hydratedMsg = hydratePendingReaction(
              res.updatedMessage,
              pendingReactionsByMsgIdRef.current,
            );
            setMessagesByScope((prev) => ({
              ...prev,
              [scope]: reconcileCanonicalMessage(prev[scope] ?? EMPTY_MESSAGES, hydratedMsg),
            }));
            if (
              wasPendingUnifiedApproval &&
              hydratedMsg.card?.unifiedApproval &&
              hydratedMsg.card.unifiedApproval.status !== 'pending'
            ) {
              const opts = { isCreated: false, wasPendingUnifiedApproval: true };
              setChats((prev) => reduceChatsForMessage(prev, hydratedMsg, false, undefined, opts));
              if (hydratedMsg.topicId) {
                setTopicsByChatId((prev) =>
                  reduceTopicsForMessage(prev, hydratedMsg, false, false, opts),
                );
              }
            }
          }
          const toastText = isUnifiedApproval
            ? res.message || successToast || '审批已处理'
            : successToast || res.message;
          if (toastText) {
            onNotify(toastText, 'emerald');
          }
        } else if (isUnifiedApproval && res.statusCode === 423) {
          onNotify(res.message || '全局 Kill Switch 已启用，已阻止外部执行', 'crimson');
        } else if (isUnifiedApproval && res.statusCode === 409) {
          onNotify(res.message || '该审批已由其他端处理或已过期', 'amber');
          void loadMessagesForScope(chatId, topicId);
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(
            getErrorMessage(error, isUnifiedApproval ? '提交审批决策失败' : '执行操作失败'),
            'crimson',
          );
        }
      } finally {
        actionInFlightKeysRef.current.delete(actionKey);
        if (isUnifiedApproval) {
          busyApprovalIdsRef.current.delete(action.approvalId);
        }
        if (mountedRef.current) {
          setInFlightActionKeys(new Set(actionInFlightKeysRef.current));
          if (isUnifiedApproval) {
            setBusyApprovalIds(new Set(busyApprovalIdsRef.current));
          }
        }
      }
    },
    [
      api.im,
      loadMessagesForScope,
      messagesByScopeRef,
      mountedRef,
      onNotify,
      pendingReactionsByMsgIdRef,
      seenMessageIdsRef,
      setChats,
      setMessagesByScope,
      setSessionByScope,
      setTopicsByChatId,
      streamingScopesRef,
    ],
  );

  const handleMarkAllRead = useCallback(
    async (options?: LocalImMarkAllReadInput): Promise<boolean> => {
      if (markAllReadInFlightRef.current) return false;
      markAllReadInFlightRef.current = true;
      setMarkAllReadBusy(true);
      try {
        const res = await api.im.markAllRead(options ?? {});
        if (!mountedRef.current) return false;
        if (res.ok) {
          const currentChats = chatsRef.current;
          const currentTopics = topicsByChatIdRef.current;
          for (const [cid, topicList] of Object.entries(currentTopics)) {
            const parentChat = currentChats.find((c) => c.id === cid);
            const matches =
              options?.chatId === cid ||
              (parentChat ? doesChatMatchMarkAllRead(parentChat, options) : !options?.chatId);
            if (!matches) continue;
            for (const t of topicList) {
              appliedTopicReadRef.current.set(chatScopeKey(cid, t.id), {
                readSeq: Math.max(t.readSeq, t.lastSeq),
                unreadCount: 0,
              });
            }
          }
          setChats((prev) => reduceMarkAllReadInChats(prev, options));
          setTopicsByChatId((prev) => reduceMarkAllReadInTopics(prev, currentChats, options));
          onNotify(
            res.markedCount > 0 ? `已将 ${res.markedCount} 项会话标记为已读` : '当前已全部已读',
            res.markedCount > 0 ? 'emerald' : 'neutral',
          );
          return true;
        }
        onNotify(res.message, 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '全部已读操作失败'), 'crimson');
        }
        return false;
      } finally {
        markAllReadInFlightRef.current = false;
        if (mountedRef.current) {
          setMarkAllReadBusy(false);
        }
      }
    },
    [
      api.im,
      appliedTopicReadRef,
      chatsRef,
      mountedRef,
      onNotify,
      setChats,
      setTopicsByChatId,
      topicsByChatIdRef,
    ],
  );

  const handleCreateChat = useCallback(
    async (input: LocalImCreateChatInput): Promise<boolean> => {
      setCreateBusy(true);
      try {
        const res = await api.im.createChat(input);
        if (!mountedRef.current) return false;
        if (res.ok) {
          flushDraftPreviews();
          selectionTokenRef.current += 1;
          setChats((prev) => upsertChatInList(prev, res.chat));
          selectedChatIdRef.current = res.chat.id;
          setSelectedChatId(res.chat.id);
          if (res.chat.kind === 'forum') {
            ensureForumExpanded(res.chat.id);
            selectedTopicIdRef.current = null;
            setSelectedTopicId(null);
            void loadTopicsForForum(res.chat.id);
          } else {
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
    [
      api.im,
      ensureForumExpanded,
      flushDraftPreviews,
      loadMessagesForScope,
      loadTopicsForForum,
      mountedRef,
      onNotify,
      selectedChatIdRef,
      selectedTopicIdRef,
      selectionTokenRef,
      setChats,
      setSelectedChatId,
      setSelectedTopicId,
    ],
  );

  const handleCreateTopic = useCallback(
    async (input: LocalImCreateTopicInput): Promise<boolean> => {
      setCreateBusy(true);
      try {
        const res = await api.im.createTopic(input);
        if (!mountedRef.current) return false;
        if (res.ok) {
          flushDraftPreviews();
          selectionTokenRef.current += 1;
          ensureForumExpanded(input.chatId);
          setTopicsByChatId((prev) => upsertTopicInMap(prev, res.topic));
          setChats((prev) =>
            patchChatInList(prev, input.chatId, (c) => ({
              ...c,
              topicCount: (c.topicCount ?? (topicsByChatIdRef.current[input.chatId]?.length ?? 0)) + 1,
              openTopicCount:
                (c.openTopicCount ??
                  (topicsByChatIdRef.current[input.chatId]?.filter((t) => t.status === 'open')
                    .length ??
                    0)) + (res.topic.status === 'open' ? 1 : 0),
            })),
          );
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
    [
      api.im,
      ensureForumExpanded,
      flushDraftPreviews,
      loadMessagesForScope,
      mountedRef,
      onNotify,
      selectedChatIdRef,
      selectedTopicIdRef,
      selectionTokenRef,
      setChats,
      setSelectedChatId,
      setSelectedTopicId,
      setTopicsByChatId,
      topicsByChatIdRef,
    ],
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
    [api.im, mountedRef, onNotify, setChats],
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
    [api.im, mountedRef, onNotify, setChats],
  );

  const handleDeleteChat = useCallback(
    async (chat: LocalImChat): Promise<boolean> => {
      try {
        const res = await api.im.deleteChat(chat.id);
        if (!mountedRef.current) return false;
        if (res.ok) {
          setChats((prev) => prev.filter((c) => c.id !== chat.id));
          setTopicsByChatId((prev) => removeChatFromTopicsMap(prev, chat.id));
          purgeChatLocalState(chat.id);
          clearForumExpandOverride(chat.id);
          if (selectedChatIdRef.current === chat.id) {
            selectionTokenRef.current += 1;
            selectedChatIdRef.current = null;
            selectedTopicIdRef.current = null;
            setSelectedChatId(null);
            setSelectedTopicId(null);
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
    [
      api.im,
      clearForumExpandOverride,
      mountedRef,
      onNotify,
      purgeChatLocalState,
      selectedChatIdRef,
      selectedTopicIdRef,
      selectionTokenRef,
      setChats,
      setSelectedChatId,
      setSelectedTopicId,
      setTopicsByChatId,
    ],
  );

  const handlePatchTopic = useCallback(
    async (input: LocalImPatchTopicInput): Promise<boolean> => {
      try {
        const res = await api.im.patchTopic(input);
        if (!mountedRef.current) return false;
        if (res.ok) {
          const prevTopics = topicsByChatIdRef.current[input.chatId] ?? [];
          const nextTopics = sortTopicsTelegramStyle(
            prevTopics.map((t) => (t.id === res.topic.id ? res.topic : t)),
          );
          setTopicsByChatId((prev) => ({
            ...prev,
            [input.chatId]: sortTopicsTelegramStyle(
              (prev[input.chatId] ?? []).map((t) => (t.id === res.topic.id ? res.topic : t)),
            ),
          }));
          if (prevTopics.length > 0) {
            const nextOpenCount = nextTopics.filter((t) => t.status === 'open').length;
            setChats((prev) =>
              patchChatInList(prev, input.chatId, (c) =>
                c.openTopicCount === nextOpenCount && c.topicCount === nextTopics.length
                  ? null
                  : { ...c, openTopicCount: nextOpenCount, topicCount: nextTopics.length },
              ),
            );
          }
          return true;
        }
        onNotify(res.message, 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotify(getErrorMessage(error, '更新专题状态失败'), 'crimson');
        }
        return false;
      }
    },
    [api.im, mountedRef, onNotify, setChats, setTopicsByChatId, topicsByChatIdRef],
  );

  const handleTogglePinTopic = useCallback(
    async (topic: LocalImTopic): Promise<void> => {
      const nextRank = topic.pinnedRank > 0 ? 0 : 10;
      await handlePatchTopic({
        chatId: topic.chatId,
        topicId: topic.id,
        pinnedRank: nextRank,
      });
    },
    [handlePatchTopic],
  );

  const handleToggleCloseTopic = useCallback(
    async (topic: LocalImTopic): Promise<void> => {
      const nextStatus = topic.status === 'closed' ? 'open' : 'closed';
      await handlePatchTopic({
        chatId: topic.chatId,
        topicId: topic.id,
        status: nextStatus,
      });
    },
    [handlePatchTopic],
  );

  return {
    loadingEarlierScopes,
    inFlightActionKeys,
    busyApprovalIds,
    markAllReadBusy,
    createBusy,
    purgeLoadingEarlierForChat,
    handleLoadEarlier,
    handleSendMessage,
    handleSendAction,
    handleMarkAllRead,
    handleCreateChat,
    handleCreateTopic,
    handleTogglePinChat,
    handleToggleMuteChat,
    handleDeleteChat,
    handlePatchTopic,
    handleTogglePinTopic,
    handleToggleCloseTopic,
  };
}
