import { extractSlackMessageText } from './blocks-text';
import { extractSlackFilesFromRaw, type StoredSlackFileAttachment } from './files';

export interface RawSlackMessageEvent {
  type?: string;
  subtype?: string;
  hidden?: boolean;
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  files?: unknown[];
  blocks?: unknown[];
  attachments?: unknown[];
}

export interface SlackFilterOptions {
  allowedBotIds?: ReadonlySet<string>;
  mutedChannelIds?: ReadonlySet<string>;
  mutedBotIds?: ReadonlySet<string>;
}

export interface MatchedSlackMessage {
  matched: true;
  source: 'dm' | 'mention';
  channelId: string;
  channelType: 'channel' | 'group' | 'im' | 'mpim';
  messageTs: string;
  threadTs: string | null;
  senderId: string;
  botId: string | null;
  text: string;
  hasFiles: boolean;
  files: StoredSlackFileAttachment[];
  messageCreatedAt: number;
}

export interface RejectedSlackMessage {
  matched: false;
  reason:
    | 'not_message'
    | 'hidden'
    | 'disallowed_subtype'
    | 'missing_fields'
    | 'self_message'
    | 'muted_channel'
    | 'muted_bot'
    | 'bot_message'
    | 'not_targeted';
}

export type SlackFilterResult = MatchedSlackMessage | RejectedSlackMessage;

export interface MyReplyWatermarkInput {
  scopeKey: string;
  scopeKind: 'dm' | 'thread';
  channelId: string;
  channelType: 'channel' | 'group' | 'im' | 'mpim';
  threadTs: string | null;
  replyTs: string;
  replyMicros: number;
  replyText: string;
}

const ALLOWED_SUBTYPES = new Set<string | undefined>([
  undefined,
  'file_share',
  'thread_broadcast',
]);

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches direct Slack user mentions `<@U12345>` or `<@U12345|name>` with strict token boundary.
 * Prevents prefix collisions (e.g. `<@U123456>` will NOT match `U12345`) and ignores `<!here>` / `<!channel>`.
 */
export function buildDirectMentionRegex(userId: string): RegExp {
  return new RegExp(`<@${escapeRegex(userId)}(?:\\|[^>]*)?>`);
}

export function inferChannelType(
  rawChannelType: string | undefined,
  channelId: string,
): 'channel' | 'group' | 'im' | 'mpim' {
  if (
    rawChannelType === 'channel' ||
    rawChannelType === 'group' ||
    rawChannelType === 'im' ||
    rawChannelType === 'mpim'
  ) {
    return rawChannelType;
  }
  if (channelId.startsWith('D')) {
    return 'im';
  }
  if (channelId.startsWith('G')) {
    return 'group';
  }
  return 'channel';
}

/**
 * Converts a Slack timestamp string (e.g. `"1733300500.000200"`) into an exact
 * integer microsecond value (safe inside JS Number.MAX_SAFE_INTEGER through year 2255)
 * so timestamp comparisons never suffer float64 precision loss.
 */
export function parseSlackTsToMicros(ts: string): number {
  const trimmed = ts.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) {
    return 0;
  }
  const sec = Number(match[1]);
  const fracRaw = (match[2] ?? '').slice(0, 6).padEnd(6, '0');
  const micros = Number(fracRaw);
  if (!Number.isSafeInteger(sec) || !Number.isSafeInteger(micros) || sec <= 0) {
    return 0;
  }
  const total = sec * 1_000_000 + micros;
  return Number.isSafeInteger(total) ? total : 0;
}

export function parseSlackTsToMs(ts: string): number {
  const micros = parseSlackTsToMicros(ts);
  if (micros > 0) {
    return Math.floor(micros / 1000);
  }
  const num = Number(ts);
  if (Number.isFinite(num) && num > 0) {
    return Math.floor(num * 1000);
  }
  return Date.now();
}

export function buildDmScopeKey(channelId: string): string {
  return `dm:${channelId}`;
}

export function buildThreadScopeKey(channelId: string, rootTs: string): string {
  return `thread:${channelId}:${rootTs}`;
}

/**
 * Canonical conversation identifier for Slack Inbox aggregation & indexed queries:
 * - 1v1 DM (`channelType === 'im'` or `source === 'dm'`): `dm:<channelId>` (per person)
 * - Channel / group / MPIM: `thread:<channelId>:<threadTs || messageTs>` (per thread)
 */
export function buildSlackConversationKey(params: {
  channelId: string;
  channelType?: string;
  source?: string;
  messageTs: string;
  threadTs?: string | null;
}): string {
  const normalizedType = inferChannelType(params.channelType, params.channelId);
  if (normalizedType === 'im' || params.source?.toLowerCase() === 'dm') {
    return buildDmScopeKey(params.channelId);
  }
  const trimmedThreadTs = params.threadTs?.trim();
  const rootTs =
    trimmedThreadTs && trimmedThreadTs.length > 0 ? trimmedThreadTs : params.messageTs;
  return buildThreadScopeKey(params.channelId, rootTs);
}

/**
 * Returns the exact reply-watermark scope keys that prove the current user has replied
 * to a given incoming message:
 * - 1v1 DM top-level message: either a later DM message OR a thread reply attached to it
 * - 1v1 DM threaded message: a later reply in that exact DM thread
 * - Channel / group / MPIM mention: ONLY a later reply in that exact thread (`threadTs ?? messageTs`)
 */
export function resolveCandidateReplyScopeKeys(params: {
  channelId: string;
  channelType: string;
  messageTs: string;
  threadTs: string | null;
}): string[] {
  const normalizedType = inferChannelType(params.channelType, params.channelId);
  if (normalizedType === 'im') {
    if (params.threadTs && params.threadTs !== params.messageTs) {
      return [buildThreadScopeKey(params.channelId, params.threadTs)];
    }
    return [
      buildDmScopeKey(params.channelId),
      buildThreadScopeKey(params.channelId, params.messageTs),
    ];
  }
  const rootTs =
    params.threadTs && params.threadTs !== params.messageTs
      ? params.threadTs
      : params.messageTs;
  return [buildThreadScopeKey(params.channelId, rootTs)];
}

/**
 * Extracts a monotonic self-reply watermark from an authenticated user's own Slack message
 * (received in real time via Socket Mode or bulk-fetched during sync).
 * Only captures exact 1v1 DM replies and thread replies — never top-level channel chatter.
 */
export function extractMyReplyWatermark(
  event: RawSlackMessageEvent,
  myUserId: string,
): MyReplyWatermarkInput | null {
  if (event.type !== 'message' || event.hidden === true) {
    return null;
  }
  if (!ALLOWED_SUBTYPES.has(event.subtype)) {
    return null;
  }
  const senderId = event.user?.trim() ?? '';
  if (senderId.length === 0 || senderId !== myUserId) {
    return null;
  }
  const channelId = event.channel?.trim() ?? '';
  const replyTs = event.ts?.trim() ?? '';
  const replyMicros = parseSlackTsToMicros(replyTs);
  if (channelId.length === 0 || replyTs.length === 0 || replyMicros <= 0) {
    return null;
  }

  const channelType = inferChannelType(event.channel_type, channelId);
  const rawThreadTs = event.thread_ts?.trim() ?? '';
  const threadTs = rawThreadTs.length > 0 && rawThreadTs !== replyTs ? rawThreadTs : null;
  const replyText = extractSlackMessageText(event);

  if (threadTs !== null) {
    return {
      scopeKey: buildThreadScopeKey(channelId, threadTs),
      scopeKind: 'thread',
      channelId,
      channelType,
      threadTs,
      replyTs,
      replyMicros,
      replyText,
    };
  }

  if (channelType === 'im') {
    return {
      scopeKey: buildDmScopeKey(channelId),
      scopeKind: 'dm',
      channelId,
      channelType: 'im',
      threadTs: null,
      replyTs,
      replyMicros,
      replyText,
    };
  }

  return null;
}

/**
 * Pure rule-based Slack message filter (0 LLM cost):
 * 1. Only `event.type === 'message'` and `hidden !== true`
 * 2. Only `undefined`, `file_share`, or `thread_broadcast` subtypes
 * 3. Excludes self messages, `USLACKBOT`, and bots (unless explicitly allowlisted)
 * 4. Matches 1v1 DM (`channel_type === 'im'` or `D...`) OR boundary-checked `<@myUserId>`
 * 5. Normalizes `thread_ts` (only non-null when `thread_ts !== ts`)
 */
export function evaluateSlackMessage(
  event: RawSlackMessageEvent,
  myUserId: string,
  options: SlackFilterOptions = {},
): SlackFilterResult {
  if (event.type !== 'message') {
    return { matched: false, reason: 'not_message' };
  }
  if (event.hidden === true) {
    return { matched: false, reason: 'hidden' };
  }
  if (!ALLOWED_SUBTYPES.has(event.subtype)) {
    return { matched: false, reason: 'disallowed_subtype' };
  }

  const channelId = event.channel?.trim() ?? '';
  const messageTs = event.ts?.trim() ?? '';
  const senderId = event.user?.trim() ?? '';
  if (channelId.length === 0 || messageTs.length === 0 || senderId.length === 0) {
    return { matched: false, reason: 'missing_fields' };
  }

  if (senderId === myUserId) {
    return { matched: false, reason: 'self_message' };
  }

  if (options.mutedChannelIds?.has(channelId)) {
    return { matched: false, reason: 'muted_channel' };
  }

  const botId = event.bot_id?.trim() || null;
  if (botId !== null && options.mutedBotIds?.has(botId)) {
    return { matched: false, reason: 'muted_bot' };
  }

  const allowedBots = options.allowedBotIds;
  const isAllowedBot = Boolean(botId && allowedBots?.has(botId));
  if (senderId === 'USLACKBOT' || (botId !== null && !isAllowedBot)) {
    return { matched: false, reason: 'bot_message' };
  }

  const channelType = inferChannelType(event.channel_type, channelId);
  const text = extractSlackMessageText(event);

  let source: 'dm' | 'mention';
  if (channelType === 'im') {
    source = 'dm';
  } else if (buildDirectMentionRegex(myUserId).test(text)) {
    source = 'mention';
  } else {
    return { matched: false, reason: 'not_targeted' };
  }

  const normalizedThreadTs =
    event.thread_ts && event.thread_ts.trim().length > 0 && event.thread_ts !== messageTs
      ? event.thread_ts
      : null;

  const files = extractSlackFilesFromRaw(event.files);
  const hasFiles =
    event.subtype === 'file_share' ||
    files.length > 0 ||
    (Array.isArray(event.files) && event.files.length > 0);

  return {
    matched: true,
    source,
    channelId,
    channelType,
    messageTs,
    threadTs: normalizedThreadTs,
    senderId,
    botId,
    text,
    hasFiles,
    files,
    messageCreatedAt: parseSlackTsToMs(messageTs),
  };
}
