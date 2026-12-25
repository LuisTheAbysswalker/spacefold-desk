import {
  LocalImChatSchema,
  LocalImMessageSchema,
  LocalImTopicSchema,
  type LocalImChat,
  type LocalImMessage,
  type LocalImPtsEvent,
  type LocalImTopic,
} from '../../../shared/local-im-types';

const MAX_NOTIFIED_IDS = 200;
const MAX_CHAT_META_CACHE = 500;
const MAX_TOPIC_META_CACHE = 500;

export interface LocalImNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly chatId: string;
  readonly topicId?: string | null;
  readonly messageId?: string | null;
}

interface ChatMetaEntry {
  title: string;
  mutedUntil: number | null;
  kind?: string;
}

function compactPreview(text: string, maxLen = 140): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

/**
 * Evaluates incoming `im_pts` events against cached chat mute states and deduplication history
 * to emit desktop notification payloads for assistant replies, pending approvals, and alerts.
 */
export class LocalImNotificationFilter {
  private readonly now: () => number;
  private readonly chatMetaCache = new Map<string, ChatMetaEntry>();
  private readonly topicTitleCache = new Map<string, string>();
  private readonly notifiedMessageIds = new Set<string>();

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  hasCachedChats(): boolean {
    return this.chatMetaCache.size > 0;
  }

  clearChatMeta(): void {
    this.chatMetaCache.clear();
    this.topicTitleCache.clear();
  }

  clearAll(): void {
    this.chatMetaCache.clear();
    this.topicTitleCache.clear();
    this.notifiedMessageIds.clear();
  }

  ingestChatList(chats: readonly LocalImChat[]): void {
    for (const chat of chats) {
      this.ingestChat(chat);
    }
  }

  ingestChat(chat: LocalImChat): void {
    this.chatMetaCache.delete(chat.id);
    this.chatMetaCache.set(chat.id, {
      title: chat.title,
      mutedUntil: chat.mutedUntil ?? null,
      kind: chat.kind,
    });
    while (this.chatMetaCache.size > MAX_CHAT_META_CACHE) {
      const oldestKey = this.chatMetaCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.chatMetaCache.delete(oldestKey);
    }
  }

  ingestTopicList(topics: readonly LocalImTopic[]): void {
    for (const topic of topics) {
      this.ingestTopic(topic);
    }
  }

  ingestTopic(topic: LocalImTopic): void {
    const key = `${topic.chatId}::${topic.id}`;
    this.topicTitleCache.delete(key);
    this.topicTitleCache.set(key, topic.title);
    while (this.topicTitleCache.size > MAX_TOPIC_META_CACHE) {
      const oldestKey = this.topicTitleCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.topicTitleCache.delete(oldestKey);
    }
  }

  private getChatMetaLru(chatId: string): ChatMetaEntry | undefined {
    const entry = this.chatMetaCache.get(chatId);
    if (entry !== undefined) {
      this.chatMetaCache.delete(chatId);
      this.chatMetaCache.set(chatId, entry);
    }
    return entry;
  }

  private getTopicTitleLru(chatId: string, topicId: string | null | undefined): string | undefined {
    if (!topicId) {
      return undefined;
    }
    const key = `${chatId}::${topicId}`;
    const title = this.topicTitleCache.get(key);
    if (title !== undefined) {
      this.topicTitleCache.delete(key);
      this.topicTitleCache.set(key, title);
    }
    return title;
  }

  deleteChat(chatId: string): void {
    this.chatMetaCache.delete(chatId);
    const prefix = `${chatId}::`;
    for (const key of Array.from(this.topicTitleCache.keys())) {
      if (key.startsWith(prefix)) {
        this.topicTitleCache.delete(key);
      }
    }
  }

  updateFromPtsEvent(event: LocalImPtsEvent): void {
    if (event.eventType === 'chat_deleted') {
      this.deleteChat(event.chatId);
      return;
    }
    if (typeof event.payload !== 'object' || event.payload === null) {
      return;
    }
    const rec = event.payload as Record<string, unknown>;
    if (event.eventType === 'topic_upserted') {
      const topicCandidate = rec.topic ?? rec;
      const parsedTopic = LocalImTopicSchema.safeParse(topicCandidate);
      if (parsedTopic.success) {
        this.ingestTopic(parsedTopic.data);
      }
      return;
    }
    const chatCandidate = rec.chat ?? (event.eventType === 'chat_upserted' ? rec : null);
    if (chatCandidate) {
      const parsedChat = LocalImChatSchema.safeParse(chatCandidate);
      if (parsedChat.success) {
        this.ingestChat(parsedChat.data);
      }
    }
  }

  isChatMuted(chatId: string, payload?: unknown): boolean {
    if (typeof payload === 'object' && payload !== null) {
      const rec = payload as Record<string, unknown>;
      if (typeof rec.mutedUntil === 'number' && rec.mutedUntil > this.now()) {
        return true;
      }
      if (typeof rec.chat === 'object' && rec.chat !== null) {
        const chatRec = rec.chat as Record<string, unknown>;
        if (typeof chatRec.mutedUntil === 'number' && chatRec.mutedUntil > this.now()) {
          return true;
        }
      }
    }
    const cached = this.getChatMetaLru(chatId);
    if (cached && cached.mutedUntil !== null && cached.mutedUntil > this.now()) {
      return true;
    }
    return false;
  }

  evaluatePtsEvent(event: LocalImPtsEvent): LocalImNotificationPayload | null {
    // Engine emits canonical LocalImPtsEventType values; only message creation/updates can notify.
    if (event.eventType !== 'message_created' && event.eventType !== 'message_updated') {
      return null;
    }
    if (this.isChatMuted(event.chatId, event.payload)) {
      return null;
    }

    const payloadRec =
      typeof event.payload === 'object' && event.payload !== null
        ? (event.payload as Record<string, unknown>)
        : null;
    const rawMsg = payloadRec?.message ?? payloadRec;
    const parsedMsg = LocalImMessageSchema.safeParse(rawMsg);
    if (!parsedMsg.success) {
      return null;
    }
    const message: LocalImMessage = parsedMsg.data;

    const unifiedApproval = message.card?.unifiedApproval ?? null;
    const automationEvent = message.card?.automationEvent ?? null;
    const isPendingUnifiedApproval = unifiedApproval?.status === 'pending';
    const isApprovalEvent =
      message.msgKind === 'approval' ||
      message.card?.approval?.status === 'pending' ||
      isPendingUnifiedApproval;
    const isAlertEvent =
      message.msgKind === 'alert' ||
      (event.chatId === 'channel:alerts' && message.senderRole !== 'user');

    if (message.senderRole === 'user') {
      return null;
    }
    if (
      !isApprovalEvent &&
      !isAlertEvent &&
      (message.status === 'streaming' || message.status === 'sending')
    ) {
      return null;
    }
    // Don't re-notify an already resolved approval (legacy session approval or unified approval)
    if (
      message.msgKind === 'approval' &&
      message.card?.approval &&
      message.card.approval.status !== 'pending'
    ) {
      return null;
    }
    if (unifiedApproval && unifiedApproval.status !== 'pending') {
      return null;
    }
    if (this.notifiedMessageIds.has(message.id)) {
      return null;
    }
    this.rememberNotifiedId(message.id);

    const cachedMeta = this.getChatMetaLru(event.chatId);
    const resolvedTopicId = event.topicId ?? message.topicId ?? null;
    const topicTitle = this.getTopicTitleLru(event.chatId, resolvedTopicId);
    const payloadChatTitle =
      payloadRec &&
      typeof payloadRec.chat === 'object' &&
      payloadRec.chat !== null &&
      typeof (payloadRec.chat as Record<string, unknown>).title === 'string'
        ? ((payloadRec.chat as Record<string, unknown>).title as string)
        : undefined;
    const chatTitle = payloadChatTitle || cachedMeta?.title || message.senderName || 'Agent IM';
    const scopedTitle = topicTitle ? `${chatTitle} · ${topicTitle}` : chatTitle;

    let title: string;
    let body: string;
    const rawPreview =
      (message.textMd ? compactPreview(message.textMd) : '') ||
      (typeof payloadRec?.preview === 'string' ? compactPreview(payloadRec.preview) : '');

    if (isPendingUnifiedApproval && unifiedApproval) {
      const label = unifiedApproval.title || unifiedApproval.sourceLabel || scopedTitle;
      title = unifiedApproval.needsAttention ? `需重点审批 · ${label}` : `需要审批 · ${label}`;
      const originPrefix = unifiedApproval.originChatLabel
        ? `[${unifiedApproval.originChatLabel}] `
        : '';
      const snippet = compactPreview(
        unifiedApproval.proposedText || unifiedApproval.readOnlySummary || message.textMd,
      );
      body = `${originPrefix}${snippet || '收到待审批操作，点击查看并处理'}`;
    } else if (isApprovalEvent) {
      title = `需要审批 · ${scopedTitle}`;
      body = rawPreview || 'Agent 请求执行需要审批的操作，点击查看并处理';
    } else if (isAlertEvent) {
      title = `系统告警 · ${scopedTitle}`;
      body = rawPreview || '收到新的系统告警消息';
    } else if (automationEvent) {
      const badgePrefix =
        automationEvent.badgeText &&
        (automationEvent.tone === 'error' || automationEvent.tone === 'warn')
          ? `[${automationEvent.badgeText}] `
          : '';
      title = `${badgePrefix}${scopedTitle}`;
      const headline = compactPreview(automationEvent.headline);
      body =
        headline ||
        rawPreview ||
        (automationEvent.badgeText
          ? `${automationEvent.sourceLabel} · ${automationEvent.badgeText}`
          : '收到新的自动化更新');
    } else {
      title = scopedTitle;
      body = rawPreview || '收到新的助手回复';
    }

    return {
      title,
      body,
      chatId: event.chatId,
      topicId: resolvedTopicId,
      messageId: message.id ?? null,
    };
  }

  private rememberNotifiedId(messageId: string): void {
    this.notifiedMessageIds.add(messageId);
    if (this.notifiedMessageIds.size > MAX_NOTIFIED_IDS) {
      const oldest = this.notifiedMessageIds.values().next().value;
      if (oldest !== undefined) {
        this.notifiedMessageIds.delete(oldest);
      }
    }
  }
}
