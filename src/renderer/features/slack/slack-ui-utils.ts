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

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  const mb = kb / 1024;
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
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
