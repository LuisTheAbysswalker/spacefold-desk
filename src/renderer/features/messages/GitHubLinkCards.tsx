import {
  memo,
  useCallback,
  useEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';
import type { ParsedGitHubLink } from '../../../shared/github-link';
import type {
  GitHubCiSummary,
  GitHubLinkKind,
  GitHubLinkPreview,
  GitHubLinkPreviewResult,
  GitHubLinkState,
  SpacefoldDeskApi,
} from '../../../shared/types';
import { CosmicIcon, SpacefoldOrb } from '../../components/ui';
import { SlackAvatar } from '../slack/SlackAvatar';

const PREVIEW_CACHE_MAX_ENTRIES = 200;
const PREVIEW_OK_TTL_MS = 3 * 60 * 1000;
const PREVIEW_ERR_TTL_MS = 30 * 1000;

interface CachedGitHubPreviewEntry {
  readonly result: GitHubLinkPreviewResult;
  readonly expiresAt: number;
}

const previewCache = new Map<string, CachedGitHubPreviewEntry>();
const inFlightRequests = new Map<string, Promise<GitHubLinkPreviewResult>>();

export function clearGitHubLinkCardCacheForTest(): void {
  previewCache.clear();
  inFlightRequests.clear();
}

function getCachedPreview(key: string): GitHubLinkPreviewResult | null {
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

function setCachedPreview(key: string, result: GitHubLinkPreviewResult): void {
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

function resolveGitHubPreviewWithDedup(
  api: SpacefoldDeskApi,
  parsed: ParsedGitHubLink,
): Promise<GitHubLinkPreviewResult> {
  const cached = getCachedPreview(parsed.key);
  if (cached) {
    return Promise.resolve(cached);
  }

  const existing = inFlightRequests.get(parsed.key);
  if (existing) {
    return existing;
  }

  if (typeof api.resolveGitHubLink !== 'function') {
    return Promise.resolve({
      ok: false,
      code: 'api_error',
      message: '当前环境不支持 GitHub 卡片预览',
    });
  }

  const req = api
    .resolveGitHubLink({ url: parsed.url })
    .then((res) => {
      setCachedPreview(parsed.key, res);
      return res;
    })
    .catch((err: unknown): GitHubLinkPreviewResult => {
      const failure: GitHubLinkPreviewResult = {
        ok: false,
        code: 'api_error',
        message: err instanceof Error ? err.message : '拉取 GitHub 预览失败',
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

export function formatParsedGitHubRef(parsed: ParsedGitHubLink): string {
  const repo = `${parsed.owner}/${parsed.repo}`;
  if (parsed.kind === 'pull' && parsed.number !== undefined) {
    return `${repo} #${parsed.number}`;
  }
  if (parsed.kind === 'issue' && parsed.number !== undefined) {
    return `${repo} #${parsed.number}`;
  }
  if (parsed.kind === 'commit' && parsed.sha) {
    return `${repo}@${parsed.sha.slice(0, 7)}`;
  }
  return repo;
}

export function getGitHubStateVisual(
  kind: GitHubLinkKind,
  state?: GitHubLinkState,
): {
  readonly label: string;
  readonly badgeClass: string;
  readonly borderAccentClass: string;
  readonly iconClass: string;
} {
  if (kind === 'pull') {
    switch (state) {
      case 'merged':
        return {
          label: 'Merged',
          badgeClass: 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text',
          borderAccentClass: 'border-l-[var(--sf-accent)]',
          iconClass: 'text-sf-text',
        };
      case 'draft':
        return {
          label: 'Draft',
          badgeClass: 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted',
          borderAccentClass: 'border-l-sf-muted/60',
          iconClass: 'text-sf-muted',
        };
      case 'closed':
        return {
          label: 'Closed',
          badgeClass: 'border-sf-crimson/35 bg-[var(--sf-crimson-soft)] text-sf-crimson',
          borderAccentClass: 'border-l-sf-crimson/75',
          iconClass: 'text-sf-crimson',
        };
      default:
        return {
          label: 'Open',
          badgeClass: 'border-sf-emerald/35 bg-[var(--sf-emerald-soft)] text-sf-emerald',
          borderAccentClass: 'border-l-sf-emerald',
          iconClass: 'text-sf-emerald',
        };
    }
  }

  if (kind === 'issue') {
    switch (state) {
      case 'closed':
        return {
          label: 'Closed',
          badgeClass: 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text',
          borderAccentClass: 'border-l-[var(--sf-accent)]',
          iconClass: 'text-sf-text',
        };
      case 'closed_not_planned':
        return {
          label: 'Not planned',
          badgeClass: 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted',
          borderAccentClass: 'border-l-sf-muted/60',
          iconClass: 'text-sf-muted',
        };
      default:
        return {
          label: 'Open',
          badgeClass: 'border-sf-emerald/35 bg-[var(--sf-emerald-soft)] text-sf-emerald',
          borderAccentClass: 'border-l-sf-emerald',
          iconClass: 'text-sf-emerald',
        };
    }
  }

  if (kind === 'commit') {
    return {
      label: 'Commit',
      badgeClass: 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted',
      borderAccentClass: 'border-l-[var(--sf-border-strong)]',
      iconClass: 'text-sf-text/80',
    };
  }

  return {
    label: 'Repository',
    badgeClass: 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted',
    borderAccentClass: 'border-l-[var(--sf-border-strong)]',
    iconClass: 'text-sf-text/80',
  };
}

export function GitHubKindGlyph({
  kind,
  state,
  className = '',
}: {
  readonly kind: GitHubLinkKind;
  readonly state?: GitHubLinkState;
  readonly className?: string;
}): ReactElement {
  if (kind === 'pull') {
    if (state === 'merged') {
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={className}
        >
          <circle cx="4.5" cy="3.5" r="1.75" />
          <circle cx="4.5" cy="12.5" r="1.75" />
          <circle cx="11.5" cy="12.5" r="1.75" />
          <path d="M4.5 5.25v5.5" />
          <path d="M4.5 5.5c0 2.5 7 2.2 7 5.25" />
        </svg>
      );
    }
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <circle cx="4.5" cy="3.5" r="1.75" />
        <circle cx="4.5" cy="12.5" r="1.75" />
        <circle cx="11.5" cy="12.5" r="1.75" />
        <path d="M4.5 5.25v5.5" />
        <path d="M11.5 10.75V6.5a2 2 0 0 0-2-2H8" />
        <path d="M9.4 3.1 8 4.5l1.4 1.4" />
      </svg>
    );
  }

  if (kind === 'issue') {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <circle cx="8" cy="8" r="5.8" />
        {state === 'closed' ? (
          <path d="M5.6 8.2 7.2 9.8 10.6 6.4" />
        ) : (
          <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
        )}
      </svg>
    );
  }

  if (kind === 'commit') {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <circle cx="8" cy="8" r="2.4" />
        <path d="M1.8 8h3.8M10.4 8h3.8" />
      </svg>
    );
  }

  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 2.5h8.5a1.5 1.5 0 0 1 1.5 1.5v9.5H4.5A1.5 1.5 0 0 0 3 15V2.5Z" />
      <path d="M3 12.2h10" />
    </svg>
  );
}

function formatCiBadge(ci: GitHubCiSummary): { readonly text: string; readonly toneClass: string } {
  if (ci.status === 'failure') {
    return {
      text: `CI ${ci.failed} 失败`,
      toneClass: 'text-sf-crimson',
    };
  }
  if (ci.status === 'pending') {
    return {
      text: `CI ${ci.passed}/${ci.total} 运行中`,
      toneClass: 'text-sf-amber',
    };
  }
  if (ci.status === 'success') {
    return {
      text: `CI ${ci.passed}/${ci.total} 通过`,
      toneClass: 'text-sf-emerald',
    };
  }
  return {
    text: `CI ${ci.total}`,
    toneClass: 'text-sf-muted',
  };
}

function formatCompactCount(n: number): string {
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(n);
}

type CardLoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly preview: GitHubLinkPreview }
  | { readonly status: 'error'; readonly message: string; readonly code?: string };

interface GitHubLinkCardItemProps {
  readonly api: SpacefoldDeskApi;
  readonly parsed: ParsedGitHubLink;
  readonly onOpenInApp: (url: string, preview?: GitHubLinkPreview) => void;
  readonly onOpenExternalUrl: (url: string) => void;
}

const GitHubLinkCardItem = memo(function GitHubLinkCardItem({
  api,
  parsed,
  onOpenInApp,
  onOpenExternalUrl,
}: GitHubLinkCardItemProps): ReactElement {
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

    void resolveGitHubPreviewWithDedup(api, parsed).then((res) => {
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
      const targetUrl = state.status === 'ready' ? state.preview.url : parsed.url;
      onOpenExternalUrl(targetUrl);
    },
    [onOpenExternalUrl, parsed.url, state],
  );

  const handleActivateCard = useCallback((): void => {
    if (state.status === 'ready') {
      onOpenInApp(state.preview.url, state.preview);
      return;
    }
    if (state.status === 'error' && state.code === 'auth_required') {
      onOpenExternalUrl(parsed.url);
      return;
    }
    onOpenInApp(parsed.url);
  }, [onOpenExternalUrl, onOpenInApp, parsed.url, state]);

  const handleCardKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        handleActivateCard();
      }
    },
    [handleActivateCard],
  );

  const fallbackRefLabel = formatParsedGitHubRef(parsed);

  if (state.status === 'loading') {
    return (
      <div
        data-testid="github-link-card-loading"
        className="flex items-center justify-between gap-2 rounded-xl border border-[var(--sf-border)] border-l-[3px] border-l-[var(--sf-border-strong)] bg-sf-recessed px-3 py-2 text-[11.5px] text-sf-muted"
      >
        <div className="flex min-w-0 items-center gap-2">
          <SpacefoldOrb size={13} className="shrink-0" />
          <span className="sf-thinking-shimmer truncate font-medium">正在加载 GitHub 卡片…</span>
          <span className="shrink-0 font-mono text-[10px] text-sf-muted/80">
            {fallbackRefLabel}
          </span>
        </div>
        <button
          type="button"
          aria-label="在 GitHub 打开"
          title="在浏览器中打开 GitHub"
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
        data-testid="github-link-card-fallback"
        onClick={handleActivateCard}
        onKeyDown={handleCardKeyDown}
        title={state.message}
        className="group flex cursor-pointer items-center justify-between gap-2.5 rounded-xl border border-[var(--sf-border)] border-l-[3px] border-l-sf-amber/60 bg-sf-recessed px-3 py-2 text-left transition-colors hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-[var(--sf-border)] bg-sf-elevated text-sf-muted">
            <GitHubKindGlyph kind={parsed.kind} />
          </span>
          <div className="min-w-0">
            <div className="truncate font-mono text-[11.5px] font-medium text-sf-text">
              {fallbackRefLabel}
            </div>
            <p className="truncate text-[10.5px] text-sf-muted">{state.message}</p>
          </div>
        </div>
        <button
          type="button"
          aria-label="在 GitHub 打开"
          title="在浏览器中打开 GitHub"
          onClick={handleOpenExternal}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-[10.5px] font-medium text-sf-text/85 transition hover:border-[var(--sf-border-strong)] hover:text-sf-text"
        >
          <span>GitHub</span>
          <CosmicIcon glyph="externalLink" size={10.5} />
        </button>
      </div>
    );
  }

  const { preview } = state;
  const visual = getGitHubStateVisual(preview.kind, preview.state);
  const ciBadge = preview.ci ? formatCiBadge(preview.ci) : null;
  const refLabel =
    preview.kind === 'pull' || preview.kind === 'issue'
      ? `${preview.fullRepo} #${preview.number ?? ''}`
      : preview.kind === 'commit'
        ? `${preview.fullRepo}@${preview.sha ?? ''}`
        : preview.fullRepo;

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid="github-link-card"
      data-github-kind={preview.kind}
      onClick={handleActivateCard}
      onKeyDown={handleCardKeyDown}
      className={`group cursor-pointer rounded-xl border border-[var(--sf-border)] border-l-[3px] ${visual.borderAccentClass} bg-sf-recessed px-3 py-2.5 text-left transition-colors hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft`}
    >
      {/* Header Row: Kind Icon + Repo Ref + State Badge | Quick Preview Pill + External Link */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <GitHubKindGlyph kind={preview.kind} state={preview.state} className={`shrink-0 ${visual.iconClass}`} />
          <span className="truncate font-mono text-[11px] font-medium text-sf-muted">
            {refLabel}
          </span>
          <span
            className={`inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${visual.badgeClass}`}
          >
            {visual.label}
          </span>
          {preview.isPrivate ? (
            <span className="inline-flex shrink-0 items-center rounded-full border border-[var(--sf-border)] bg-sf-elevated px-1.5 py-0.5 text-[9.5px] text-sf-muted leading-none">
              Private
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <span className="inline-flex items-center rounded-full border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-[10px] font-medium text-sf-text/80 transition group-hover:border-[var(--sf-border-strong)] group-hover:text-sf-text">
            速览
          </span>
          <button
            type="button"
            aria-label="在 GitHub 打开"
            title="在浏览器中打开 GitHub"
            onClick={handleOpenExternal}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-sf-muted transition hover:bg-sf-elevated hover:text-sf-text"
          >
            <CosmicIcon glyph="externalLink" size={11} />
          </button>
        </div>
      </div>

      {/* Title / Description */}
      <div className="mt-1.5">
        <p className="line-clamp-2 text-[12.5px] font-semibold leading-snug text-sf-text">
          {preview.kind === 'repo' ? preview.subtitle || preview.title : preview.title}
        </p>
      </div>

      {/* Metadata Strip */}
      <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px] text-sf-muted">
        {preview.authorLogin ? (
          <span className="inline-flex items-center gap-1.5 text-sf-text/80">
            <SlackAvatar
              name={preview.authorLogin}
              avatarUrl={preview.authorAvatarUrl}
              sizeClass="h-4 w-4 text-[8.5px]"
              radiusClass="rounded-full"
            />
            <span className="font-medium">{preview.authorLogin}</span>
          </span>
        ) : null}

        {preview.headRef && preview.baseRef ? (
          <span className="inline-flex max-w-[220px] items-center gap-1 truncate font-mono text-[10px] text-sf-muted">
            <span className="truncate">{preview.headRef}</span>
            <span aria-hidden="true">→</span>
            <span className="shrink-0">{preview.baseRef}</span>
          </span>
        ) : null}

        {typeof preview.additions === 'number' && typeof preview.deletions === 'number' ? (
          <span className="inline-flex items-center gap-1 font-mono sf-tabular">
            <span className="text-sf-emerald">+{preview.additions}</span>
            <span className="text-sf-crimson">-{preview.deletions}</span>
            {typeof preview.changedFiles === 'number' ? (
              <span className="text-sf-muted">· {preview.changedFiles} 文件</span>
            ) : null}
          </span>
        ) : null}

        {ciBadge ? (
          <span className={`font-medium sf-tabular ${ciBadge.toneClass}`}>{ciBadge.text}</span>
        ) : null}

        {typeof preview.commentsCount === 'number' && preview.commentsCount > 0 ? (
          <span className="sf-tabular">{preview.commentsCount} 评论</span>
        ) : null}

        {preview.kind === 'repo' ? (
          <>
            {preview.language ? <span>{preview.language}</span> : null}
            {typeof preview.stars === 'number' ? (
              <span className="sf-tabular">★ {formatCompactCount(preview.stars)}</span>
            ) : null}
            {typeof preview.forks === 'number' ? (
              <span className="sf-tabular">⑂ {formatCompactCount(preview.forks)}</span>
            ) : null}
          </>
        ) : null}

        {preview.labels && preview.labels.length > 0 ? (
          <span className="inline-flex flex-wrap items-center gap-1">
            {preview.labels.slice(0, 3).map((label) => (
              <span
                key={label.name}
                className="rounded-full border border-[var(--sf-border)] bg-sf-elevated px-1.5 py-0.5 text-[9.5px] leading-none text-sf-text/80"
              >
                {label.name}
              </span>
            ))}
          </span>
        ) : null}
      </div>
    </div>
  );
});

export interface GitHubLinkCardsProps {
  readonly api: SpacefoldDeskApi;
  readonly links: readonly ParsedGitHubLink[];
  readonly onOpenInApp: (url: string, preview?: GitHubLinkPreview) => void;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly className?: string;
}

export const GitHubLinkCards = memo(function GitHubLinkCards({
  api,
  links,
  onOpenInApp,
  onOpenExternalUrl,
  className = 'mt-2',
}: GitHubLinkCardsProps): ReactElement | null {
  if (links.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="github-link-cards"
      aria-label="引用的 GitHub 链接"
      className={`space-y-2 ${className}`}
    >
      {links.map((parsed) => (
        <GitHubLinkCardItem
          key={parsed.key}
          api={api}
          parsed={parsed}
          onOpenInApp={onOpenInApp}
          onOpenExternalUrl={onOpenExternalUrl}
        />
      ))}
    </div>
  );
});
