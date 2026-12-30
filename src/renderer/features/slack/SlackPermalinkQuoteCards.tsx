import {
  memo,
  useCallback,
  useEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';
import {
  parseSlackPermalink,
  type ParsedSlackPermalink,
} from '../../../shared/slack-permalink';
import type {
  SlackPermalinkPreview,
  SlackPermalinkPreviewResult,
  SpacefoldDeskApi,
} from '../../../shared/types';
import { CosmicIcon, SpacefoldOrb } from '../../components/ui';
import { SlackAvatar } from './SlackAvatar';
import { SlackMessageContent } from './slack-mrkdwn';
import { formatChannelDisplayName } from './slack-ui-utils';

const PREVIEW_CACHE_MAX_ENTRIES = 200;
const PREVIEW_OK_TTL_MS = 5 * 60 * 1000;
const PREVIEW_ERR_TTL_MS = 30 * 1000;

interface CachedPreviewEntry {
  readonly result: SlackPermalinkPreviewResult;
  readonly expiresAt: number;
}

const previewCache = new Map<string, CachedPreviewEntry>();
const inFlightRequests = new Map<string, Promise<SlackPermalinkPreviewResult>>();

export function clearSlackPermalinkQuoteCacheForTest(): void {
  previewCache.clear();
  inFlightRequests.clear();
}

function getCachedPreview(key: string): SlackPermalinkPreviewResult | null {
  const entry = previewCache.get(key);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= Date.now()) {
    previewCache.delete(key);
    return null;
  }
  return entry.result;
}

function setCachedPreview(key: string, result: SlackPermalinkPreviewResult): void {
  if (previewCache.has(key)) {
    previewCache.delete(key);
  } else if (previewCache.size >= PREVIEW_CACHE_MAX_ENTRIES) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey !== undefined) {
      previewCache.delete(oldestKey);
    }
  }
  previewCache.set(key, {
    result,
    expiresAt: Date.now() + (result.ok ? PREVIEW_OK_TTL_MS : PREVIEW_ERR_TTL_MS),
  });
}

function resolvePreviewWithDedup(
  api: SpacefoldDeskApi,
  parsed: ParsedSlackPermalink,
): Promise<SlackPermalinkPreviewResult> {
  const cached = getCachedPreview(parsed.key);
  if (cached) {
    return Promise.resolve(cached);
  }

  const existing = inFlightRequests.get(parsed.key);
  if (existing) {
    return existing;
  }

  if (typeof api.resolveSlackPermalink !== 'function') {
    const fallback: SlackPermalinkPreviewResult = {
      ok: false,
      code: 'unconfigured',
      message: '当前环境不支持预览 Slack 消息',
    };
    return Promise.resolve(fallback);
  }

  const req = api
    .resolveSlackPermalink({ url: parsed.permalink })
    .then((res) => {
      setCachedPreview(parsed.key, res);
      return res;
    })
    .catch((err: unknown): SlackPermalinkPreviewResult => {
      const failure: SlackPermalinkPreviewResult = {
        ok: false,
        code: 'api_error',
        message: err instanceof Error ? err.message : '拉取 Slack 引用失败',
      };
      setCachedPreview(parsed.key, failure);
      return failure;
    })
    .finally(() => {
      inFlightRequests.delete(parsed.key);
    });

  inFlightRequests.set(parsed.key, req);
  return req;
}

function formatSourceContextLabel(preview: SlackPermalinkPreview): string {
  if (preview.channelType === 'im') {
    return preview.isThreadReply ? '来自私信线程' : '私信消息';
  }
  const channelLabel = formatChannelDisplayName(preview.channelName);
  return preview.isThreadReply ? `来自 ${channelLabel} 的线程` : channelLabel;
}

interface SlackPermalinkQuoteCardItemProps {
  readonly api: SpacefoldDeskApi;
  readonly parsed: ParsedSlackPermalink;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly onOpenInApp: (url: string, preview?: SlackPermalinkPreview) => void;
  readonly onOpenExternalUrl: (url: string) => void;
}

type CardLoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly preview: SlackPermalinkPreview }
  | { readonly status: 'error'; readonly message: string; readonly code?: string };

const SlackPermalinkQuoteCardItem = memo(function SlackPermalinkQuoteCardItem({
  api,
  parsed,
  customEmojiMap,
  onOpenInApp,
  onOpenExternalUrl,
}: SlackPermalinkQuoteCardItemProps): ReactElement {
  const [state, setState] = useState<CardLoadState>(() => {
    const cached = getCachedPreview(parsed.key);
    if (!cached) {
      return { status: 'loading' };
    }
    return cached.ok
      ? { status: 'ready', preview: cached.preview }
      : { status: 'error', message: cached.message, code: cached.code };
  });

  useEffect(() => {
    const cached = getCachedPreview(parsed.key);
    if (cached) {
      setState(
        cached.ok
          ? { status: 'ready', preview: cached.preview }
          : { status: 'error', message: cached.message, code: cached.code },
      );
      return;
    }

    let cancelled = false;
    setState({ status: 'loading' });

    void resolvePreviewWithDedup(api, parsed).then((res) => {
      if (cancelled) {
        return;
      }
      if (res.ok) {
        setState({ status: 'ready', preview: res.preview });
      } else {
        setState({ status: 'error', message: res.message, code: res.code });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [api, parsed]);

  const handleOpenExternal = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation();
      onOpenExternalUrl(parsed.permalink);
    },
    [onOpenExternalUrl, parsed.permalink],
  );

  const handleActivateCard = useCallback((): void => {
    if (state.status === 'ready') {
      onOpenInApp(state.preview.permalink, state.preview);
      return;
    }
    if (state.status === 'error' && state.code === 'unconfigured') {
      onOpenExternalUrl(parsed.permalink);
      return;
    }
    onOpenInApp(parsed.permalink);
  }, [onOpenExternalUrl, onOpenInApp, parsed.permalink, state]);

  const handleCardKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        handleActivateCard();
      }
    },
    [handleActivateCard],
  );

  const handleInlineContentUrl = useCallback(
    (url: string): void => {
      if (parseSlackPermalink(url)) {
        onOpenInApp(url);
      } else {
        onOpenExternalUrl(url);
      }
    },
    [onOpenExternalUrl, onOpenInApp],
  );

  const stopInnerLinkBubble = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    if (event.target instanceof Element && event.target.closest('a, button')) {
      event.stopPropagation();
    }
  }, []);

  if (state.status === 'loading') {
    return (
      <div
        data-testid="slack-permalink-quote-loading"
        className="flex items-center justify-between gap-2 rounded-xl border border-[var(--sf-border)] border-l-[3px] border-l-[var(--sf-border-strong)] bg-sf-recessed px-3 py-2 text-[11.5px] text-sf-muted"
      >
        <div className="flex min-w-0 items-center gap-2">
          <SpacefoldOrb size={13} className="shrink-0" />
          <span className="sf-thinking-shimmer truncate font-medium">
            正在加载 Slack 引用消息…
          </span>
          <span className="shrink-0 font-mono text-[10px] text-sf-muted/80">
            #{parsed.channelId}
          </span>
        </div>
        <button
          type="button"
          aria-label="在 Slack 打开原消息"
          title="在 Slack 中打开原消息"
          onClick={handleOpenExternal}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-sf-muted transition hover:bg-sf-elevated hover:text-sf-text"
        >
          <CosmicIcon glyph="externalLink" size={11.5} />
        </button>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div
        role="button"
        tabIndex={0}
        data-testid="slack-permalink-quote-fallback"
        onClick={handleActivateCard}
        onKeyDown={handleCardKeyDown}
        title={state.message}
        className="group flex cursor-pointer items-center justify-between gap-2.5 rounded-xl border border-[var(--sf-border)] border-l-[3px] border-l-sf-amber/60 bg-sf-recessed px-3 py-2 text-left transition-colors hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-[var(--sf-border)] bg-sf-elevated text-[10px] font-semibold text-sf-muted"
          >
            #
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-sf-text">
              <span className="truncate font-mono">#{parsed.channelId}</span>
              {parsed.threadTs ? (
                <span className="shrink-0 text-[10.5px] font-normal text-sf-muted">
                  · 线程消息
                </span>
              ) : null}
            </div>
            <p className="truncate text-[10.5px] text-sf-muted">{state.message}</p>
          </div>
        </div>
        <button
          type="button"
          aria-label="在 Slack 打开原消息"
          title="在 Slack 中打开原消息"
          onClick={handleOpenExternal}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-[10.5px] font-medium text-sf-text/85 transition hover:border-[var(--sf-border-strong)] hover:text-sf-text"
        >
          <span>在 Slack 打开</span>
          <CosmicIcon glyph="externalLink" size={10.5} />
        </button>
      </div>
    );
  }

  const { preview } = state;
  const actionLabel = preview.matchingTodoId !== null ? '跳到待办' : '打开线程';

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid="slack-permalink-quote-card"
      data-slack-channel-id={preview.channelId}
      data-slack-message-ts={preview.messageTs}
      onClick={handleActivateCard}
      onKeyDown={handleCardKeyDown}
      className="group cursor-pointer rounded-xl border border-[var(--sf-border)] border-l-[3px] border-l-[var(--sf-accent)] bg-sf-recessed px-3 py-2.5 text-left transition-colors hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft"
    >
      {/* Header Row: Avatar + Sender + Time | Action Pill + External Link */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <SlackAvatar
            name={preview.senderName}
            avatarUrl={preview.senderAvatarUrl}
            sizeClass="h-6 w-6 text-[10px]"
            radiusClass="rounded-md"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              <span className="truncate text-[12px] font-semibold leading-tight text-sf-text">
                {preview.senderName}
              </span>
              <span className="shrink-0 font-mono text-[10.5px] leading-tight text-sf-muted sf-tabular">
                {preview.time}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] leading-tight text-sf-muted">
              <span className="truncate">{formatSourceContextLabel(preview)}</span>
              {preview.replyCount && preview.replyCount > 0 ? (
                <span className="shrink-0 sf-tabular">· {preview.replyCount} 条回复</span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <span className="inline-flex items-center rounded-full border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-[10px] font-medium text-sf-text/80 transition group-hover:border-[var(--sf-border-strong)] group-hover:text-sf-text">
            {actionLabel}
          </span>
          <button
            type="button"
            aria-label="在 Slack 打开原消息"
            title="在 Slack 中打开原消息"
            onClick={handleOpenExternal}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-sf-muted transition hover:bg-sf-elevated hover:text-sf-text"
          >
            <CosmicIcon glyph="externalLink" size={11} />
          </button>
        </div>
      </div>

      {/* Quoted Message Body (Slack mrkdwn formatted, clamped cleanly to 4 lines) */}
      <div
        onClick={stopInnerLinkBubble}
        className="mt-2 line-clamp-4 text-[12px] leading-relaxed text-sf-text/90"
      >
        <SlackMessageContent
          text={preview.text}
          customEmojiMap={customEmojiMap}
          onOpenUrl={handleInlineContentUrl}
          className="text-[12px] leading-relaxed text-sf-text/90"
        />
      </div>
    </div>
  );
});

export interface SlackPermalinkQuoteCardsProps {
  readonly api: SpacefoldDeskApi;
  readonly permalinks: readonly ParsedSlackPermalink[];
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly onOpenInApp: (url: string, preview?: SlackPermalinkPreview) => void;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly className?: string;
}

export const SlackPermalinkQuoteCards = memo(function SlackPermalinkQuoteCards({
  api,
  permalinks,
  customEmojiMap,
  onOpenInApp,
  onOpenExternalUrl,
  className = 'mt-2',
}: SlackPermalinkQuoteCardsProps): ReactElement | null {
  if (permalinks.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="slack-permalink-quote-cards"
      aria-label="引用的 Slack 消息"
      className={`space-y-2 ${className}`}
    >
      {permalinks.map((parsed) => (
        <SlackPermalinkQuoteCardItem
          key={parsed.key}
          api={api}
          parsed={parsed}
          customEmojiMap={customEmojiMap}
          onOpenInApp={onOpenInApp}
          onOpenExternalUrl={onOpenExternalUrl}
        />
      ))}
    </div>
  );
});
