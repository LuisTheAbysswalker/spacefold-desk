export { formatFileSize } from '../../../shared/format-utils';
import { CURATED_SLACK_REACTIONS } from '../../../shared/slack-emoji';
import type {
  SlackContextMessage,
  SlackReactionOption,
  SlackTodoCounts,
  SlackTodoItem,
  SlackTodoStatus,
} from '../../../shared/types';
import type { StatusTone } from '../../components/ui';
import { assertNever } from '../../lib/exhaustive';

export type SlackActivePopover = 'none' | 'reaction' | 'snooze' | 'agy' | 'tone' | 'link' | 'mention';

export type SlackSourceFilter = 'all' | 'dm' | 'mention';

export const SOURCE_FILTER_OPTIONS: readonly {
  readonly id: SlackSourceFilter;
  readonly label: string;
}[] = [
  { id: 'all', label: '全部' },
  { id: 'dm', label: '私信' },
  { id: 'mention', label: '@我' },
];

export interface SlackInboxNotifyAction {
  readonly label: string;
  readonly onClick: () => void | Promise<void>;
}

export interface SlackInboxNotifyOptions {
  readonly action?: SlackInboxNotifyAction;
  readonly durationMs?: number;
}

export interface EnsureSlackContextResult {
  readonly ok: boolean;
  readonly messages: readonly SlackContextMessage[];
  readonly errorMessage?: string;
}

export type ListSliceState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly items: readonly SlackTodoItem[] }
  | { readonly status: 'error'; readonly message: string; readonly missingSidecar: boolean };

export type ContextSliceState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly mode: 'thread' | 'channel';
      readonly messages: readonly SlackContextMessage[];
    }
  | { readonly status: 'error'; readonly message: string };

export interface CachedSlackTodoContext {
  readonly mode: 'thread' | 'channel';
  readonly messages: readonly SlackContextMessage[];
}

export interface TodoChannelGroup {
  readonly key: string;
  readonly label: string;
  readonly isDmGroup: boolean;
  readonly latestCreatedAt: number;
  readonly items: readonly SlackTodoItem[];
}

export interface TodoConversationCluster {
  readonly key: string;
  readonly isDm: boolean;
  readonly isThreadCluster: boolean;
  readonly representative: SlackTodoItem; // newest item in cluster
  readonly items: readonly SlackTodoItem[]; // chronological oldest -> newest (for timeline)
  readonly latestCreatedAt: number;
  readonly participantNames: readonly string[]; // unique senderNames newest-first
}

export interface TodoChannelClusterGroup {
  readonly key: string;
  readonly label: string;
  readonly isDmGroup: boolean;
  readonly latestCreatedAt: number;
  readonly totalMessageCount: number;
  readonly clusters: readonly TodoConversationCluster[];
}

export const EMPTY_CONTEXT_MESSAGES: readonly SlackContextMessage[] = [];
export const EMPTY_REACTION_LIST: readonly string[] = [];

export const FILTER_TABS: readonly { readonly id: SlackTodoStatus; readonly label: string }[] = [
  { id: 'pending', label: '待处理' },
  { id: 'snoozed', label: '已延后' },
  { id: 'replied', label: '已回复' },
  { id: 'done', label: '已完成' },
  { id: 'ignored', label: '已忽略' },
];

export const DEFAULT_REACTION_OPTIONS: readonly SlackReactionOption[] = CURATED_SLACK_REACTIONS.map(
  (item) => ({
    emoji: item.emoji,
    count: 0,
    source: 'preset' as const,
  }),
);

export const SNOOZE_OPTIONS: readonly {
  readonly until: string;
  readonly label: string;
  readonly hint: string;
}[] = [
  { until: '30m', label: '30 分钟后', hint: '30m' },
  { until: '1h', label: '1 小时后', hint: '1h' },
  { until: 'today_18', label: '今天 18:00', hint: '18:00' },
  { until: 'tomorrow_0930', label: '明早 09:30', hint: '09:30' },
];

export function formatSnoozeTargetLabel(until?: string): string {
  if (!until) {
    return '';
  }
  switch (until) {
    case '30m':
      return '30 分钟后';
    case '1h':
      return '1 小时后';
    case 'today_18':
      return '今天 18:00';
    case 'tomorrow_0930':
      return '明早 09:30';
    case 'tomorrow':
      return '明天上午 09:00';
    default: {
      const numeric = Number(until);
      if (Number.isFinite(numeric) && numeric > 1_000_000_000_000) {
        try {
          return new Date(numeric).toLocaleString('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          });
        } catch {
          return until;
        }
      }
      return until;
    }
  }
}

export function shouldAggregateSlackFilter(_filter: SlackTodoStatus): boolean {
  return true;
}

export interface SelectableSlackEntry {
  readonly representativeId: number;
  readonly itemIds: readonly number[];
}

/**
 * Pick the next selected Slack todo ID when the list updates:
 * 1. Keep `prevSelectedId` if it still exists in `nextEntries`.
 * 2. If `prevSelectedId` belonged to a conversation cluster that still has surviving
 *    messages in `nextEntries`, stay on that same cluster's new representative.
 * 3. Otherwise preserve cursor locality: prefer the nearest surviving entry BELOW
 *    (sliding into the vacated slot), and if none exists below (e.g. completing the
 *    bottommost item or bottom group), step up to the nearest surviving entry ABOVE
 *    instead of jumping all the way back to index 0.
 * 4. If `prevSelectedId` was absent or not in `prevEntries` (initial load / tab switch),
 *    fall back to `nextEntries[0]`.
 */
export function resolveFallbackSelectedTodoId(
  prevEntries: readonly SelectableSlackEntry[],
  prevSelectedId: number | null,
  nextEntries: readonly SelectableSlackEntry[],
): number | null {
  if (nextEntries.length === 0) {
    return null;
  }
  if (prevSelectedId !== null) {
    const exact = nextEntries.find((entry) => entry.itemIds.includes(prevSelectedId));
    if (exact) {
      return prevSelectedId;
    }
  }
  if (prevSelectedId !== null && prevEntries.length > 0) {
    const prevIndex = prevEntries.findIndex((entry) => entry.itemIds.includes(prevSelectedId));
    if (prevIndex !== -1) {
      const entryByItemId = new Map<number, SelectableSlackEntry>();
      for (const entry of nextEntries) {
        for (const id of entry.itemIds) {
          entryByItemId.set(id, entry);
        }
      }
      const findSurviving = (
        candidate: SelectableSlackEntry | undefined,
      ): SelectableSlackEntry | null => {
        if (!candidate) {
          return null;
        }
        for (const id of candidate.itemIds) {
          const hit = entryByItemId.get(id);
          if (hit) {
            return hit;
          }
        }
        return null;
      };

      const sameCluster = findSurviving(prevEntries[prevIndex]);
      if (sameCluster) {
        return sameCluster.representativeId;
      }
      for (let i = prevIndex + 1; i < prevEntries.length; i += 1) {
        const hit = findSurviving(prevEntries[i]);
        if (hit) {
          return hit.representativeId;
        }
      }
      for (let i = prevIndex - 1; i >= 0; i -= 1) {
        const hit = findSurviving(prevEntries[i]);
        if (hit) {
          return hit.representativeId;
        }
      }
    }
  }
  return nextEntries[0]?.representativeId ?? null;
}

export function isCompletedAggregateFilter(filter: SlackTodoStatus): boolean {
  return filter === 'done' || filter === 'replied' || filter === 'ignored';
}

/**
 * Derives an exact Slack message permalink for any `messageTs` in `channelId`
 * using the verified `https://*.slack.com` workspace origin from `basePermalink`.
 */
export function buildSlackContextMessagePermalink(
  basePermalink: string | null | undefined,
  channelId: string,
  messageTs: string,
  threadTs?: string | null,
): string | null {
  const cleanChannel = channelId.trim();
  const cleanTs = messageTs.trim();
  if (!cleanChannel || !/^\d+(?:\.\d+)?$/.test(cleanTs)) {
    return null;
  }
  const rawBase = basePermalink?.trim() ?? '';
  if (!rawBase) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'slack.com' && !host.endsWith('.slack.com')) {
    return null;
  }
  const compactTs = cleanTs.replace('.', '');
  const baseUrl = `https://${parsed.host}/archives/${encodeURIComponent(cleanChannel)}/p${compactTs}`;
  const cleanThreadTs = threadTs?.trim() ?? '';
  if (cleanThreadTs && /^\d+(?:\.\d+)?$/.test(cleanThreadTs)) {
    return `${baseUrl}?thread_ts=${encodeURIComponent(cleanThreadTs)}&cid=${encodeURIComponent(cleanChannel)}`;
  }
  return baseUrl;
}

export function isDirectMessage(item: SlackTodoItem): boolean {
  return item.channelType === 'im' || item.source.toLowerCase() === 'dm';
}

export function formatChannelDisplayName(channelName: string): string {
  const cleaned = channelName.trim().replace(/^#+/, '');
  return cleaned ? `#${cleaned}` : '#channel';
}

export function resolveGroupKey(item: SlackTodoItem): string {
  return isDirectMessage(item) ? '__dm__' : item.channelId;
}

export function resolveConversationAggregateKey(item: SlackTodoItem): string {
  const normalizedThreadTs = item.threadTs?.trim();
  if (
    normalizedThreadTs &&
    normalizedThreadTs.length > 0 &&
    normalizedThreadTs !== item.messageTs
  ) {
    return `thread:${item.channelId}:${normalizedThreadTs}`;
  }
  const canonical = item.conversationKey?.trim();
  if (canonical && canonical.length > 0) {
    return canonical;
  }
  if (isDirectMessage(item)) {
    return `dm:${item.channelId}`;
  }
  return `thread:${item.channelId}:${item.messageTs}`;
}

export function aggregateTodosByConversation(
  items: readonly SlackTodoItem[],
): readonly TodoConversationCluster[] {
  const dmThreadedRootRefs = new Set<string>();
  for (const item of items) {
    if (!isDirectMessage(item)) continue;
    const threadTs = item.threadTs?.trim();
    if (threadTs && threadTs.length > 0 && threadTs !== item.messageTs) {
      dmThreadedRootRefs.add(`${item.channelId}:${threadTs}`);
    }
  }

  const byKey = new Map<string, SlackTodoItem[]>();

  for (const item of items) {
    let key = resolveConversationAggregateKey(item);
    if (
      isDirectMessage(item) &&
      key === `dm:${item.channelId}` &&
      dmThreadedRootRefs.has(`${item.channelId}:${item.messageTs}`)
    ) {
      key = `thread:${item.channelId}:${item.messageTs}`;
    }
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = [];
      byKey.set(key, bucket);
    }
    bucket.push(item);
  }

  const clusters: TodoConversationCluster[] = [];
  for (const [key, bucket] of byKey.entries()) {
    bucket.sort((a, b) => a.messageCreatedAt - b.messageCreatedAt || a.id - b.id);
    const representative = bucket[bucket.length - 1]!;
    const participantNames: string[] = [];
    const seenParticipants = new Set<string>();
    for (let idx = bucket.length - 1; idx >= 0; idx -= 1) {
      const name = bucket[idx]!.senderName.trim();
      if (name.length > 0 && !seenParticipants.has(name)) {
        seenParticipants.add(name);
        participantNames.push(name);
      }
    }

    clusters.push({
      key,
      isDm: isDirectMessage(representative),
      isThreadCluster: key.startsWith('thread:'),
      representative,
      items: bucket,
      latestCreatedAt: representative.messageCreatedAt,
      participantNames,
    });
  }

  clusters.sort(
    (a, b) => b.latestCreatedAt - a.latestCreatedAt || b.representative.id - a.representative.id,
  );
  return clusters;
}

export function groupClustersByChannel(
  clusters: readonly TodoConversationCluster[],
): readonly TodoChannelClusterGroup[] {
  const byKey = new Map<
    string,
    {
      readonly key: string;
      readonly isDmGroup: boolean;
      clusters: TodoConversationCluster[];
    }
  >();

  for (const cluster of clusters) {
    const key = resolveGroupKey(cluster.representative);
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = {
        key,
        isDmGroup: cluster.isDm,
        clusters: [],
      };
      byKey.set(key, bucket);
    }
    bucket.clusters.push(cluster);
  }

  const groups: TodoChannelClusterGroup[] = [];
  for (const bucket of byKey.values()) {
    bucket.clusters.sort(
      (a, b) => b.latestCreatedAt - a.latestCreatedAt || b.representative.id - a.representative.id,
    );
    const newestCluster = bucket.clusters[0]!;
    const label = bucket.isDmGroup
      ? '私信 DM'
      : formatChannelDisplayName(newestCluster.representative.channelName);
    let totalMessageCount = 0;
    for (const cluster of bucket.clusters) {
      totalMessageCount += cluster.items.length;
    }
    groups.push({
      key: bucket.key,
      label,
      isDmGroup: bucket.isDmGroup,
      latestCreatedAt: newestCluster.latestCreatedAt,
      totalMessageCount,
      clusters: bucket.clusters,
    });
  }

  groups.sort(
    (a, b) => b.latestCreatedAt - a.latestCreatedAt || a.label.localeCompare(b.label),
  );
  return groups;
}

export function groupTodosByChannel(items: readonly SlackTodoItem[]): readonly TodoChannelGroup[] {
  const byKey = new Map<
    string,
    {
      readonly key: string;
      readonly label: string;
      readonly isDmGroup: boolean;
      items: SlackTodoItem[];
    }
  >();

  for (const item of items) {
    const dm = isDirectMessage(item);
    const key = resolveGroupKey(item);
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = {
        key,
        label: dm ? '私信 DM' : formatChannelDisplayName(item.channelName),
        isDmGroup: dm,
        items: [],
      };
      byKey.set(key, bucket);
    }
    bucket.items.push(item);
  }

  const groups: TodoChannelGroup[] = [];
  for (const bucket of byKey.values()) {
    bucket.items.sort((a, b) => b.messageCreatedAt - a.messageCreatedAt || b.id - a.id);
    const latestCreatedAt = bucket.items[0]?.messageCreatedAt ?? 0;
    groups.push({
      key: bucket.key,
      label: bucket.label,
      isDmGroup: bucket.isDmGroup,
      latestCreatedAt,
      items: bucket.items,
    });
  }

  groups.sort(
    (a, b) => b.latestCreatedAt - a.latestCreatedAt || a.label.localeCompare(b.label),
  );
  return groups;
}

export function todoStatusLabel(
  status: SlackTodoStatus,
): { readonly label: string; readonly tone: StatusTone } {
  switch (status) {
    case 'pending':
      return { label: '待处理', tone: 'amber' };
    case 'snoozed':
      return { label: '已延后', tone: 'amber' };
    case 'replied':
      return { label: '已回复', tone: 'emerald' };
    case 'done':
      return { label: '已完成', tone: 'emerald' };
    case 'ignored':
      return { label: '已忽略', tone: 'neutral' };
    default:
      return assertNever(status, 'Unhandled SlackTodoStatus');
  }
}

export function areTodoCountsEqual(a: SlackTodoCounts, b: SlackTodoCounts): boolean {
  return (
    a.pending === b.pending &&
    a.snoozed === b.snoozed &&
    a.replied === b.replied &&
    a.done === b.done &&
    a.ignored === b.ignored &&
    a.total === b.total
  );
}
