import { memo, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  canonicalReactionKey,
  formatReactionAccessibleLabel,
  resolveSlackEmojiGlyph,
  stripEmojiSkinTone,
} from '../../../shared/slack-emoji';
import type { SlackReactionOption } from '../../../shared/types';
import { CosmicIcon, SpacefoldButton, SpacefoldOrb } from '../../components/ui';

const MAX_VISIBLE_CUSTOM_EMOJIS = 48;

type ReactionPickerTab = 'all' | 'frequent' | 'preset' | 'custom';

interface HoveredReactionMeta {
  readonly emoji: string;
  readonly imageUrl?: string;
  readonly aliasOf?: string;
  readonly count?: number;
  readonly source: 'frequent' | 'preset' | 'custom';
}

export interface SlackEmojiVisualProps {
  readonly emoji: string;
  readonly imageUrl?: string;
  readonly aliasOf?: string;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly size?: 'sm' | 'md' | 'lg';
}

export const SlackEmojiVisual = memo(function SlackEmojiVisual({
  emoji,
  imageUrl,
  aliasOf,
  customEmojiMap,
  size = 'md',
}: SlackEmojiVisualProps): ReactElement {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  // Prefer live customEmojiMap over historical snapshot imageUrl so same-name
  // Slack emoji replacements (where old CDN hashes return 404) self-heal cleanly.
  const liveUrl =
    customEmojiMap?.[emoji] ??
    customEmojiMap?.[stripEmojiSkinTone(emoji)] ??
    (aliasOf ? customEmojiMap?.[stripEmojiSkinTone(aliasOf)] : undefined);
  const resolvedUrl = liveUrl ?? imageUrl;
  const imgSizeClass =
    size === 'sm' ? 'h-3.5 w-3.5' : size === 'lg' ? 'h-5 w-5' : 'h-[18px] w-[18px]';
  const glyphSizeClass =
    size === 'sm'
      ? 'text-[12px] leading-none'
      : size === 'lg'
        ? 'text-[19px] leading-none'
        : 'text-[15px] leading-none';

  if (resolvedUrl && failedUrl !== resolvedUrl) {
    return (
      <img
        src={resolvedUrl}
        alt={`:${emoji}:`}
        loading="lazy"
        decoding="async"
        onError={() => setFailedUrl(resolvedUrl)}
        className={`${imgSizeClass} shrink-0 rounded-[4px] object-contain`}
      />
    );
  }

  const glyph = resolveSlackEmojiGlyph(emoji, aliasOf);
  if (glyph) {
    return <span className={glyphSizeClass}>{glyph}</span>;
  }

  return (
    <span className="max-w-[78px] truncate font-mono text-[10px] leading-none">:{emoji}:</span>
  );
});

export interface SlackEmojiPickerPopoverProps {
  readonly reactionOptions: readonly SlackReactionOption[];
  readonly customEmojiMap: Readonly<Record<string, string>>;
  readonly hasCustomEmojiImages: boolean;
  readonly loadingReactions: boolean;
  readonly submittingReaction: string | null;
  readonly submittingReply: boolean;
  readonly reactMarkDone: boolean;
  readonly onSelectEmoji: (emoji: string) => void;
  readonly onRefreshReactions: () => void;
}

export const SlackEmojiPickerPopover = memo(function SlackEmojiPickerPopover({
  reactionOptions,
  customEmojiMap,
  hasCustomEmojiImages,
  loadingReactions,
  submittingReaction,
  submittingReply,
  reactMarkDone,
  onSelectEmoji,
  onRefreshReactions,
}: SlackEmojiPickerPopoverProps): ReactElement {
  const [reactionPickerTab, setReactionPickerTab] = useState<ReactionPickerTab>('all');
  const [reactionSearch, setReactionSearch] = useState<string>('');
  const [hoveredReaction, setHoveredReaction] = useState<HoveredReactionMeta | null>(null);
  const reactionSearchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const focusTimer = window.setTimeout(() => {
      reactionSearchInputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(focusTimer);
  }, []);

  const query = reactionSearch.trim().toLowerCase().replace(/^:+|:+$/g, '');
  const matchesQuery = (emoji: string, aliasOf?: string): boolean => {
    if (!query) return true;
    const label = formatReactionAccessibleLabel(emoji, aliasOf).toLowerCase();
    return emoji.toLowerCase().includes(query) || label.includes(query);
  };

  const frequentItems = reactionOptions.filter(
    (item) => item.source === 'frequent' && matchesQuery(item.emoji, item.aliasOf),
  );
  const presetItems = reactionOptions.filter(
    (item) => item.source === 'preset' && matchesQuery(item.emoji, item.aliasOf),
  );

  const listedKeys = new Set(reactionOptions.map((item) => canonicalReactionKey(item.emoji)));
  const allCustomEntries = Object.entries(customEmojiMap).filter(
    ([name]) => !listedKeys.has(canonicalReactionKey(name)),
  );
  const customEntries = allCustomEntries
    .filter(([name]) => (!query ? true : name.toLowerCase().includes(query)))
    .slice(0, query ? 64 : MAX_VISIBLE_CUSTOM_EMOJIS);

  const hasTextOnlyCustom = reactionOptions.some(
    (item) =>
      item.source === 'frequent' &&
      !item.imageUrl &&
      !customEmojiMap[stripEmojiSkinTone(item.emoji)] &&
      resolveSlackEmojiGlyph(item.emoji, item.aliasOf) === null,
  );

  const canSubmitRawShortcode = query.length > 0 && /^[a-z0-9_+:-]+$/i.test(query);

  const firstMatchedEmoji =
    frequentItems[0]?.emoji ?? presetItems[0]?.emoji ?? customEntries[0]?.[0] ?? null;

  const showFrequent =
    query.length > 0 || reactionPickerTab === 'all' || reactionPickerTab === 'frequent';
  const showPreset =
    query.length > 0 || reactionPickerTab === 'all' || reactionPickerTab === 'preset';
  const showCustom =
    query.length > 0 || reactionPickerTab === 'all' || reactionPickerTab === 'custom';

  const hasAnyVisibleResults =
    (showFrequent && frequentItems.length > 0) ||
    (showPreset && presetItems.length > 0) ||
    (showCustom && customEntries.length > 0);

  const customTotalCount = Object.keys(customEmojiMap).length;
  const pickerTabs: readonly {
    readonly id: ReactionPickerTab;
    readonly label: string;
  }[] = [
    { id: 'all', label: '全部' },
    { id: 'frequent', label: '常用' },
    { id: 'preset', label: '工作' },
    {
      id: 'custom',
      label: customTotalCount > 0 ? `工作区 ${customTotalCount}` : '工作区',
    },
  ];

  const buttonsDisabled = submittingReaction !== null || submittingReply;

  return (
    <div
      role="dialog"
      aria-label="Slack 表情选择器"
      className="sf-popover absolute bottom-full left-0 z-30 mb-2 w-[356px] max-w-[calc(100vw-48px)] rounded-2xl border border-[var(--sf-border-strong)] shadow-sf-glass"
    >
      {/* Search Header */}
      <div className="border-b border-[var(--sf-border-subtle)] p-2.5 space-y-2">
        <div className="flex items-center gap-1.5">
          <form
            className="relative flex flex-1 items-center"
            onSubmit={(e) => {
              e.preventDefault();
              const target = canSubmitRawShortcode ? query : firstMatchedEmoji;
              if (target) {
                onSelectEmoji(target);
              }
            }}
          >
            <CosmicIcon
              glyph="search"
              size={13}
              className="pointer-events-none absolute left-2.5 text-sf-muted"
            />
            <input
              ref={reactionSearchInputRef}
              type="text"
              value={reactionSearch}
              onChange={(e) => setReactionSearch(e.target.value)}
              aria-label="搜索表情或输入 shortcode"
              placeholder="搜索表情或输入 :shortcode:…"
              className="sf-input h-8 w-full rounded-xl pl-8 pr-2.5 text-xs"
            />
          </form>
          <button
            type="button"
            aria-label="刷新常用表情"
            title="从 Slack 重新同步个人常用与工作区自定义表情"
            disabled={loadingReactions}
            onClick={onRefreshReactions}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted transition hover:border-[var(--sf-border)] hover:text-sf-text disabled:opacity-50"
          >
            {loadingReactions ? (
              <SpacefoldOrb size={13} />
            ) : (
              <CosmicIcon glyph="orbitalSync" size={14} />
            )}
          </button>
        </div>

        {canSubmitRawShortcode ? (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-2.5 py-1.5">
            <span className="truncate font-mono text-[11px] text-sf-muted">
              直接发送 :{query}:
            </span>
            <SpacefoldButton
              type="button"
              variant="secondary"
              size="xs"
              loading={submittingReaction === query}
              disabled={buttonsDisabled}
              onClick={() => onSelectEmoji(query)}
            >
              添加 :{query}:
            </SpacefoldButton>
          </div>
        ) : null}

        {query.length === 0 ? (
          <div role="tablist" aria-label="表情分类" className="flex items-center gap-1">
            {pickerTabs.map((tab) => {
              const active = reactionPickerTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setReactionPickerTab(tab.id)}
                  className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                    active
                      ? 'bg-sf-accent-soft text-sf-text'
                      : 'text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Dense 8-Column Slack Emoji Grid */}
      <div className="max-h-[228px] overflow-y-auto p-2.5 space-y-3">
        {showFrequent && frequentItems.length > 0 ? (
          <div className="space-y-1.5">
            <p className="px-1 text-[10.5px] font-medium text-sf-muted">你的常用</p>
            <div className="grid grid-cols-8 gap-1">
              {frequentItems.map((reaction) => {
                const label = formatReactionAccessibleLabel(reaction.emoji, reaction.aliasOf);
                const isBusy = submittingReaction === reaction.emoji;
                return (
                  <button
                    key={`freq-${reaction.emoji}`}
                    type="button"
                    aria-label={`常用 ${label}`}
                    title={`:${reaction.emoji}: · ${label}（${reaction.count} 次）`}
                    disabled={buttonsDisabled}
                    onMouseEnter={() =>
                      setHoveredReaction({
                        emoji: reaction.emoji,
                        imageUrl: reaction.imageUrl,
                        aliasOf: reaction.aliasOf,
                        count: reaction.count,
                        source: 'frequent',
                      })
                    }
                    onFocus={() =>
                      setHoveredReaction({
                        emoji: reaction.emoji,
                        imageUrl: reaction.imageUrl,
                        aliasOf: reaction.aliasOf,
                        count: reaction.count,
                        source: 'frequent',
                      })
                    }
                    onMouseLeave={() => setHoveredReaction(null)}
                    onClick={() => onSelectEmoji(reaction.emoji)}
                    className="flex h-9 w-9 items-center justify-center rounded-lg transition-transform duration-100 hover:scale-110 hover:bg-sf-accent-soft active:scale-95 disabled:opacity-45"
                  >
                    {isBusy ? (
                      <SpacefoldOrb size={14} />
                    ) : (
                      <SlackEmojiVisual
                        emoji={reaction.emoji}
                        imageUrl={reaction.imageUrl}
                        aliasOf={reaction.aliasOf}
                        customEmojiMap={customEmojiMap}
                        size="lg"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {showPreset && presetItems.length > 0 ? (
          <div className="space-y-1.5">
            <p className="px-1 text-[10.5px] font-medium text-sf-muted">工作快捷</p>
            <div className="grid grid-cols-8 gap-1">
              {presetItems.map((reaction) => {
                const label = formatReactionAccessibleLabel(reaction.emoji, reaction.aliasOf);
                const isBusy = submittingReaction === reaction.emoji;
                return (
                  <button
                    key={`preset-${reaction.emoji}`}
                    type="button"
                    aria-label={label}
                    title={`:${reaction.emoji}: · ${label}`}
                    disabled={buttonsDisabled}
                    onMouseEnter={() =>
                      setHoveredReaction({
                        emoji: reaction.emoji,
                        imageUrl: reaction.imageUrl,
                        aliasOf: reaction.aliasOf,
                        source: 'preset',
                      })
                    }
                    onFocus={() =>
                      setHoveredReaction({
                        emoji: reaction.emoji,
                        imageUrl: reaction.imageUrl,
                        aliasOf: reaction.aliasOf,
                        source: 'preset',
                      })
                    }
                    onMouseLeave={() => setHoveredReaction(null)}
                    onClick={() => onSelectEmoji(reaction.emoji)}
                    className="flex h-9 w-9 items-center justify-center rounded-lg transition-transform duration-100 hover:scale-110 hover:bg-sf-accent-soft active:scale-95 disabled:opacity-45"
                  >
                    {isBusy ? (
                      <SpacefoldOrb size={14} />
                    ) : (
                      <SlackEmojiVisual
                        emoji={reaction.emoji}
                        imageUrl={reaction.imageUrl}
                        aliasOf={reaction.aliasOf}
                        customEmojiMap={customEmojiMap}
                        size="lg"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {showCustom && customEntries.length > 0 ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-1 text-[10.5px] text-sf-muted">
              <span className="font-medium">工作区自定义</span>
              <span className="sf-tabular">共 {customTotalCount} 个</span>
            </div>
            <div className="grid grid-cols-8 gap-1">
              {customEntries.map(([name, url]) => {
                const isBusy = submittingReaction === name;
                return (
                  <button
                    key={`custom-${name}`}
                    type="button"
                    aria-label={`:${name}:`}
                    title={`:${name}:`}
                    disabled={buttonsDisabled}
                    onMouseEnter={() =>
                      setHoveredReaction({
                        emoji: name,
                        imageUrl: url,
                        source: 'custom',
                      })
                    }
                    onFocus={() =>
                      setHoveredReaction({
                        emoji: name,
                        imageUrl: url,
                        source: 'custom',
                      })
                    }
                    onMouseLeave={() => setHoveredReaction(null)}
                    onClick={() => onSelectEmoji(name)}
                    className="flex h-9 w-9 items-center justify-center rounded-lg transition-transform duration-100 hover:scale-110 hover:bg-sf-accent-soft active:scale-95 disabled:opacity-45"
                  >
                    {isBusy ? (
                      <SpacefoldOrb size={14} />
                    ) : (
                      <SlackEmojiVisual
                        emoji={name}
                        imageUrl={url}
                        customEmojiMap={customEmojiMap}
                        size="lg"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {!hasAnyVisibleResults ? (
          <p className="py-6 text-center text-[11px] text-sf-muted">
            {query ? '未找到匹配表情，可按回车直接发送输入的 shortcode' : '当前分类暂无表情'}
          </p>
        ) : null}

        {!hasCustomEmojiImages && hasTextOnlyCustom ? (
          <p className="px-1 text-[10.5px] leading-relaxed text-sf-muted">
            提示：补充 <code className="font-mono">emoji:read</code>{' '}
            权限可显示工作区自定义表情原图。
          </p>
        ) : null}
      </div>

      {/* Slack-style Live Hover Preview Footer */}
      <div className="flex h-11 items-center justify-between gap-2 rounded-b-2xl border-t border-[var(--sf-border-subtle)] bg-sf-recessed px-3">
        {hoveredReaction ? (
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center">
              <SlackEmojiVisual
                emoji={hoveredReaction.emoji}
                imageUrl={hoveredReaction.imageUrl}
                aliasOf={hoveredReaction.aliasOf}
                customEmojiMap={customEmojiMap}
                size="lg"
              />
            </span>
            <div className="min-w-0">
              <p className="truncate font-mono text-[11px] font-semibold text-sf-text">
                :{hoveredReaction.emoji}:
              </p>
              <p className="truncate text-[10px] text-sf-muted">
                {hoveredReaction.source === 'frequent' && hoveredReaction.count
                  ? `${formatReactionAccessibleLabel(hoveredReaction.emoji, hoveredReaction.aliasOf)} · 常用 ${hoveredReaction.count} 次`
                  : hoveredReaction.source === 'custom'
                    ? '工作区自定义表情'
                    : formatReactionAccessibleLabel(
                        hoveredReaction.emoji,
                        hoveredReaction.aliasOf,
                      )}
              </p>
            </div>
          </div>
        ) : (
          <>
            <span className="text-[11px] text-sf-muted">悬停预览 · 回车直接发送</span>
            <span className="shrink-0 text-[10.5px] text-sf-muted">
              {reactMarkDone ? '回应后标为已完成' : '仅添加表情'}
            </span>
          </>
        )}
      </div>
    </div>
  );
});
