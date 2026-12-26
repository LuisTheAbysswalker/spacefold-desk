import { memo, useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import type { ParsedGitHubLink } from '../../../shared/github-link';
import type { GitHubLinkDetail, SpacefoldDeskApi } from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldOrb,
  SpacefoldProgressBar,
  StatusPill,
} from '../../components/ui';
import { formatRelativeTime, getErrorMessage } from '../../lib/bridge';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import { ImMarkdownContent } from '../im/im-markdown';
import { SlackAvatar } from '../slack/SlackAvatar';
import {
  formatParsedGitHubRef,
  getGitHubStateVisual,
  GitHubKindGlyph,
} from './GitHubLinkCards';

export interface GitHubLinkDetailDrawerProps {
  readonly api: SpacefoldDeskApi;
  readonly target: ParsedGitHubLink;
  readonly onClose: () => void;
  readonly onOpenUrl: (url: string) => void;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onCopyText?: (text: string, toastLabel?: string) => void;
}

type DrawerLoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly detail: GitHubLinkDetail }
  | { readonly status: 'error'; readonly message: string };

function formatIsoRelative(iso: string | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return formatRelativeTime(ms);
}

function reviewStateMeta(state: string): { readonly label: string; readonly toneClass: string } {
  switch (state.toUpperCase()) {
    case 'APPROVED':
      return {
        label: 'Approved',
        toneClass: 'border-sf-emerald/35 bg-[var(--sf-emerald-soft)] text-sf-emerald',
      };
    case 'CHANGES_REQUESTED':
      return {
        label: 'Changes requested',
        toneClass: 'border-sf-crimson/35 bg-[var(--sf-crimson-soft)] text-sf-crimson',
      };
    default:
      return {
        label: 'Commented',
        toneClass: 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted',
      };
  }
}

function checkRunVisual(
  status: string,
  conclusion: string | null,
): { readonly symbol: string; readonly toneClass: string } {
  if (status !== 'completed') {
    return { symbol: '◌', toneClass: 'text-sf-amber' };
  }
  if (conclusion === 'success') {
    return { symbol: '✓', toneClass: 'text-sf-emerald' };
  }
  if (
    conclusion === 'failure' ||
    conclusion === 'timed_out' ||
    conclusion === 'action_required' ||
    conclusion === 'cancelled'
  ) {
    return { symbol: '✕', toneClass: 'text-sf-crimson' };
  }
  return { symbol: '·', toneClass: 'text-sf-muted' };
}

function fileStatusBadge(status: string): { readonly letter: string; readonly toneClass: string } {
  switch (status) {
    case 'added':
      return { letter: 'A', toneClass: 'text-sf-emerald' };
    case 'removed':
      return { letter: 'D', toneClass: 'text-sf-crimson' };
    case 'renamed':
      return { letter: 'R', toneClass: 'text-sf-amber' };
    default:
      return { letter: 'M', toneClass: 'text-sf-muted' };
  }
}

export const GitHubLinkDetailDrawer = memo(function GitHubLinkDetailDrawer({
  api,
  target,
  onClose,
  onOpenUrl,
  onOpenExternalUrl,
  onCopyText,
}: GitHubLinkDetailDrawerProps): ReactElement {
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const loadSeqRef = useRef(0);
  const [loadState, setLoadState] = useState<DrawerLoadState>({ status: 'loading' });
  const [filesExpanded, setFilesExpanded] = useState(false);

  useDismissableLayer({
    open: true,
    containerRef: drawerRef,
    onDismiss: onClose,
  });

  useEffect(() => {
    const prevAttr = document.documentElement.getAttribute('data-sf-modal-open');
    document.documentElement.setAttribute('data-sf-modal-open', 'true');
    return () => {
      if (prevAttr === null) {
        document.documentElement.removeAttribute('data-sf-modal-open');
      }
    };
  }, []);

  const loadDetail = useCallback(
    async (forceRefresh = false): Promise<void> => {
      const seq = ++loadSeqRef.current;
      setLoadState({ status: 'loading' });
      if (typeof api.getGitHubLinkDetail !== 'function') {
        setLoadState({ status: 'error', message: '当前环境不支持 GitHub 速览抽屉' });
        return;
      }
      try {
        const res = await api.getGitHubLinkDetail({ url: target.url, forceRefresh });
        if (seq !== loadSeqRef.current) {
          return;
        }
        if (res.ok) {
          setLoadState({ status: 'ready', detail: res.detail });
        } else {
          setLoadState({ status: 'error', message: res.message });
        }
      } catch (error: unknown) {
        if (seq !== loadSeqRef.current) {
          return;
        }
        setLoadState({
          status: 'error',
          message: getErrorMessage(error, '拉取 GitHub 详情失败'),
        });
      }
    },
    [api, target.url],
  );

  useEffect(() => {
    setFilesExpanded(target.kind === 'commit');
    void loadDetail(false);
  }, [loadDetail, target.kind]);

  const handleCopyCode = useCallback(
    (code: string): void => {
      onCopyText?.(code, '已复制代码片段');
    },
    [onCopyText],
  );

  const preview = loadState.status === 'ready' ? loadState.detail.preview : null;
  const visual = getGitHubStateVisual(preview?.kind ?? target.kind, preview?.state);
  const refLabel = formatParsedGitHubRef(target);
  const externalUrl = preview?.url ?? target.url;

  const drawerNode = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`GitHub 速览 ${refLabel}`}
      data-testid="github-link-detail-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm"
    >
      <div
        ref={drawerRef}
        className="sf-no-drag flex h-full w-full max-w-[580px] flex-col border-l border-[var(--sf-border-strong)] bg-[var(--sf-bg)] shadow-sf-glass"
      >
        <div className="sf-popover flex h-full w-full min-h-0 flex-col">
        {/* Header */}
        <header className="shrink-0 border-b border-[var(--sf-border-subtle)] px-5 py-3.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <GitHubKindGlyph
                  kind={preview?.kind ?? target.kind}
                  state={preview?.state}
                  className={`shrink-0 ${visual.iconClass}`}
                />
                <span className="truncate font-mono text-[11px] font-medium text-sf-muted">
                  {refLabel}
                </span>
                <span
                  className={`inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${visual.badgeClass}`}
                >
                  {visual.label}
                </span>
                {preview?.isPrivate ? (
                  <StatusPill tone="neutral" size="sm" indicator="none">
                    Private
                  </StatusPill>
                ) : null}
              </div>
              <h2 className="mt-1.5 text-sm font-semibold leading-snug text-sf-text">
                {preview ? preview.title : refLabel}
              </h2>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="orbitalSync"
                loading={loadState.status === 'loading'}
                aria-label="刷新 GitHub 详情"
                title="重新拉取最新状态"
                onClick={() => void loadDetail(true)}
              />
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="externalLink"
                onClick={() => onOpenExternalUrl(externalUrl)}
              >
                在 GitHub 打开
              </SpacefoldButton>
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="closeX"
                aria-label="关闭 GitHub 抽屉"
                onClick={onClose}
              />
            </div>
          </div>
        </header>

        {/* Scrollable Content */}
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
          {loadState.status === 'loading' ? (
            <div className="relative overflow-hidden rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3.5 flex items-center gap-3 text-xs text-sf-muted">
              <SpacefoldProgressBar active className="absolute inset-x-0 top-0 rounded-none" />
              <SpacefoldOrb size={20} armed />
              <span>正在从 GitHub 加载详情与检查状态…</span>
            </div>
          ) : loadState.status === 'error' ? (
            <EmptyErrorState
              kind="error"
              variant="bare"
              title="无法加载 GitHub 详情"
              description={loadState.message}
              actions={
                <div className="flex items-center gap-2">
                  <SpacefoldButton
                    variant="secondary"
                    size="sm"
                    icon="orbitalSync"
                    onClick={() => void loadDetail(true)}
                  >
                    重试
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="primary"
                    size="sm"
                    icon="externalLink"
                    onClick={() => onOpenExternalUrl(externalUrl)}
                  >
                    在 GitHub 打开
                  </SpacefoldButton>
                </div>
              }
            />
          ) : (
            <>
              {/* Summary Metadata Card */}
              <section className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3.5 py-2.5 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-sf-muted">
                    {loadState.detail.preview.authorLogin ? (
                      <span className="inline-flex items-center gap-1.5 font-medium text-sf-text">
                        <SlackAvatar
                          name={loadState.detail.preview.authorLogin}
                          avatarUrl={loadState.detail.preview.authorAvatarUrl}
                          sizeClass="h-5 w-5 text-[9.5px]"
                          radiusClass="rounded-full"
                        />
                        <span>{loadState.detail.preview.authorLogin}</span>
                      </span>
                    ) : null}
                    {formatIsoRelative(loadState.detail.preview.updatedAt) ? (
                      <span className="text-[11px] sf-tabular">
                        更新于 {formatIsoRelative(loadState.detail.preview.updatedAt)}
                      </span>
                    ) : null}
                  </div>

                  {typeof loadState.detail.preview.additions === 'number' &&
                  typeof loadState.detail.preview.deletions === 'number' ? (
                    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] sf-tabular">
                      <span className="text-sf-emerald">
                        +{loadState.detail.preview.additions}
                      </span>
                      <span className="text-sf-crimson">
                        -{loadState.detail.preview.deletions}
                      </span>
                      {typeof loadState.detail.preview.changedFiles === 'number' ? (
                        <span className="text-sf-muted">
                          · {loadState.detail.preview.changedFiles} 文件
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </div>

                {loadState.detail.preview.headRef && loadState.detail.preview.baseRef ? (
                  <div className="flex items-center gap-1.5 font-mono text-[11px] text-sf-muted">
                    <span className="truncate rounded bg-sf-elevated px-1.5 py-0.5 text-sf-text/90">
                      {loadState.detail.preview.headRef}
                    </span>
                    <span aria-hidden="true">→</span>
                    <span className="shrink-0 rounded bg-sf-elevated px-1.5 py-0.5 text-sf-text/90">
                      {loadState.detail.preview.baseRef}
                    </span>
                  </div>
                ) : null}

                {loadState.detail.preview.kind === 'repo' ? (
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-sf-muted sf-tabular">
                    {loadState.detail.preview.language ? (
                      <span>{loadState.detail.preview.language}</span>
                    ) : null}
                    {typeof loadState.detail.preview.stars === 'number' ? (
                      <span>★ {loadState.detail.preview.stars}</span>
                    ) : null}
                    {typeof loadState.detail.preview.forks === 'number' ? (
                      <span>⑂ {loadState.detail.preview.forks}</span>
                    ) : null}
                    {loadState.detail.defaultBranch ? (
                      <span className="font-mono">branch: {loadState.detail.defaultBranch}</span>
                    ) : null}
                    {loadState.detail.licenseName ? (
                      <span>{loadState.detail.licenseName}</span>
                    ) : null}
                  </div>
                ) : null}

                {loadState.detail.preview.labels && loadState.detail.preview.labels.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {loadState.detail.preview.labels.map((label) => (
                      <span
                        key={label.name}
                        className="rounded-full border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-[10px] text-sf-text/85"
                      >
                        {label.name}
                      </span>
                    ))}
                  </div>
                ) : null}

                {loadState.detail.topics && loadState.detail.topics.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {loadState.detail.topics.map((topic) => (
                      <span
                        key={topic}
                        className="rounded-full border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-[10px] text-sf-muted"
                      >
                        #{topic}
                      </span>
                    ))}
                  </div>
                ) : null}
              </section>

              {/* PR Reviews & CI Checks */}
              {(loadState.detail.reviews && loadState.detail.reviews.length > 0) ||
              (loadState.detail.checks && loadState.detail.checks.length > 0) ? (
                <section className="space-y-2.5 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3.5 py-3">
                  {loadState.detail.reviews && loadState.detail.reviews.length > 0 ? (
                    <div className="space-y-1.5">
                      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-sf-muted">
                        Reviews
                      </h3>
                      <div className="flex flex-wrap gap-1.5">
                        {loadState.detail.reviews.map((review) => {
                          const meta = reviewStateMeta(review.state);
                          return (
                            <span
                              key={review.authorLogin}
                              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${meta.toneClass}`}
                            >
                              <span>@{review.authorLogin}</span>
                              <span>· {meta.label}</span>
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  {loadState.detail.checks && loadState.detail.checks.length > 0 ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-[11px] font-semibold uppercase tracking-wide text-sf-muted">
                          CI Checks ({loadState.detail.checks.length})
                        </h3>
                      </div>
                      <div className="space-y-1">
                        {loadState.detail.checks.map((check) => {
                          const cv = checkRunVisual(check.status, check.conclusion);
                          return (
                            <div
                              key={check.name}
                              className="flex items-center justify-between gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-surface px-2.5 py-1.5 text-[11px]"
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <span className={`shrink-0 font-bold ${cv.toneClass}`}>
                                  {cv.symbol}
                                </span>
                                <span className="truncate text-sf-text">{check.name}</span>
                              </span>
                              {check.detailsUrl ? (
                                <button
                                  type="button"
                                  onClick={() => onOpenExternalUrl(check.detailsUrl!)}
                                  className="inline-flex shrink-0 items-center gap-1 text-[10px] text-sf-muted transition hover:text-sf-text"
                                >
                                  <span>详情</span>
                                  <CosmicIcon glyph="externalLink" size={10} />
                                </button>
                              ) : (
                                <span className="shrink-0 font-mono text-[10px] text-sf-muted">
                                  {check.conclusion ?? check.status}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </section>
              ) : null}

              {/* Changed Files */}
              {loadState.detail.files && loadState.detail.files.length > 0 ? (
                <section className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3.5 py-2.5">
                  <button
                    type="button"
                    aria-expanded={filesExpanded}
                    onClick={() => setFilesExpanded((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-2 text-left text-[11.5px] font-semibold text-sf-text"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <span aria-hidden="true" className="text-sf-muted">
                        {filesExpanded ? '▾' : '▸'}
                      </span>
                      <span>改动文件 ({loadState.detail.files.length})</span>
                    </span>
                    <span className="text-[10.5px] font-normal text-sf-muted">
                      {filesExpanded ? '收起' : '展开列表'}
                    </span>
                  </button>
                  {filesExpanded ? (
                    <div className="mt-2 space-y-1">
                      {loadState.detail.files.map((file) => {
                        const badge = fileStatusBadge(file.status);
                        return (
                          <div
                            key={file.filename}
                            className="flex items-center justify-between gap-2 rounded-lg bg-sf-surface px-2.5 py-1 text-[11px] font-mono"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <span className={`shrink-0 font-semibold ${badge.toneClass}`}>
                                {badge.letter}
                              </span>
                              <span className="truncate text-sf-text/90" title={file.filename}>
                                {file.filename}
                              </span>
                            </span>
                            <span className="shrink-0 text-[10px] sf-tabular">
                              <span className="text-sf-emerald">+{file.additions}</span>{' '}
                              <span className="text-sf-crimson">-{file.deletions}</span>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </section>
              ) : null}

              {/* Body / README */}
              {loadState.detail.body.trim().length > 0 ? (
                <section className="space-y-1.5">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-sf-muted">
                    {loadState.detail.preview.kind === 'repo' ? 'README' : '描述'}
                  </h3>
                  <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3.5 py-3">
                    <ImMarkdownContent
                      text={loadState.detail.body}
                      onOpenUrl={onOpenUrl}
                      onCopyCode={handleCopyCode}
                    />
                  </div>
                </section>
              ) : null}

              {/* Recent Comments */}
              {loadState.detail.comments && loadState.detail.comments.length > 0 ? (
                <section className="space-y-2">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-sf-muted">
                    最近评论 ({loadState.detail.comments.length})
                  </h3>
                  <div className="space-y-2 border-l-2 border-[var(--sf-border)] pl-3">
                    {loadState.detail.comments.map((comment) => (
                      <div
                        key={comment.id}
                        className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2.5"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="inline-flex items-center gap-1.5 font-semibold text-sf-text">
                            <SlackAvatar
                              name={comment.authorLogin}
                              avatarUrl={comment.authorAvatarUrl}
                              sizeClass="h-5 w-5 text-[9px]"
                              radiusClass="rounded-full"
                            />
                            <span>{comment.authorLogin}</span>
                          </span>
                          <span className="font-mono text-[10.5px] text-sf-muted sf-tabular">
                            {formatIsoRelative(comment.createdAt) ?? comment.createdAt}
                          </span>
                        </div>
                        <div className="mt-1.5">
                          <ImMarkdownContent
                            text={comment.body}
                            onOpenUrl={onOpenUrl}
                            onCopyCode={handleCopyCode}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}
            </>
          )}
        </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(drawerNode, document.body) : drawerNode;
});
