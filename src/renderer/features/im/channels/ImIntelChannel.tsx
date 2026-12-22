import { memo, useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import type {
  LocalImChannelFeed,
  LocalImIntelRawItem,
  LocalImIntelTopic,
} from '../../../../shared/local-im-types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldOrb,
  StatusPill,
} from '../../../components/ui';
import { ImMarkdownContent } from '../im-markdown';
import { formatImListTime } from '../im-ui-utils';
import type { RunChannelActionFn } from './useChannelFeed';

function buildIntelCoverMediaUrl(topicId: string, itemHash: string): string {
  return `spacefold-im-media://intel-cover/${encodeURIComponent(topicId)}/${encodeURIComponent(itemHash)}`;
}

function formatCompactCount(raw: string | number | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!Number.isFinite(raw)) return null;
  if (raw >= 10_000) {
    return `${(raw / 10_000).toFixed(1).replace(/\.0$/, '')}万`;
  }
  if (raw >= 1_000) {
    return `${(raw / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.floor(raw));
}

function getSourceDotClass(sourceType: string): string {
  switch (sourceType.toLowerCase()) {
    case 'bilibili':
      return 'bg-sf-crimson';
    case 'hackernews':
      return 'bg-sf-amber';
    case 'rss':
    case 'weather':
    case 'market':
      return 'bg-sf-emerald';
    case 'github':
    default:
      return 'bg-sf-text';
  }
}

function parsePositiveRank(raw: string | number | undefined): number | null {
  if (raw === undefined || raw === null) return null;
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string'
        ? Number(raw.trim().replace(/^#/, ''))
        : Number.NaN;
  if (!Number.isInteger(num) || num <= 0 || num > 999) {
    return null;
  }
  return num;
}

function getRankBadgeToneClass(rank: number): string {
  if (rank === 1) {
    return 'border-sf-crimson/35 bg-[var(--sf-crimson-soft)] text-sf-crimson';
  }
  if (rank <= 3) {
    return 'border-sf-amber/35 bg-[var(--sf-amber-soft)] text-sf-amber';
  }
  return 'border-[var(--sf-border)] bg-[var(--sf-im-inset)] text-sf-text';
}

const REDUNDANT_RANK_SUMMARY_RE = /^(?:B站)?热搜第\s*(\d+)\s*名$/i;

function isRedundantRankSummary(summary: string | undefined, rank: number | null): boolean {
  if (!summary || rank === null) return false;
  const trimmed = summary.trim();
  if (!trimmed) return true;
  const match = REDUNDANT_RANK_SUMMARY_RE.exec(trimmed);
  return match !== null && match[1] === String(rank);
}

interface IntelMetricChip {
  readonly key: string;
  readonly label: string;
}

function buildIntelMetricChips(
  item: LocalImIntelRawItem,
  options?: { readonly omitRank?: boolean },
): IntelMetricChip[] {
  const m = item.metrics;
  if (!m) return [];
  const chips: IntelMetricChip[] = [];

  const views = formatCompactCount(m.views);
  if (views) chips.push({ key: 'views', label: `▶ ${views}` });

  const likes = formatCompactCount(m.likes);
  if (likes) chips.push({ key: 'likes', label: `♥ ${likes}` });

  const danmaku = formatCompactCount(m.danmaku);
  if (danmaku) chips.push({ key: 'danmaku', label: `弹 ${danmaku}` });

  if (!options?.omitRank) {
    const rank = formatCompactCount(m.rank);
    if (rank) chips.push({ key: 'rank', label: `#${rank}` });
  }

  const heat = formatCompactCount(m.heat);
  if (heat) chips.push({ key: 'heat', label: `热度 ${heat}` });

  const stars = formatCompactCount(m.stars);
  if (stars) chips.push({ key: 'stars', label: `★ ${stars}` });

  const forks = formatCompactCount(m.forks);
  if (forks) chips.push({ key: 'forks', label: `⑂ ${forks}` });

  const score = formatCompactCount(m.score);
  if (score) chips.push({ key: 'score', label: `▲ ${score}` });

  const comments = formatCompactCount(m.comments);
  if (comments) chips.push({ key: 'comments', label: `评论 ${comments}` });

  return chips;
}

function formatAuthorLabel(item: LocalImIntelRawItem): string | null {
  const author = item.author?.trim();
  if (!author) return null;
  if (item.sourceType === 'bilibili') return `UP ${author}`;
  if (item.sourceType === 'github' || item.sourceType === 'hackernews') return `@${author}`;
  return author;
}

function getCompactRankPillClass(rank: number): string {
  if (rank === 1) {
    return 'border-sf-crimson/35 bg-[var(--sf-crimson-soft)] text-sf-crimson';
  }
  if (rank <= 3) {
    return 'border-sf-amber/35 bg-[var(--sf-amber-soft)] text-sf-amber';
  }
  return 'border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] text-sf-muted';
}

function isCoverlessRankedItem(item: LocalImIntelRawItem): boolean {
  const hasCover = Boolean(item.coverUrl && item.coverUrl.trim().length > 0);
  if (hasCover) return false;
  return parsePositiveRank(item.metrics?.rank) !== null;
}

type IntelFeedRenderEntry =
  | { readonly kind: 'single'; readonly key: string; readonly item: LocalImIntelRawItem }
  | {
      readonly kind: 'ranked_group';
      readonly key: string;
      readonly items: readonly LocalImIntelRawItem[];
    };

function groupIntelFeedEntries(items: readonly LocalImIntelRawItem[]): IntelFeedRenderEntry[] {
  const entries: IntelFeedRenderEntry[] = [];
  let idx = 0;
  while (idx < items.length) {
    const current = items[idx]!;
    if (isCoverlessRankedItem(current)) {
      const group: LocalImIntelRawItem[] = [current];
      let nextIdx = idx + 1;
      while (nextIdx < items.length) {
        const candidate = items[nextIdx]!;
        if (
          isCoverlessRankedItem(candidate) &&
          candidate.topicId === current.topicId &&
          candidate.sourceId === current.sourceId
        ) {
          group.push(candidate);
          nextIdx += 1;
        } else {
          break;
        }
      }
      if (group.length >= 2) {
        const sorted = [...group].sort((a, b) => {
          const ra = parsePositiveRank(a.metrics?.rank) ?? Number.MAX_SAFE_INTEGER;
          const rb = parsePositiveRank(b.metrics?.rank) ?? Number.MAX_SAFE_INTEGER;
          return ra - rb;
        });
        entries.push({
          kind: 'ranked_group',
          key: `ranked:${current.topicId}:${current.sourceId}:${sorted.map((it) => it.itemHash).join(',')}`,
          items: sorted,
        });
        idx = nextIdx;
        continue;
      }
    }
    entries.push({
      kind: 'single',
      key: `${current.topicId}:${current.itemHash}`,
      item: current,
    });
    idx += 1;
  }
  return entries;
}

interface IntelRankedBoardCardProps {
  readonly items: readonly LocalImIntelRawItem[];
  readonly onOpenUrl: (url: string) => void;
  readonly onAskAssistant: (item: LocalImIntelRawItem) => void;
}

const IntelRankedBoardCard = memo(function IntelRankedBoardCard({
  items,
  onOpenUrl,
  onAskAssistant,
}: IntelRankedBoardCardProps): ReactElement {
  const head = items[0]!;
  const latestTime = head.publishedAt || head.fetchedAt;

  return (
    <section
      aria-label={`${head.sourceLabel}榜单`}
      className="overflow-hidden rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)]/60 px-3.5 py-1.5">
        <div className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 rounded-full ${getSourceDotClass(head.sourceType)}`}
          />
          <span className="text-[11px] font-semibold text-sf-text">{head.sourceLabel}</span>
          {head.category ? (
            <span className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-bubble-assistant)] px-1.5 py-0.5 text-[10px] text-sf-muted">
              {head.category}
            </span>
          ) : null}
          <span className="text-[10.5px] text-sf-muted sf-tabular">{items.length} 条</span>
        </div>
        <span className="text-[10.5px] text-sf-muted sf-tabular">
          {formatImListTime(latestTime)}
        </span>
      </div>

      <ol className="divide-y divide-[var(--sf-border-subtle)]">
        {items.map((item) => {
          const rankNum = parsePositiveRank(item.metrics?.rank) ?? 0;
          const metricChips = buildIntelMetricChips(item, { omitRank: true });
          const showSummary =
            Boolean(item.summary) && !isRedundantRankSummary(item.summary, rankNum);

          return (
            <li
              key={`${item.topicId}:${item.itemHash}`}
              className="group/row flex items-center gap-2.5 px-3.5 py-2 transition-colors hover:bg-[var(--sf-im-inset)]/50"
            >
              <span
                aria-label={`热搜第 ${rankNum} 名`}
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[11.5px] font-bold sf-tabular select-none ${getCompactRankPillClass(
                  rankNum,
                )}`}
              >
                {rankNum}
              </span>

              <div className="min-w-0 flex-1">
                {item.url ? (
                  <button
                    type="button"
                    onClick={() => onOpenUrl(item.url)}
                    className="inline-flex max-w-full items-center gap-1 text-left text-[13px] font-medium leading-snug text-sf-text hover:underline underline-offset-2"
                  >
                    <span className="truncate">{item.title}</span>
                    <CosmicIcon
                      glyph="externalLink"
                      size={10}
                      className="shrink-0 text-sf-muted opacity-65"
                    />
                  </button>
                ) : (
                  <span className="block truncate text-[13px] font-medium leading-snug text-sf-text">
                    {item.title}
                  </span>
                )}
                {showSummary ? (
                  <p className="truncate text-[11px] leading-snug text-sf-muted">{item.summary}</p>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {metricChips.map((chip) => (
                  <span
                    key={chip.key}
                    className={`whitespace-nowrap text-[11px] sf-tabular ${
                      chip.key === 'heat' ? 'font-medium text-sf-amber' : 'text-sf-muted'
                    }`}
                  >
                    {chip.label}
                  </span>
                ))}
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="sparkle"
                  aria-label={`让主助手分析：${item.title}`}
                  onClick={() => onAskAssistant(item)}
                >
                  分析
                </SpacefoldButton>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
});

interface IntelItemCardProps {
  readonly item: LocalImIntelRawItem;
  readonly onOpenUrl: (url: string) => void;
  readonly onAskAssistant: (item: LocalImIntelRawItem) => void;
}

const IntelItemCard = memo(function IntelItemCard({
  item,
  onOpenUrl,
  onAskAssistant,
}: IntelItemCardProps): ReactElement {
  const [coverFailed, setCoverFailed] = useState(false);

  useEffect(() => {
    setCoverFailed(false);
  }, [item.topicId, item.itemHash, item.coverUrl]);

  const hasCover = Boolean(item.coverUrl && item.coverUrl.trim().length > 0 && !coverFailed);
  const coverSrc = hasCover ? buildIntelCoverMediaUrl(item.topicId, item.itemHash) : null;
  const duration =
    typeof item.metrics?.duration === 'string' && item.metrics.duration.trim().length > 0
      ? item.metrics.duration.trim()
      : null;
  const badge =
    typeof item.metrics?.badge === 'string' && item.metrics.badge.trim().length > 0
      ? item.metrics.badge.trim()
      : null;
  const rankNum = parsePositiveRank(item.metrics?.rank);
  const isRankedCompact = !coverSrc && rankNum !== null;
  const metricChips = buildIntelMetricChips(item, { omitRank: isRankedCompact });
  const showSummary = Boolean(item.summary) && !(isRankedCompact && isRedundantRankSummary(item.summary, rankNum));
  const authorLabel = formatAuthorLabel(item);
  const isVideo = item.sourceType === 'bilibili';

  const handleOpen = useCallback((): void => {
    if (item.url) {
      onOpenUrl(item.url);
    }
  }, [item.url, onOpenUrl]);

  const handleAsk = useCallback((): void => {
    onAskAssistant(item);
  }, [item, onAskAssistant]);

  return (
    <article
      className={`group/card rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] transition-colors hover:border-[var(--sf-border-strong)] ${
        isRankedCompact ? 'px-3.5 py-2.5' : 'p-3.5'
      }`}
    >
      <div
        className={
          isRankedCompact
            ? 'flex items-center gap-3'
            : 'flex flex-col gap-3 sm:flex-row sm:items-stretch'
        }
      >
        {coverSrc ? (
          <button
            type="button"
            disabled={!item.url}
            onClick={handleOpen}
            aria-label={item.url ? `打开封面链接：${item.title}` : item.title}
            className={`group/cover relative shrink-0 w-full sm:w-[176px] aspect-video overflow-hidden rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed text-left ${
              item.url ? 'cursor-pointer' : 'cursor-default'
            }`}
          >
            <img
              src={coverSrc}
              alt=""
              loading="lazy"
              decoding="async"
              onError={() => setCoverFailed(true)}
              className="h-full w-full object-cover transition-transform duration-300 group-hover/cover:scale-[1.04]"
            />
            {badge ? (
              <span className="pointer-events-none absolute left-1.5 top-1.5 max-w-[82%] truncate rounded-md bg-black/75 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm">
                {badge}
              </span>
            ) : null}
            {duration ? (
              <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white sf-tabular backdrop-blur-sm">
                {duration}
              </span>
            ) : null}
            {isVideo && item.url ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25 opacity-0 transition-opacity duration-200 group-hover/cover:opacity-100"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-black/75 text-xs text-white shadow-sm">
                  ▶
                </span>
              </span>
            ) : null}
          </button>
        ) : isRankedCompact && rankNum !== null ? (
          <div
            aria-label={`热搜第 ${rankNum} 名`}
            className={`flex h-11 w-11 shrink-0 flex-col items-center justify-center rounded-lg border sf-tabular select-none ${getRankBadgeToneClass(
              rankNum,
            )}`}
          >
            <span className="text-[8.5px] font-semibold uppercase tracking-wider opacity-80">
              {rankNum <= 3 ? 'TOP' : 'RANK'}
            </span>
            <span className="text-[16px] font-bold leading-none mt-0.5">
              {rankNum}
            </span>
          </div>
        ) : null}

        <div className={`min-w-0 flex-1 flex flex-col justify-between ${isRankedCompact ? 'gap-1' : 'gap-2'}`}>
          <div className={isRankedCompact ? 'space-y-1' : 'space-y-1.5'}>
            {/* Top meta row */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1.5 rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 text-[10px] font-medium text-sf-text">
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${getSourceDotClass(item.sourceType)}`}
                />
                <span>{item.sourceLabel}</span>
              </span>
              {item.category ? (
                <span className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 text-[10px] text-sf-muted">
                  {item.category}
                </span>
              ) : null}
              {!coverSrc && badge ? (
                <span className="rounded border border-sf-amber/30 bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[10px] font-medium text-sf-amber">
                  {badge}
                </span>
              ) : null}
              <span className="text-[10.5px] text-sf-muted sf-tabular">
                {formatImListTime(item.publishedAt || item.fetchedAt)}
              </span>
            </div>

            {/* Title */}
            {item.url ? (
              <button
                type="button"
                onClick={handleOpen}
                className="inline-flex max-w-full items-start gap-1 text-left text-[13.5px] font-semibold leading-snug text-sf-text hover:underline underline-offset-2"
              >
                <span className={isRankedCompact ? 'line-clamp-1' : 'line-clamp-2'}>{item.title}</span>
                <CosmicIcon
                  glyph="externalLink"
                  size={11}
                  className="mt-1 shrink-0 text-sf-muted opacity-75"
                />
              </button>
            ) : (
              <h4
                className={`${
                  isRankedCompact ? 'line-clamp-1' : 'line-clamp-2'
                } text-[13.5px] font-semibold leading-snug text-sf-text`}
              >
                {item.title}
              </h4>
            )}

            {/* Summary */}
            {showSummary ? (
              <p
                className={`${
                  isRankedCompact ? 'line-clamp-1' : coverSrc ? 'line-clamp-2' : 'line-clamp-3'
                } text-xs leading-relaxed text-sf-muted`}
              >
                {item.summary}
              </p>
            ) : null}
          </div>

          {/* Footer: Author + Metrics + AI action */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-sf-muted sf-tabular">
              {authorLabel ? (
                <span className="max-w-[160px] truncate font-medium text-sf-text">
                  {authorLabel}
                </span>
              ) : null}
              {metricChips.map((chip) => (
                <span
                  key={chip.key}
                  className={`whitespace-nowrap ${
                    isRankedCompact && chip.key === 'heat'
                      ? 'font-medium text-sf-amber'
                      : ''
                  }`}
                >
                  {chip.label}
                </span>
              ))}
            </div>
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="sparkle"
              onClick={handleAsk}
            >
              让主助手分析 →
            </SpacefoldButton>
          </div>
        </div>
      </div>
    </article>
  );
});

export interface ImIntelChannelProps {
  readonly data: Extract<LocalImChannelFeed, { readonly kind: 'intel' }>;
  readonly busyAction: string | null;
  readonly disconnected: boolean;
  readonly selectedIntelTopicId: string | null;
  readonly switchingIntelTopic: boolean;
  readonly onSelectIntelTopic: (topicId: string | null) => void;
  readonly onRunAction: RunChannelActionFn;
  readonly onCopyText: (text: string, label?: string) => void;
  readonly onOpenUrl: (url: string) => void;
  readonly onOpenFileChip: (fileUrl: string, label: string) => void;
  readonly onAskAssistant: (prompt: string) => void;
}

export const ImIntelChannel = memo(function ImIntelChannel({
  data,
  busyAction,
  disconnected,
  selectedIntelTopicId,
  switchingIntelTopic,
  onSelectIntelTopic,
  onRunAction,
  onCopyText,
  onOpenUrl,
  onOpenFileChip,
  onAskAssistant,
}: ImIntelChannelProps): ReactElement {
  const handleCopyCode = useCallback(
    (code: string): void => {
      onCopyText(code, '已复制代码片段');
    },
    [onCopyText],
  );

  const askAboutIntelTopic = useCallback(
    (topic: LocalImIntelTopic): void => {
      const digestExcerpt = topic.latestDigest?.content.slice(0, 1600) ?? '';
      onAskAssistant(
        digestExcerpt
          ? `请基于情报主题「${topic.name}」的最新摘要做进一步深度分析与机会提炼：\n\n${digestExcerpt}`
          : `请帮我总结情报主题「${topic.name}」的近期重点动态。`,
      );
    },
    [onAskAssistant],
  );

  const askAboutIntelItem = useCallback(
    (item: LocalImIntelRawItem): void => {
      onAskAssistant(
        `请帮我快速解读这条情报并说明对我的影响：\n- 标题：${item.title}\n- 来源：${item.sourceLabel}\n- 链接：${item.url}\n- 摘要：${item.summary || '（无摘要）'}`,
      );
    },
    [onAskAssistant],
  );

  const activeTopic = selectedIntelTopicId
    ? data.topics.find((t) => t.id === selectedIntelTopicId) ?? null
    : null;
  const topicsWithDigests = activeTopic
    ? activeTopic.latestDigest
      ? [activeTopic]
      : []
    : data.topics.filter((t) => Boolean(t.latestDigest));
  const groupedFeedEntries = useMemo(() => groupIntelFeedEntries(data.items), [data.items]);

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
      {/* Topic Filter Pills */}
      {data.topics.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--sf-border-subtle)] px-5 py-2.5">
          <button
            type="button"
            onClick={() => onSelectIntelTopic(null)}
            className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
              selectedIntelTopicId === null
                ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
            }`}
          >
            全部主题 ({data.topics.length})
          </button>
          {data.topics.map((topic) => {
            const selected = selectedIntelTopicId === topic.id;
            return (
              <button
                key={topic.id}
                type="button"
                onClick={() => onSelectIntelTopic(topic.id)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  selected
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                    : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                } ${!topic.enabled ? 'opacity-60' : ''}`}
              >
                <span>{topic.name}</span>
                {!topic.enabled ? <span className="text-[9.5px]">(停用)</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
        {switchingIntelTopic ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-3 py-1.5 text-[11px] text-sf-muted"
          >
            <SpacefoldOrb size={12} />
            <span>正在加载所选主题情报…</span>
          </div>
        ) : null}
        {!data.available ? (
          <EmptyErrorState
            kind="empty"
            variant="bare"
            title="情报雷达未启用"
            description="当前 local-im-agent 实例未启用 IntelHub 模块。"
          />
        ) : (
          <>
            {/* Selected Topic Controls Bar */}
            {activeTopic ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-4 py-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-[13px] font-semibold text-sf-text">{activeTopic.name}</h3>
                    <StatusPill tone={activeTopic.enabled ? 'emerald' : 'neutral'} size="sm">
                      {activeTopic.enabled ? '自动刷新中' : '已停用'}
                    </StatusPill>
                    <span className="text-[11px] text-sf-muted">
                      {activeTopic.refreshCronDescription}
                    </span>
                  </div>
                  {activeTopic.description ? (
                    <p className="text-xs text-sf-muted">{activeTopic.description}</p>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <SpacefoldButton
                    variant="primary"
                    size="xs"
                    icon="orbitalSync"
                    loading={busyAction === `intel:${activeTopic.id}`}
                    disabled={busyAction !== null || disconnected}
                    onClick={() =>
                      void onRunAction(`intel:${activeTopic.id}`, {
                        type: 'refresh_intel',
                        topicId: activeTopic.id,
                        filterTopicId: selectedIntelTopicId ?? undefined,
                      })
                    }
                  >
                    立即抓取本主题
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    loading={busyAction === `toggle-intel:${activeTopic.id}`}
                    disabled={busyAction !== null || disconnected}
                    onClick={() =>
                      void onRunAction(`toggle-intel:${activeTopic.id}`, {
                        type: 'toggle_intel_topic',
                        topicId: activeTopic.id,
                        enabled: !activeTopic.enabled,
                        filterTopicId: selectedIntelTopicId ?? undefined,
                      })
                    }
                  >
                    {activeTopic.enabled ? '停用' : '启用'}
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    icon="sparkle"
                    onClick={() => askAboutIntelTopic(activeTopic)}
                  >
                    让主助手深挖 →
                  </SpacefoldButton>
                </div>
              </div>
            ) : null}

            {/* Compiled L2 Topic Digests */}
            {topicsWithDigests.length > 0 ? (
              <section aria-label="最新情报摘要" className="space-y-3">
                <div className="flex items-center justify-between border-b border-[var(--sf-border-subtle)] pb-2">
                  <h3 className="text-xs font-semibold tracking-tight text-sf-text">
                    专题摘要 ({topicsWithDigests.length})
                  </h3>
                  <span className="text-[10.5px] text-sf-muted">
                    本地 L2 缓存复用 · 零重复 Token 消耗
                  </span>
                </div>
                {topicsWithDigests.map((topic) => {
                  const digest = topic.latestDigest!;
                  return (
                    <article
                      key={topic.id}
                      className="rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-5 py-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] pb-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-sf-text">
                            {digest.title || topic.name}
                          </span>
                          <span className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 text-[10px] text-sf-muted">
                            {digest.itemCount} 条来源
                          </span>
                          <span className="text-[11px] text-sf-muted sf-tabular">
                            更新于 {formatImListTime(digest.createdAt)}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <SpacefoldButton
                            variant="ghost"
                            size="xs"
                            icon="orbitalSync"
                            loading={busyAction === `intel:${topic.id}`}
                            disabled={busyAction !== null || disconnected}
                            onClick={() =>
                              void onRunAction(`intel:${topic.id}`, {
                                type: 'refresh_intel',
                                topicId: topic.id,
                                filterTopicId: selectedIntelTopicId ?? undefined,
                              })
                            }
                          >
                            刷新
                          </SpacefoldButton>
                          <SpacefoldButton
                            variant="secondary"
                            size="xs"
                            icon="sparkle"
                            onClick={() => askAboutIntelTopic(topic)}
                          >
                            让主助手深挖 →
                          </SpacefoldButton>
                        </div>
                      </div>
                      <ImMarkdownContent
                        text={digest.content}
                        onOpenUrl={onOpenUrl}
                        onOpenFileChip={onOpenFileChip}
                        onCopyCode={handleCopyCode}
                      />
                    </article>
                  );
                })}
              </section>
            ) : null}

            {/* Raw Cached Intel Feed Items */}
            <section aria-label="情报条目流" className="space-y-2.5">
              <div className="flex items-center justify-between border-b border-[var(--sf-border-subtle)] pb-2">
                <h3 className="text-xs font-semibold tracking-tight text-sf-text">
                  情报条目 ({data.items.length})
                </h3>
                {data.stats && data.stats.estimatedTokensSaved > 0 ? (
                  <span className="text-[10.5px] text-sf-muted sf-tabular">
                    缓存累计节省约 {data.stats.estimatedTokensSaved.toLocaleString()} Tokens
                  </span>
                ) : null}
              </div>

              {data.items.length === 0 ? (
                <EmptyErrorState
                  kind="empty"
                  variant="bare"
                  glyph="broadcastScreen"
                  title="当前主题尚未抓取情报"
                  description="点击下方按钮立即拉取 RSS、GitHub Trending、Hacker News 等订阅源并生成本地缓存摘要。"
                  actions={
                    <SpacefoldButton
                      variant="primary"
                      size="sm"
                      icon="orbitalSync"
                      loading={
                        busyAction ===
                        (activeTopic ? `intel:${activeTopic.id}` : 'refresh_all_intel')
                      }
                      disabled={busyAction !== null || disconnected}
                      onClick={() =>
                        activeTopic
                          ? void onRunAction(`intel:${activeTopic.id}`, {
                              type: 'refresh_intel',
                              topicId: activeTopic.id,
                              filterTopicId: selectedIntelTopicId ?? undefined,
                            })
                          : void onRunAction('refresh_all_intel', { type: 'refresh_all_intel' })
                      }
                    >
                      {activeTopic ? `立即抓取「${activeTopic.name}」` : '立即抓取全部情报'}
                    </SpacefoldButton>
                  }
                />
              ) : (
                <div className="space-y-2.5">
                  {groupedFeedEntries.map((entry) =>
                    entry.kind === 'ranked_group' ? (
                      <IntelRankedBoardCard
                        key={entry.key}
                        items={entry.items}
                        onOpenUrl={onOpenUrl}
                        onAskAssistant={askAboutIntelItem}
                      />
                    ) : (
                      <IntelItemCard
                        key={entry.key}
                        item={entry.item}
                        onOpenUrl={onOpenUrl}
                        onAskAssistant={askAboutIntelItem}
                      />
                    ),
                  )}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
});
