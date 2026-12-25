import type { Dispatch, SetStateAction } from 'react';
import {
  LocalImChatSchema,
  LocalImMessageSchema,
  LocalImTopicSchema,
  type LocalImChat,
  type LocalImFolder,
  type LocalImMarkAllReadInput,
  type LocalImMessage,
  type LocalImPtsEvent,
  type LocalImReactionState,
  type LocalImSessionRuntime,
  type LocalImStreamFrame,
  type LocalImTopic,
} from '../../../shared/local-im-types';
import { formatImPlainPreview } from './im-markdown';
import {
  reactionProgressionRank,
  sortChatsTelegramStyle,
  sortTopicsTelegramStyle,
  type ImDisplayMessage,
  type ImFolderCounts,
} from './im-ui-utils';

export const EMPTY_MESSAGES: readonly ImDisplayMessage[] = [];
export const MAX_SEEN_MESSAGE_IDS = 5000;
export const MAX_BUFFERED_PTS_EVENTS = 500;
export const MAX_INACTIVE_MESSAGE_SCOPES = 12;
export const MAX_PENDING_REACTIONS = 64;

/**
 * Pure LRU eviction for `messagesByScope`: keeps the currently viewed scope, all actively
 * streaming scopes, and at most `maxInactive` most-recently-accessed inactive scopes.
 * Returns the original record reference unchanged when already within bounds.
 */
export function pruneInactiveMessageScopes<T>(
  record: Record<string, T>,
  activeScope: string | null,
  protectedScopes: ReadonlySet<string>,
  accessOrder: readonly string[],
  maxInactive: number = MAX_INACTIVE_MESSAGE_SCOPES,
): Record<string, T> {
  const inactiveKeys: string[] = [];
  for (const key of Object.keys(record)) {
    if (key !== activeScope && !protectedScopes.has(key)) {
      inactiveKeys.push(key);
    }
  }
  if (inactiveKeys.length <= maxInactive) {
    return record;
  }
  const orderIndex = new Map<string, number>();
  for (let i = 0; i < accessOrder.length; i += 1) {
    orderIndex.set(accessOrder[i]!, i);
  }
  inactiveKeys.sort((a, b) => (orderIndex.get(a) ?? -1) - (orderIndex.get(b) ?? -1));
  const evictCount = inactiveKeys.length - maxInactive;
  const toEvict = new Set(inactiveKeys.slice(0, evictCount));
  const next: Record<string, T> = {};
  for (const [key, val] of Object.entries(record)) {
    if (!toEvict.has(key)) {
      next[key] = val;
    }
  }
  return next;
}

export function recordSeenMessageId(set: Set<string>, id: string): void {
  if (set.has(id)) return;
  set.add(id);
  if (set.size > MAX_SEEN_MESSAGE_IDS) {
    const excess = set.size - MAX_SEEN_MESSAGE_IDS;
    const iter = set.values();
    for (let i = 0; i < excess; i += 1) {
      const oldest = iter.next().value;
      if (oldest !== undefined) {
        set.delete(oldest);
      }
    }
  }
}

export function pushBoundedPtsEvent(buffer: LocalImPtsEvent[], event: LocalImPtsEvent): void {
  buffer.push(event);
  if (buffer.length > MAX_BUFFERED_PTS_EVENTS) {
    buffer.splice(0, buffer.length - MAX_BUFFERED_PTS_EVENTS);
  }
}

export function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null ? (val as Record<string, unknown>) : null;
}

export function parseChatPayload(payload: unknown): LocalImChat | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  const candidate = 'chat' in rec ? rec.chat : rec;
  const parsed = LocalImChatSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function parseTopicPayload(payload: unknown): LocalImTopic | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  const candidate = 'topic' in rec ? rec.topic : rec;
  const parsed = LocalImTopicSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function parseMessagePayload(payload: unknown): LocalImMessage | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  const candidate = 'message' in rec ? rec.message : rec;
  const parsed = LocalImMessageSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function areStringRecordsEqual(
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

export function bufferPendingReaction(
  pendingMap: Map<string, LocalImReactionState>,
  messageId: string,
  reactionState: LocalImReactionState,
): void {
  const existing = pendingMap.get(messageId);
  if (
    existing !== undefined &&
    reactionState !== null &&
    reactionProgressionRank(reactionState) < reactionProgressionRank(existing)
  ) {
    return;
  }
  pendingMap.set(messageId, reactionState);
  if (pendingMap.size > MAX_PENDING_REACTIONS) {
    const oldest = pendingMap.keys().next().value;
    if (oldest !== undefined) {
      pendingMap.delete(oldest);
    }
  }
}

/**
 * Hydrates a message with any early-arriving buffered `message_reaction` and
 * consumes the pending entry, honoring reaction progression monotonicity
 * (`queued < working < done/error`) so out-of-order reactions never regress state.
 */
export function hydratePendingReaction(
  msg: LocalImMessage,
  pendingMap: Map<string, LocalImReactionState>,
): LocalImMessage {
  const bufferedReaction = pendingMap.get(msg.id);
  if (bufferedReaction === undefined) {
    return msg;
  }
  pendingMap.delete(msg.id);
  if (bufferedReaction === null) {
    return msg;
  }
  return reactionProgressionRank(bufferedReaction) > reactionProgressionRank(msg.reactionState)
    ? { ...msg, reactionState: bufferedReaction }
    : msg;
}

export function removePrefixFromRecord<T>(
  record: Record<string, T>,
  prefix: string,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, val] of Object.entries(record)) {
    if (key.startsWith(prefix)) {
      changed = true;
    } else {
      next[key] = val;
    }
  }
  return changed ? next : record;
}

export function hasRunningScopeForChat(
  streamingScopes: ReadonlySet<string>,
  chatId: string,
): boolean {
  const chatPrefix = `${chatId}::`;
  for (const scope of streamingScopes) {
    if (scope.startsWith(chatPrefix)) {
      return true;
    }
  }
  return false;
}

export function isTerminalAssistantMessage(msg: LocalImMessage): boolean {
  return (
    (msg.senderRole === 'assistant' &&
      (msg.status === 'final' || msg.status === 'aborted' || msg.status === 'failed')) ||
    (msg.senderRole === 'system' && msg.status === 'aborted')
  );
}

export function isStreamingFrameStatus(status: LocalImStreamFrame['status']): boolean {
  return (
    status !== 'final' &&
    status !== 'completed' &&
    status !== 'failed' &&
    status !== 'error' &&
    status !== 'aborted'
  );
}

export function patchChatInList(
  prev: LocalImChat[],
  chatId: string,
  updater: (chat: LocalImChat) => LocalImChat | null,
  options?: { readonly sort?: boolean },
): LocalImChat[] {
  let changed = false;
  const next = prev.map((c) => {
    if (c.id !== chatId) return c;
    const updated = updater(c);
    if (!updated || updated === c) return c;
    changed = true;
    return updated;
  });
  if (!changed) return prev;
  return options?.sort ? sortChatsTelegramStyle(next) : next;
}

export function patchTopicInMap(
  prev: Record<string, LocalImTopic[]>,
  chatId: string,
  topicId: string,
  updater: (topic: LocalImTopic) => LocalImTopic | null,
  options?: { readonly sort?: boolean },
): Record<string, LocalImTopic[]> {
  const list = prev[chatId];
  if (!list) return prev;
  let changed = false;
  const nextList = list.map((t) => {
    if (t.id !== topicId) return t;
    const updated = updater(t);
    if (!updated || updated === t) return t;
    changed = true;
    return updated;
  });
  if (!changed) return prev;
  return {
    ...prev,
    [chatId]: options?.sort ? sortTopicsTelegramStyle(nextList) : nextList,
  };
}

/**
 * Patches either a topic entity (when `topicId` is non-null) or a chat entity
 * (when `topicId` is null) with strict bailout semantics when unchanged.
 */
export function patchScopeEntity(
  setChats: Dispatch<SetStateAction<LocalImChat[]>>,
  setTopicsByChatId: Dispatch<SetStateAction<Record<string, LocalImTopic[]>>>,
  chatId: string,
  topicId: string | null,
  updater: <T extends Pick<LocalImChat, 'draftText' | 'isRunning' | 'readSeq' | 'unreadCount'>>(
    entity: T,
  ) => T | null,
  options?: { readonly sort?: boolean },
): void {
  if (topicId) {
    setTopicsByChatId((prev) => patchTopicInMap(prev, chatId, topicId, updater, options));
  } else {
    setChats((prev) => patchChatInList(prev, chatId, updater, options));
  }
}

export function upsertChatInList(prev: LocalImChat[], chat: LocalImChat): LocalImChat[] {
  const exists = prev.some((c) => c.id === chat.id);
  const next = exists ? prev.map((c) => (c.id === chat.id ? chat : c)) : [chat, ...prev];
  return sortChatsTelegramStyle(next);
}

export function upsertTopicInMap(
  prev: Record<string, LocalImTopic[]>,
  topic: LocalImTopic,
): Record<string, LocalImTopic[]> {
  const list = prev[topic.chatId] ?? [];
  const exists = list.some((t) => t.id === topic.id);
  const next = exists ? list.map((t) => (t.id === topic.id ? topic : t)) : [topic, ...list];
  return { ...prev, [topic.chatId]: sortTopicsTelegramStyle(next) };
}

export function removeChatFromTopicsMap(
  prev: Record<string, LocalImTopic[]>,
  chatId: string,
): Record<string, LocalImTopic[]> {
  if (!(chatId in prev)) return prev;
  const next = { ...prev };
  delete next[chatId];
  return next;
}

export function groupAndSortTopics(
  topics: readonly LocalImTopic[],
): Record<string, LocalImTopic[]> {
  const grouped: Record<string, LocalImTopic[]> = {};
  for (const t of topics) {
    if (!grouped[t.chatId]) grouped[t.chatId] = [];
    grouped[t.chatId]!.push(t);
  }
  for (const key of Object.keys(grouped)) {
    grouped[key] = sortTopicsTelegramStyle(grouped[key]!);
  }
  return grouped;
}

export function clearRunningInChats(prev: LocalImChat[]): LocalImChat[] {
  if (!prev.some((c) => c.isRunning)) return prev;
  return prev.map((c) => (c.isRunning ? { ...c, isRunning: false } : c));
}

export function clearRunningInTopicsMap(
  prev: Record<string, LocalImTopic[]>,
): Record<string, LocalImTopic[]> {
  let changed = false;
  const next: Record<string, LocalImTopic[]> = {};
  for (const [cid, list] of Object.entries(prev)) {
    if (list.some((t) => t.isRunning)) {
      changed = true;
      next[cid] = list.map((t) => (t.isRunning ? { ...t, isRunning: false } : t));
    } else {
      next[cid] = list;
    }
  }
  return changed ? next : prev;
}

export function clearRunningInSessions(
  prev: Record<string, LocalImSessionRuntime>,
): Record<string, LocalImSessionRuntime> {
  let changed = false;
  const next: Record<string, LocalImSessionRuntime> = {};
  for (const [scopeKey, sess] of Object.entries(prev)) {
    if (sess.status === 'running') {
      changed = true;
      next[scopeKey] = { ...sess, status: 'idle' };
    } else {
      next[scopeKey] = sess;
    }
  }
  return changed ? next : prev;
}

export function reduceSessionForMessage(
  prev: Record<string, LocalImSessionRuntime>,
  scope: string,
  msg: LocalImMessage,
  isTerminalAssistant: boolean,
  isStillStreaming: boolean,
): Record<string, LocalImSessionRuntime> {
  const existingSession = prev[scope];
  if (!existingSession) return prev;
  const approvalCard = msg.card?.approval;
  let nextStatus = existingSession.status;
  let nextApprovalState = existingSession.approvalState;

  if (approvalCard) {
    if (approvalCard.status === 'pending') {
      nextStatus = 'awaiting_approval';
      nextApprovalState = 'awaiting_approval';
    } else {
      nextApprovalState = approvalCard.status === 'approved' ? 'approved' : 'none';
      if (nextStatus === 'awaiting_approval') {
        nextStatus =
          approvalCard.status === 'approved' && isStillStreaming ? 'running' : 'idle';
      }
    }
  } else if (isTerminalAssistant) {
    if (
      (msg.senderRole === 'system' && msg.status === 'aborted') ||
      msg.status === 'aborted' ||
      msg.status === 'failed'
    ) {
      nextStatus = 'idle';
      nextApprovalState = 'none';
    } else if (nextStatus === 'running') {
      nextStatus = 'idle';
    }
  }

  if (
    nextStatus === existingSession.status &&
    nextApprovalState === existingSession.approvalState
  ) {
    return prev;
  }
  return {
    ...prev,
    [scope]: {
      ...existingSession,
      status: nextStatus,
      approvalState: nextApprovalState,
    },
  };
}

export function reduceSessionForStreamFrame(
  prev: Record<string, LocalImSessionRuntime>,
  scope: string,
  frame: LocalImStreamFrame,
  isStreaming: boolean,
): Record<string, LocalImSessionRuntime> {
  const existingSession = prev[scope];
  if (!existingSession) return prev;
  let nextStatus = existingSession.status;
  let nextApprovalState = existingSession.approvalState;
  if (isStreaming) {
    nextStatus = 'running';
  } else if (
    frame.status === 'aborted' ||
    frame.status === 'failed' ||
    frame.status === 'error'
  ) {
    nextStatus = 'idle';
    nextApprovalState = 'none';
  } else if (existingSession.status === 'running') {
    nextStatus = 'idle';
  }
  if (
    nextStatus === existingSession.status &&
    nextApprovalState === existingSession.approvalState
  ) {
    return prev;
  }
  return {
    ...prev,
    [scope]: {
      ...existingSession,
      status: nextStatus,
      approvalState: nextApprovalState,
    },
  };
}

function resolveApprovalStatePatch(
  entity: {
    readonly hasPendingApproval: boolean;
    readonly pendingApprovalCount?: number;
  },
  msg: LocalImMessage,
  options?: {
    readonly isCreated?: boolean;
    readonly alreadySeen?: boolean;
    readonly wasPendingUnifiedApproval?: boolean;
  },
): { readonly hasPendingApproval: boolean; readonly pendingApprovalCount?: number } {
  const unified = msg.card?.unifiedApproval;
  if (unified) {
    if (unified.status === 'pending') {
      const nextCount =
        options?.isCreated && !options?.alreadySeen
          ? (entity.pendingApprovalCount ?? 0) + 1
          : entity.pendingApprovalCount;
      return {
        hasPendingApproval: true,
        ...(nextCount !== undefined ? { pendingApprovalCount: nextCount } : {}),
      };
    }
    if (options?.wasPendingUnifiedApproval) {
      const nextCount =
        entity.pendingApprovalCount !== undefined
          ? Math.max(0, entity.pendingApprovalCount - 1)
          : 0;
      return {
        hasPendingApproval: nextCount > 0,
        ...(entity.pendingApprovalCount !== undefined ? { pendingApprovalCount: nextCount } : {}),
      };
    }
    return {
      hasPendingApproval: entity.hasPendingApproval,
      ...(entity.pendingApprovalCount !== undefined
        ? { pendingApprovalCount: entity.pendingApprovalCount }
        : {}),
    };
  }
  if (msg.card?.approval) {
    return {
      hasPendingApproval: msg.card.approval.status === 'pending',
      ...(entity.pendingApprovalCount !== undefined
        ? { pendingApprovalCount: entity.pendingApprovalCount }
        : {}),
    };
  }
  return {
    hasPendingApproval: entity.hasPendingApproval,
    ...(entity.pendingApprovalCount !== undefined
      ? { pendingApprovalCount: entity.pendingApprovalCount }
      : {}),
  };
}

export function reduceChatsForMessage(
  prev: LocalImChat[],
  msg: LocalImMessage,
  shouldIncrementUnread: boolean,
  nextChatRunning: boolean | undefined,
  options?: {
    readonly isCreated?: boolean;
    readonly alreadySeen?: boolean;
    readonly wasPendingUnifiedApproval?: boolean;
  },
): LocalImChat[] {
  const preview = formatImPlainPreview(msg.textMd);
  const isUserCreated = options?.isCreated === true && msg.senderRole === 'user';
  const clearChatScopeDraft = isUserCreated && !msg.topicId;
  return patchChatInList(
    prev,
    msg.chatId,
    (c) => {
      const approvalPatch = resolveApprovalStatePatch(c, msg, options);
      return {
        ...c,
        lastSeq: Math.max(c.lastSeq, msg.seq),
        lastMessagePreview: preview || c.lastMessagePreview,
        lastMessageAt: msg.createdAt,
        readSeq: clearChatScopeDraft ? Math.max(c.readSeq, msg.seq) : c.readSeq,
        unreadCount: clearChatScopeDraft
          ? 0
          : shouldIncrementUnread
            ? c.unreadCount + 1
            : c.unreadCount,
        draftText: clearChatScopeDraft ? null : c.draftText,
        draftReplyToId: clearChatScopeDraft ? null : c.draftReplyToId,
        isRunning: nextChatRunning !== undefined ? nextChatRunning : c.isRunning,
        ...approvalPatch,
      };
    },
    { sort: true },
  );
}

export function reduceTopicsForMessage(
  prev: Record<string, LocalImTopic[]>,
  msg: LocalImMessage,
  shouldIncrementUnread: boolean,
  isTerminalAssistant: boolean,
  options?: {
    readonly isCreated?: boolean;
    readonly alreadySeen?: boolean;
    readonly wasPendingUnifiedApproval?: boolean;
  },
): Record<string, LocalImTopic[]> {
  if (!msg.topicId) return prev;
  const preview = formatImPlainPreview(msg.textMd);
  const isUserCreated = options?.isCreated === true && msg.senderRole === 'user';
  return patchTopicInMap(
    prev,
    msg.chatId,
    msg.topicId,
    (t) => {
      const approvalPatch = resolveApprovalStatePatch(t, msg, options);
      return {
        ...t,
        lastSeq: Math.max(t.lastSeq, msg.seq),
        lastMessagePreview: preview || t.lastMessagePreview,
        lastMessageAt: msg.createdAt,
        readSeq: isUserCreated ? Math.max(t.readSeq, msg.seq) : t.readSeq,
        unreadCount: isUserCreated
          ? 0
          : shouldIncrementUnread
            ? t.unreadCount + 1
            : t.unreadCount,
        draftText: isUserCreated ? null : t.draftText,
        draftReplyToId: isUserCreated ? null : t.draftReplyToId,
        isRunning: isTerminalAssistant ? false : t.isRunning,
        ...approvalPatch,
      };
    },
    { sort: true },
  );
}

export function doesChatMatchMarkAllRead(
  chat: Pick<LocalImChat, 'id' | 'folder'>,
  options?: LocalImMarkAllReadInput,
): boolean {
  if (options?.chatId) return chat.id === options.chatId;
  if (!options?.folder || options.folder === 'all') return true;
  return chat.folder === options.folder;
}

export function reduceMarkAllReadInChats(
  prev: LocalImChat[],
  options?: LocalImMarkAllReadInput,
): LocalImChat[] {
  let changed = false;
  const next = prev.map((c) => {
    if (!doesChatMatchMarkAllRead(c, options)) return c;
    const nextReadSeq = c.kind === 'forum' ? c.readSeq : Math.max(c.readSeq, c.lastSeq);
    if (c.unreadCount === 0 && c.readSeq === nextReadSeq) return c;
    changed = true;
    return { ...c, unreadCount: 0, readSeq: nextReadSeq };
  });
  return changed ? next : prev;
}

export function reduceMarkAllReadInTopics(
  prev: Record<string, LocalImTopic[]>,
  chats: readonly LocalImChat[],
  options?: LocalImMarkAllReadInput,
): Record<string, LocalImTopic[]> {
  const matchedForumIds = new Set(
    chats
      .filter((c) => c.kind === 'forum' && doesChatMatchMarkAllRead(c, options))
      .map((c) => c.id),
  );
  if (options?.chatId) matchedForumIds.add(options.chatId);
  let changed = false;
  const next: Record<string, LocalImTopic[]> = {};
  for (const [chatId, list] of Object.entries(prev)) {
    if (!matchedForumIds.has(chatId)) {
      next[chatId] = list;
      continue;
    }
    let listChanged = false;
    const nextList = list.map((t) => {
      const nextReadSeq = Math.max(t.readSeq, t.lastSeq);
      if (t.unreadCount === 0 && t.readSeq === nextReadSeq) return t;
      listChanged = true;
      return { ...t, unreadCount: 0, readSeq: nextReadSeq };
    });
    if (listChanged) {
      changed = true;
      next[chatId] = nextList;
    } else {
      next[chatId] = list;
    }
  }
  return changed ? next : prev;
}

export function computeFolderCounts(chats: readonly LocalImChat[]): ImFolderCounts {
  let all = 0;
  let chatsCount = 0;
  let topicsCount = 0;
  let channelsCount = 0;
  let pendingApprovalTotal = 0;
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
    const pendingForChat =
      chat.pendingApprovalCount !== undefined
        ? chat.pendingApprovalCount
        : chat.hasPendingApproval
          ? 1
          : 0;
    pendingApprovalTotal += pendingForChat;
    if (chat.hasPendingApproval || pendingForChat > 0) {
      approvalByFolder.all = true;
      approvalByFolder[chat.folder] = true;
    }
  }
  return {
    all,
    chats: chatsCount,
    topics: topicsCount,
    channels: channelsCount,
    pendingApprovalTotal,
    approvalByFolder,
  };
}
