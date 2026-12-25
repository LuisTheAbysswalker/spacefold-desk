import type {
  LocalImAttachment,
  LocalImAutomationCard,
  LocalImBackend,
  LocalImChat,
  LocalImEffort,
  LocalImFolder,
  LocalImMessage,
  LocalImQuotedMessage,
  LocalImReactionState,
  LocalImStreamFrame,
  LocalImTopic,
  LocalImTopicBadgeState,
  LocalImTraceStep,
  LocalImTraceStepOp,
  LocalImUnifiedApprovalStatus,
  SpacefoldDeskImApi,
} from '../../../shared/local-im-types';
import type { CosmicGlyph, StatusTone } from '../../components/ui';
import { formatRelativeTime } from '../../lib/bridge';

export interface ImFolderSpec {
  readonly id: LocalImFolder;
  readonly label: string;
  readonly glyph: CosmicGlyph;
  readonly description: string;
}

export interface ImFolderCounts {
  readonly all: number;
  readonly chats: number;
  readonly topics: number;
  readonly channels: number;
  readonly pendingApprovalTotal: number;
  readonly approvalByFolder: Readonly<Record<LocalImFolder, boolean>>;
}

export const IM_FOLDERS: readonly ImFolderSpec[] = [
  { id: 'all', label: '全部', glyph: 'agentIm', description: '全部会话与推送频道' },
  { id: 'chats', label: '对话', glyph: 'sparkle', description: '独立助手私聊对话' },
  { id: 'topics', label: '专题', glyph: 'stellarVault', description: '多专题 Forum 群组' },
  { id: 'channels', label: '推送', glyph: 'broadcastScreen', description: '早报、告警、定时与情报推送' },
];

export const IM_EFFORT_LABELS: Readonly<Record<LocalImEffort, string>> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: '极致',
};

export const IM_BACKEND_LABELS: Readonly<Record<LocalImBackend, string>> = {
  antigravity: 'Antigravity',
  codex: 'Codex',
};

export function chatScopeKey(chatId: string, topicId?: string | null): string {
  return `${chatId}::${topicId ?? ''}`;
}

export function isChatProtected(chatId: string): boolean {
  return (
    chatId === 'assistant:main' ||
    chatId === 'forum:engineering' ||
    chatId === 'forum:automation' ||
    chatId.startsWith('channel:')
  );
}

export interface ImTopicBadgeMeta {
  readonly label: string;
  readonly tone: StatusTone;
  readonly indicator: 'dot' | 'pulse' | 'orb';
  readonly dotClass: string;
  readonly pillClass: string;
}

export const IM_TOPIC_BADGE_META: Readonly<Record<LocalImTopicBadgeState, ImTopicBadgeMeta>> = {
  active: {
    label: '进行中',
    tone: 'neutral',
    indicator: 'dot',
    dotClass: 'bg-sf-text/60',
    pillClass: 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted',
  },
  running: {
    label: '执行中',
    tone: 'emerald',
    indicator: 'orb',
    dotClass: 'bg-sf-emerald',
    pillClass: 'border-sf-emerald/30 bg-[var(--sf-emerald-soft)] text-sf-emerald',
  },
  awaiting_approval: {
    label: '待审批',
    tone: 'amber',
    indicator: 'pulse',
    dotClass: 'bg-sf-amber',
    pillClass: 'border-sf-amber/35 bg-[var(--sf-amber-soft)] text-sf-amber',
  },
  watching: {
    label: '监控中',
    tone: 'emerald',
    indicator: 'dot',
    dotClass: 'bg-sf-emerald',
    pillClass: 'border-sf-emerald/25 bg-[var(--sf-emerald-soft)] text-sf-emerald',
  },
  warning: {
    label: '需关注',
    tone: 'amber',
    indicator: 'dot',
    dotClass: 'bg-sf-amber',
    pillClass: 'border-sf-amber/35 bg-[var(--sf-amber-soft)] text-sf-amber',
  },
  merged: {
    label: '已合并',
    tone: 'emerald',
    indicator: 'dot',
    dotClass: 'bg-sf-emerald',
    pillClass: 'border-sf-emerald/25 bg-[var(--sf-emerald-soft)] text-sf-emerald',
  },
  completed: {
    label: '已完成',
    tone: 'neutral',
    indicator: 'dot',
    dotClass: 'bg-sf-muted',
    pillClass: 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted',
  },
  failed: {
    label: '失败',
    tone: 'crimson',
    indicator: 'dot',
    dotClass: 'bg-sf-crimson',
    pillClass: 'border-sf-crimson/35 bg-[var(--sf-crimson-soft)] text-sf-crimson',
  },
  paused: {
    label: '已暂停',
    tone: 'neutral',
    indicator: 'dot',
    dotClass: 'bg-sf-muted',
    pillClass: 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted',
  },
};

export function getTopicBadgeMeta(
  badgeState?: LocalImTopicBadgeState | null,
): ImTopicBadgeMeta | null {
  if (!badgeState) return null;
  return IM_TOPIC_BADGE_META[badgeState] ?? null;
}

export interface ImUnifiedApprovalStatusMeta {
  readonly label: string;
  readonly tone: StatusTone;
  readonly indicator: 'dot' | 'pulse' | 'orb';
  readonly resolved: boolean;
}

export const IM_UNIFIED_APPROVAL_STATUS_META: Readonly<
  Record<LocalImUnifiedApprovalStatus, ImUnifiedApprovalStatusMeta>
> = {
  pending: { label: '待审批', tone: 'amber', indicator: 'pulse', resolved: false },
  approved: { label: '已批准', tone: 'emerald', indicator: 'dot', resolved: true },
  executing: { label: '执行中', tone: 'emerald', indicator: 'orb', resolved: true },
  executed: { label: '已执行', tone: 'emerald', indicator: 'dot', resolved: true },
  saved_draft: { label: '已存草稿', tone: 'neutral', indicator: 'dot', resolved: true },
  denied: { label: '已拒绝', tone: 'crimson', indicator: 'dot', resolved: true },
  expired: { label: '已过期', tone: 'neutral', indicator: 'dot', resolved: true },
  superseded_manual: { label: '已自动取消', tone: 'neutral', indicator: 'dot', resolved: true },
  failed: { label: '执行失败', tone: 'crimson', indicator: 'dot', resolved: true },
};

export function getUnifiedApprovalStatusMeta(
  status: LocalImUnifiedApprovalStatus,
): ImUnifiedApprovalStatusMeta {
  return IM_UNIFIED_APPROVAL_STATUS_META[status];
}

export function getAutomationEventToneClasses(
  tone?: LocalImAutomationCard['tone'],
): { readonly pill: string; readonly border: string } {
  switch (tone) {
    case 'success':
      return {
        pill: 'border-sf-emerald/30 bg-[var(--sf-emerald-soft)] text-sf-emerald',
        border: 'border-sf-emerald/25',
      };
    case 'warn':
      return {
        pill: 'border-sf-amber/35 bg-[var(--sf-amber-soft)] text-sf-amber',
        border: 'border-sf-amber/35',
      };
    case 'error':
      return {
        pill: 'border-sf-crimson/35 bg-[var(--sf-crimson-soft)] text-sf-crimson',
        border: 'border-sf-crimson/35',
      };
    case 'info':
      return {
        pill: 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text',
        border: 'border-[var(--sf-border-strong)]',
      };
    default:
      return {
        pill: 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted',
        border: 'border-[var(--sf-border)]',
      };
  }
}

export function isForumDefaultExpanded(
  chat: LocalImChat,
  topics: readonly LocalImTopic[] | undefined,
  selectedChatId: string | null,
): boolean {
  if (selectedChatId === chat.id) return true;
  if (chat.hasPendingApproval || (chat.pendingApprovalCount ?? 0) > 0) return true;
  if ((chat.openTopicCount ?? 0) > 0) return true;
  if (chat.unreadCount > 0) return true;
  if (topics && topics.some((t) => t.status === 'open' || t.hasPendingApproval)) return true;
  return false;
}

export function isChatMuted(chat: Pick<LocalImChat, 'mutedUntil'>, nowMs: number = Date.now()): boolean {
  return chat.mutedUntil !== null && chat.mutedUntil > nowMs;
}

export function parseIsoMs(iso?: string | null): number {
  if (!iso) {
    return 0;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatImListTime(iso?: string | null, nowMs: number = Date.now()): string {
  const ms = parseIsoMs(iso);
  if (ms <= 0) {
    return '';
  }
  return formatRelativeTime(ms, nowMs);
}

export function formatImClock(iso?: string | null): string {
  const ms = parseIsoMs(iso);
  if (ms <= 0) {
    return '';
  }
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatImDayLabel(iso?: string | null, nowMs: number = Date.now()): string {
  const ms = parseIsoMs(iso);
  if (ms <= 0) {
    return '';
  }
  const d = new Date(ms);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return '今天';
  }
  const yesterday = new Date(nowMs - 86_400_000);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) {
    return '昨天';
  }
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear()) {
    return `${mm}月${dd}日`;
  }
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function sortChatsTelegramStyle(chats: readonly LocalImChat[]): LocalImChat[] {
  return [...chats].sort((a, b) => {
    const pinDiff = (b.pinnedRank || 0) - (a.pinnedRank || 0);
    if (pinDiff !== 0) {
      return pinDiff;
    }
    const timeA = Math.max(parseIsoMs(a.lastMessageAt), parseIsoMs(a.updatedAt));
    const timeB = Math.max(parseIsoMs(b.lastMessageAt), parseIsoMs(b.updatedAt));
    if (timeB !== timeA) {
      return timeB - timeA;
    }
    return a.id.localeCompare(b.id);
  });
}

export function sortTopicsTelegramStyle(topics: readonly LocalImTopic[]): LocalImTopic[] {
  return [...topics].sort((a, b) => {
    // Open topics above closed unless pinned
    const pinDiff = (b.pinnedRank || 0) - (a.pinnedRank || 0);
    if (pinDiff !== 0) {
      return pinDiff;
    }
    if (a.status !== b.status) {
      return a.status === 'open' ? -1 : 1;
    }
    const timeA = Math.max(parseIsoMs(a.lastMessageAt), parseIsoMs(a.updatedAt));
    const timeB = Math.max(parseIsoMs(b.lastMessageAt), parseIsoMs(b.updatedAt));
    if (timeB !== timeA) {
      return timeB - timeA;
    }
    return a.id.localeCompare(b.id);
  });
}

export function clampMenuPosition(
  clientX: number,
  clientY: number,
  menuWidth: number,
  menuHeight: number,
  padding: number = 8,
): { readonly x: number; readonly y: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  return {
    x: Math.max(padding, Math.min(clientX, vw - menuWidth - padding)),
    y: Math.max(padding, Math.min(clientY, vh - menuHeight - padding)),
  };
}

// ---------------------------------------------------------------------------
// Optimistic Message Ordering & SSE/HTTP Race Reconciliation
// (Strictly enforces [sse/prompt-http-ordering-race])
// ---------------------------------------------------------------------------

export interface ImDisplayMessage extends LocalImMessage {
  /** Fractional sort key used ONLY while optimistic/streaming before canonical seq lands */
  readonly _sortSeq?: number;
  readonly _optimistic?: boolean;
  /** True while this entry is an ephemeral im_stream placeholder without a canonical seq yet */
  readonly _isStreamPlaceholder?: boolean;
  readonly _activeTool?: string | null;
  /** Highest applied monotonic im_stream frame seq for duplicate/out-of-order delta protection */
  readonly _streamSeq?: number;
  /** True after a seq gap or cold-start delta; deltas are ignored until a snapshot keyframe restores state */
  readonly _streamNeedsSnapshot?: boolean;
}

export function effectiveSortSeq(msg: ImDisplayMessage): number {
  if (typeof msg._sortSeq === 'number' && Number.isFinite(msg._sortSeq)) {
    return msg._sortSeq;
  }
  return msg.seq;
}

function sortDisplayMessages(list: ImDisplayMessage[]): ImDisplayMessage[] {
  return [...list].sort((a, b) => {
    const seqDiff = effectiveSortSeq(a) - effectiveSortSeq(b);
    if (seqDiff !== 0) {
      return seqDiff;
    }
    const timeDiff = parseIsoMs(a.createdAt) - parseIsoMs(b.createdAt);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return a.id.localeCompare(b.id);
  });
}

function maxCanonicalSeq(list: readonly ImDisplayMessage[]): number {
  let max = 0;
  for (const item of list) {
    if (!item._optimistic && item.seq > max) {
      max = item.seq;
    }
  }
  return max;
}

/**
 * Inserts an optimistic outgoing user message anchored right after the current highest
 * canonical seq (e.g. `maxSeq + 0.1 + offset`), guaranteeing that even if an assistant SSE
 * message (`seq = maxSeq + 2`) or stream frame (`maxSeq + 0.6`) arrives BEFORE the HTTP 200
 * response for this user message (`seq = maxSeq + 1`), `[User, Assistant]` order is NEVER inverted.
 */
export function insertOptimisticUserMessage(
  existing: readonly ImDisplayMessage[],
  input: {
    readonly chatId: string;
    readonly topicId?: string | null;
    readonly clientMsgId: string;
    readonly text: string;
    readonly replyTo?: LocalImQuotedMessage | null;
    readonly attachments?: readonly LocalImAttachment[];
  },
): readonly ImDisplayMessage[] {
  if (
    existing.some(
      (m) => m.id === input.clientMsgId || (m.clientMsgId && m.clientMsgId === input.clientMsgId),
    )
  ) {
    return existing;
  }
  const baseSeq = maxCanonicalSeq(existing);
  const pendingCount = existing.filter(
    (m) => m._optimistic && !m._isStreamPlaceholder && m.senderRole === 'user',
  ).length;
  const sortSeq = baseSeq + 0.1 + Math.min(0.39, pendingCount * 0.01);
  const optimistic: ImDisplayMessage = {
    id: input.clientMsgId,
    seq: baseSeq,
    chatId: input.chatId,
    topicId: input.topicId ?? null,
    clientMsgId: input.clientMsgId,
    senderRole: 'user',
    senderName: '我',
    msgKind: 'text',
    textMd: input.text,
    card: null,
    replyToId: input.replyTo?.id ?? null,
    replyTo: input.replyTo ?? null,
    attachments: input.attachments ? [...input.attachments] : [],
    reactionState: null,
    status: 'sending',
    createdAt: new Date().toISOString(),
    editedAt: null,
    _sortSeq: sortSeq,
    _optimistic: true,
    _isStreamPlaceholder: false,
  };
  return sortDisplayMessages([...existing, optimistic]);
}

/**
 * Reconciles a canonical server message (from HTTP 200, `getMessages`, or SSE `im_pts`)
 * into the existing list without duplicates or `[Assistant, User]` inversions.
 *
 * Critically (PITFALLS [sse/prompt-http-ordering-race]):
 * If an ephemeral `im_stream` assistant placeholder arrived before the canonical user message
 * (`seq = base + 1`) landed, the placeholder's provisional `_sortSeq` (`base + 0.6`) would be
 * smaller than the canonical user `seq` (`base + 1`). Whenever a canonical message lands, any
 * active `_isStreamPlaceholder` with `_sortSeq <= incoming.seq` is bumped past `incoming.seq + 0.6`
 * so `[User, Assistant(streaming)]` order is strictly preserved at every frame.
 */
const REACTION_PROGRESSION_RANK: Readonly<
  Record<NonNullable<LocalImReactionState>, number>
> = {
  queued: 1,
  working: 2,
  done: 3,
  error: 3,
};

export function reactionProgressionRank(state: LocalImReactionState): number {
  return state === null ? 0 : REACTION_PROGRESSION_RANK[state];
}

export function reconcileCanonicalMessage(
  existing: readonly ImDisplayMessage[],
  incoming: LocalImMessage,
  options?: { readonly preserveLiveReaction?: boolean },
): ImDisplayMessage[] {
  const cleanIncoming: ImDisplayMessage = {
    ...incoming,
    _sortSeq: undefined,
    _optimistic: false,
    _isStreamPlaceholder: false,
    _activeTool: undefined,
    _streamSeq: undefined,
    _streamNeedsSnapshot: undefined,
  };

  let matchedIdx = existing.findIndex((m) => m.id === incoming.id);
  if (matchedIdx === -1 && incoming.clientMsgId) {
    matchedIdx = existing.findIndex(
      (m) => m.clientMsgId === incoming.clientMsgId || m.id === incoming.clientMsgId,
    );
  }

  let nextList: ImDisplayMessage[];
  if (matchedIdx >= 0) {
    const prev = existing[matchedIdx]!;
    // Preserve replyTo snippet if stale HTTP 200 / patch omits it.
    // For stale creation-time responses (`preserveLiveReaction: true`), never regress/wipe a live SSE reaction;
    // for authoritative canonical updates/snapshots (default), allow explicit `reactionState: null` to clear stale reactions.
    const nextReactionState: LocalImReactionState = options?.preserveLiveReaction
      ? reactionProgressionRank(cleanIncoming.reactionState) >=
        reactionProgressionRank(prev.reactionState)
        ? cleanIncoming.reactionState
        : prev.reactionState
      : cleanIncoming.reactionState;
    const merged: ImDisplayMessage = {
      ...cleanIncoming,
      replyTo: cleanIncoming.replyTo ?? prev.replyTo ?? null,
      reactionState: nextReactionState,
    };
    const replaced = [...existing];
    replaced[matchedIdx] = merged;
    // Also remove any secondary duplicate with same id or clientMsgId
    nextList = replaced.filter((item, idx) => {
      if (idx === matchedIdx) return true;
      if (item.id === merged.id) return false;
      if (merged.clientMsgId && item.clientMsgId === merged.clientMsgId) return false;
      return true;
    });
  } else {
    nextList = [...existing, cleanIncoming];
  }

  // If a canonical abort system pill lands after an SSE blip missed the ephemeral im_stream(aborted),
  // prune any lingering ephemeral stream placeholder so no phantom thinking bubble can remain.
  const prunedList =
    cleanIncoming.senderRole === 'system' && cleanIncoming.status === 'aborted'
      ? nextList.filter((item) => !item._isStreamPlaceholder)
      : nextList;

  // Keep ephemeral assistant stream placeholders anchored AFTER canonical messages that
  // were persisted prior to stream finalization (prevents [Assistant, User] inversion)
  const adjusted = prunedList.map((item) => {
    if (
      item._isStreamPlaceholder &&
      item.id !== cleanIncoming.id &&
      effectiveSortSeq(item) <= cleanIncoming.seq
    ) {
      return {
        ...item,
        seq: Math.max(item.seq, cleanIncoming.seq),
        _sortSeq: Math.max(effectiveSortSeq(item), cleanIncoming.seq + 0.6),
      };
    }
    return item;
  });

  return sortDisplayMessages(adjusted);
}

function upsertTraceStep(
  existing: LocalImTraceStep[] | undefined,
  op: LocalImTraceStepOp,
): LocalImTraceStep[] | undefined {
  if (op.op !== 'upsert') {
    return existing;
  }
  const incoming = op.step;
  if (!existing || existing.length === 0) {
    return [incoming];
  }
  const idx = existing.findIndex((s) => s.id === incoming.id);
  if (idx === -1) {
    return [...existing, incoming];
  }
  const prev = existing[idx]!;
  if (
    prev.title === incoming.title &&
    prev.status === incoming.status &&
    prev.durationSeconds === incoming.durationSeconds
  ) {
    return existing;
  }
  const next = [...existing];
  next[idx] = incoming;
  return next;
}

/**
 * Applies a live `im_stream` frame (snapshot or incremental delta) onto the active stream list.
 * If the assistant message does not yet exist in the list, inserts it at `baseSeq + 0.6`
 * (strictly after any pending optimistic user message at `baseSeq + 0.1..0.49`, and
 * automatically bumped past canonical user messages in `reconcileCanonicalMessage`).
 */
export function applyStreamFrameToMessages(
  existing: readonly ImDisplayMessage[],
  frame: LocalImStreamFrame,
): readonly ImDisplayMessage[] {
  const idx = existing.findIndex((m) => m.id === frame.messageId);
  const nextStatus: LocalImMessage['status'] =
    frame.status === 'final' || frame.status === 'completed'
      ? 'final'
      : frame.status === 'failed' || frame.status === 'error'
        ? 'failed'
        : frame.status === 'aborted'
          ? 'aborted'
          : 'streaming';

  // Aborted or failed ephemeral streams never receive a canonical message with this messageId.
  // Remove the ephemeral placeholder immediately so stale progress banners never linger as phantom bubbles.
  if (nextStatus === 'aborted' || nextStatus === 'failed') {
    if (idx >= 0 && existing[idx]!._isStreamPlaceholder) {
      return existing.filter((m) => m.id !== frame.messageId);
    }
    return existing;
  }

  const isDelta = frame.mode === 'delta';

  if (idx >= 0) {
    const prev = existing[idx]!;
    // Once a canonical persisted message owns this ID, never overwrite it with a trailing ephemeral frame.
    if (!prev._isStreamPlaceholder) {
      return existing;
    }

    if (isDelta) {
      // Waiting on a full snapshot keyframe after a gap or cold-start delta: ignore further deltas.
      if (prev._streamNeedsSnapshot) {
        return existing;
      }
      if (frame.seq !== undefined && prev._streamSeq !== undefined) {
        // Drop duplicate or out-of-order deltas.
        if (frame.seq <= prev._streamSeq) {
          return existing;
        }
        // Detect missed frames (gap: seq > prev._streamSeq + 1): preserve current text and wait for keyframe.
        if (frame.seq > prev._streamSeq + 1) {
          const next = [...existing];
          next[idx] = {
            ...prev,
            _streamNeedsSnapshot: true,
          };
          return next;
        }
      }
    } else if (
      frame.seq !== undefined &&
      prev._streamSeq !== undefined &&
      (frame.seq < prev._streamSeq ||
        (!prev._streamNeedsSnapshot &&
          frame.seq === prev._streamSeq &&
          nextStatus === prev.status))
    ) {
      return existing;
    }

    const nextTextMd = isDelta ? `${prev.textMd}${frame.textDelta ?? ''}` : (frame.textMd ?? '');
    if (nextStatus === 'final' && !nextTextMd.trim()) {
      return existing.filter((m) => m.id !== frame.messageId);
    }
    const nextActiveTool =
      nextStatus !== 'streaming'
        ? null
        : isDelta
          ? frame.activeTool !== undefined
            ? (frame.activeTool ?? null)
            : (prev._activeTool ?? null)
          : (frame.activeTool ?? null);
    const nextShowStop = nextStatus === 'streaming';
    const nextTraceSteps =
      frame.traceSteps !== undefined
        ? frame.traceSteps
        : frame.traceStepOp !== undefined
          ? upsertTraceStep(prev.card?.traceSteps, frame.traceStepOp)
          : prev.card?.traceSteps;
    const nextStreamSeq = frame.seq !== undefined ? frame.seq : prev._streamSeq;
    const nextNeedsSnapshot = isDelta ? Boolean(prev._streamNeedsSnapshot) : false;

    if (
      prev.textMd === nextTextMd &&
      prev.status === nextStatus &&
      (prev._activeTool ?? null) === nextActiveTool &&
      Boolean(prev.card?.showStopButton) === nextShowStop &&
      nextTraceSteps === prev.card?.traceSteps &&
      prev._streamSeq === nextStreamSeq &&
      Boolean(prev._streamNeedsSnapshot) === nextNeedsSnapshot
    ) {
      return existing;
    }
    const nextCard = {
      ...(prev.card ?? {}),
      traceSteps: nextTraceSteps,
      showStopButton: nextShowStop,
    };
    const next = [...existing];
    next[idx] = {
      ...prev,
      textMd: nextTextMd,
      status: nextStatus,
      card: nextCard,
      _activeTool: nextActiveTool,
      _streamSeq: nextStreamSeq,
      _streamNeedsSnapshot: nextNeedsSnapshot,
    };
    return next;
  }

  // Never conjure a brand-new phantom placeholder when a terminal frame arrives without an active stream.
  if (nextStatus !== 'streaming') {
    return existing;
  }

  const baseSeq = maxCanonicalSeq(existing);
  // Cold-start delta with no existing placeholder (e.g. reload mid-run): render an empty thinking
  // placeholder and wait for the next keyframe snapshot instead of showing a dangling mid-sentence fragment.
  const initialTextMd = isDelta ? '' : (frame.textMd ?? '');
  const initialTraceSteps = isDelta
    ? undefined
    : frame.traceSteps !== undefined
      ? frame.traceSteps
      : frame.traceStepOp !== undefined
        ? [frame.traceStepOp.step]
        : undefined;
  const streamingMsg: ImDisplayMessage = {
    id: frame.messageId,
    seq: baseSeq,
    chatId: frame.chatId,
    topicId: frame.topicId ?? null,
    clientMsgId: null,
    senderRole: 'assistant',
    senderName: 'Agent',
    msgKind: 'stream',
    textMd: initialTextMd,
    card: {
      traceSteps: initialTraceSteps,
      showStopButton: nextStatus === 'streaming',
    },
    replyToId: null,
    replyTo: null,
    attachments: [],
    reactionState: null,
    status: nextStatus,
    createdAt: new Date().toISOString(),
    editedAt: null,
    _sortSeq: baseSeq + 0.6,
    _optimistic: true,
    _isStreamPlaceholder: true,
    _activeTool: frame.activeTool ?? null,
    _streamSeq: isDelta ? undefined : frame.seq,
    _streamNeedsSnapshot: isDelta,
  };
  return sortDisplayMessages([...existing, streamingMsg]);
}

export function markOptimisticMessageFailed(
  existing: readonly ImDisplayMessage[],
  clientMsgId: string,
): ImDisplayMessage[] {
  return existing.map((m) =>
    m.clientMsgId === clientMsgId || m.id === clientMsgId
      ? { ...m, status: 'failed', reactionState: 'error' }
      : m,
  );
}

// ---------------------------------------------------------------------------
// Parent-Owned Composer Draft & In-Flight Lock Cache
// (Strictly enforces [react/subform-inflight-lock] & [slack/draft-sync-debounce-race])
// ---------------------------------------------------------------------------

export const IM_DRAFT_DEBOUNCE_MS = 400;

export interface ImDraftEntry {
  readonly text: string;
  readonly replyTo: LocalImQuotedMessage | null;
  readonly attachments: readonly LocalImAttachment[];
}

export interface ImPendingDraftTimer {
  readonly chatId: string;
  readonly topicId: string | null;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly baseSeq?: number;
}

export interface ImComposerCache {
  draftsByScope: Record<string, ImDraftEntry>;
  readonly pendingSaveTimers: Map<string, ImPendingDraftTimer>;
  readonly inFlightDraftSaves: Map<string, number>;
  readonly sendingScopes: Set<string>;
  readonly uploadingScopes: Set<string>;
  readonly listeners: Set<() => void>;
}

export function createImComposerCache(): ImComposerCache {
  return {
    draftsByScope: {},
    pendingSaveTimers: new Map(),
    inFlightDraftSaves: new Map(),
    sendingScopes: new Set(),
    uploadingScopes: new Set(),
    listeners: new Set(),
  };
}

export function notifyImComposerCache(cache: ImComposerCache): void {
  for (const listener of cache.listeners) {
    listener();
  }
}

export function getDraftEntry(cache: ImComposerCache, scopeKey: string): ImDraftEntry {
  return (
    cache.draftsByScope[scopeKey] ?? {
      text: '',
      replyTo: null,
      attachments: [],
    }
  );
}

export function cancelPendingImDraft(cache: ImComposerCache, scopeKey: string): void {
  const pending = cache.pendingSaveTimers.get(scopeKey);
  if (pending !== undefined) {
    clearTimeout(pending.timer);
    cache.pendingSaveTimers.delete(scopeKey);
  }
}

export function persistImDraftNow(
  imApi: SpacefoldDeskImApi,
  cache: ImComposerCache,
  chatId: string,
  topicId?: string | null,
  baseSeq?: number,
): void {
  const scopeKey = chatScopeKey(chatId, topicId);
  const entry = getDraftEntry(cache, scopeKey);
  const normalizedTopicId = topicId ?? null;
  const nextCount = (cache.inFlightDraftSaves.get(scopeKey) ?? 0) + 1;
  cache.inFlightDraftSaves.set(scopeKey, nextCount);
  const decrement = (): void => {
    const current = cache.inFlightDraftSaves.get(scopeKey) ?? 0;
    if (current <= 1) {
      cache.inFlightDraftSaves.delete(scopeKey);
    } else {
      cache.inFlightDraftSaves.set(scopeKey, current - 1);
    }
  };
  try {
    const req = imApi.saveDraft({
      chatId,
      topicId: normalizedTopicId ?? undefined,
      text: entry.text,
      replyToId: entry.replyTo?.id ?? null,
      ...(baseSeq !== undefined ? { baseSeq } : {}),
    });
    void Promise.resolve(req).catch(() => undefined).finally(decrement);
  } catch {
    decrement();
  }
}

export function flushPendingImDraft(
  imApi: SpacefoldDeskImApi,
  cache: ImComposerCache,
  chatId: string,
  topicId?: string | null,
  baseSeq?: number,
): void {
  const scopeKey = chatScopeKey(chatId, topicId);
  const pending = cache.pendingSaveTimers.get(scopeKey);
  if (pending === undefined) {
    return;
  }
  clearTimeout(pending.timer);
  cache.pendingSaveTimers.delete(scopeKey);
  persistImDraftNow(imApi, cache, pending.chatId, pending.topicId, baseSeq ?? pending.baseSeq);
}

export function flushAllPendingImDrafts(
  imApi: SpacefoldDeskImApi,
  cache: ImComposerCache,
): void {
  for (const [scopeKey, pending] of Array.from(cache.pendingSaveTimers.entries())) {
    clearTimeout(pending.timer);
    cache.pendingSaveTimers.delete(scopeKey);
    persistImDraftNow(imApi, cache, pending.chatId, pending.topicId, pending.baseSeq);
  }
}

export function schedulePersistImDraft(
  imApi: SpacefoldDeskImApi,
  cache: ImComposerCache,
  chatId: string,
  topicId?: string | null,
  baseSeq?: number,
): void {
  const scopeKey = chatScopeKey(chatId, topicId);
  const existing = cache.pendingSaveTimers.get(scopeKey);
  if (existing !== undefined) {
    clearTimeout(existing.timer);
  }
  const normalizedTopicId = topicId ?? null;
  const timer = setTimeout(() => {
    cache.pendingSaveTimers.delete(scopeKey);
    persistImDraftNow(imApi, cache, chatId, normalizedTopicId, baseSeq);
  }, IM_DRAFT_DEBOUNCE_MS);
  cache.pendingSaveTimers.set(scopeKey, {
    chatId,
    topicId: normalizedTopicId,
    timer,
    baseSeq,
  });
}

/**
 * Safely merges a remote `draft_updated` push event into local cache without
 * clobbering uncommitted local edits while a debounce timer, in-flight draft save,
 * or active message send is in progress (per [slack/draft-sync-debounce-race]).
 */
export function applyRemoteImDraftUpdate(
  cache: ImComposerCache,
  chatId: string,
  topicId: string | null | undefined,
  remoteText: string,
  remoteReplyTo?: LocalImQuotedMessage | null,
): void {
  const scopeKey = chatScopeKey(chatId, topicId);
  if (
    cache.pendingSaveTimers.has(scopeKey) ||
    (cache.inFlightDraftSaves.get(scopeKey) ?? 0) > 0 ||
    cache.sendingScopes.has(scopeKey)
  ) {
    return;
  }
  const current = getDraftEntry(cache, scopeKey);
  const nextReplyTo = remoteReplyTo !== undefined ? remoteReplyTo : current.replyTo;
  if (current.text === remoteText && current.replyTo?.id === nextReplyTo?.id) {
    return;
  }
  cache.draftsByScope = {
    ...cache.draftsByScope,
    [scopeKey]: {
      ...current,
      text: remoteText,
      replyTo: nextReplyTo,
    },
  };
  notifyImComposerCache(cache);
}
