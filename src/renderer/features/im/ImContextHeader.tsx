import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactElement,
} from 'react';
import type {
  LocalImBackend,
  LocalImChat,
  LocalImEffort,
  LocalImSessionRuntime,
  LocalImTopic,
  LocalImTopicLink,
} from '../../../shared/local-im-types';
import { CosmicIcon, SpacefoldButton, StatusPill } from '../../components/ui';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import { ImAvatar } from './ImAvatar';
import { ImChatHeaderActions } from './ImChatHeaderActions';
import { getTopicBadgeMeta, IM_BACKEND_LABELS, IM_EFFORT_LABELS } from './im-ui-utils';

export interface ImContextHeaderProps {
  readonly chat: LocalImChat;
  readonly topic: LocalImTopic | null;
  readonly session: LocalImSessionRuntime | null;
  readonly actionBusy: boolean;
  readonly stopBusy?: boolean;
  readonly onSelectModel: (backend: LocalImBackend, model?: string, switchBackend?: boolean) => void;
  readonly onSelectEffort: (backend: LocalImBackend, effort: LocalImEffort) => void;
  readonly onSetWorkspace: (workspacePath: string) => void;
  readonly onStopRun: (chatId: string, topicId: string | null) => void;
  readonly onTogglePin: () => void;
  readonly onToggleMute: () => void;
  readonly onOpenSearch: () => void;
  readonly onOpenUrl?: (url: string) => void;
  readonly onToggleArchiveTopic?: () => void;
}

function compactWorkspacePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '未设置工作区';
  const parts = trimmed.split('/').filter(Boolean);
  if (parts.length <= 2) return trimmed;
  return `…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/**
 * Computes a horizontal `left` offset + clamped `width` relative to the trigger container
 * so popovers NEVER clip past the left `<main>` boundary OR the right viewport edge.
 */
function computePopoverHorizontalStyle(
  triggerContainer: HTMLElement | null,
  preferredWidth: number,
): CSSProperties {
  if (!triggerContainer) {
    return { left: 0, width: `${preferredWidth}px` };
  }
  const triggerRect = triggerContainer.getBoundingClientRect();
  const mainEl = triggerContainer.closest('main');
  const mainRect = mainEl?.getBoundingClientRect();
  const boundsLeft = mainRect && mainRect.width > 0 ? mainRect.left : 0;
  const boundsRight =
    mainRect && mainRect.width > 0
      ? mainRect.right
      : typeof window !== 'undefined'
        ? window.innerWidth
        : 0;

  if (boundsRight <= boundsLeft) {
    return { left: 0, width: `${preferredWidth}px` };
  }

  const padding = 12;
  const availableWidth = Math.max(220, Math.floor(boundsRight - boundsLeft - padding * 2));
  const effectiveWidth = Math.min(preferredWidth, availableWidth);
  const minViewportLeft = boundsLeft + padding;
  const maxViewportLeft = Math.max(minViewportLeft, boundsRight - padding - effectiveWidth);
  const clampedViewportLeft = Math.min(
    Math.max(triggerRect.left, minViewportLeft),
    maxViewportLeft,
  );
  const offsetLeft = Math.round(clampedViewportLeft - triggerRect.left);

  return {
    left: `${offsetLeft}px`,
    width: `${effectiveWidth}px`,
  };
}

export const ImContextHeader = memo(function ImContextHeader({
  chat,
  topic,
  session,
  actionBusy,
  stopBusy = false,
  onSelectModel,
  onSelectEffort,
  onSetWorkspace,
  onStopRun,
  onTogglePin,
  onToggleMute,
  onOpenSearch,
  onOpenUrl,
  onToggleArchiveTopic,
}: ImContextHeaderProps): ReactElement {
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [workspacePopoverOpen, setWorkspacePopoverOpen] = useState(false);
  const [modelPopoverStyle, setModelPopoverStyle] = useState<CSSProperties>({
    left: 0,
    width: '340px',
  });
  const [workspacePopoverStyle, setWorkspacePopoverStyle] = useState<CSSProperties>({
    left: 0,
    width: '320px',
  });
  const [customWorkspace, setCustomWorkspace] = useState('');
  const [selectedBackendTab, setSelectedBackendTab] = useState<LocalImBackend | null>(null);

  const modelPopoverRef = useRef<HTMLDivElement | null>(null);
  const workspacePopoverRef = useRef<HTMLDivElement | null>(null);

  const updatePopoverPositions = useCallback((): void => {
    if (modelPopoverRef.current) {
      setModelPopoverStyle(computePopoverHorizontalStyle(modelPopoverRef.current, 340));
    }
    if (workspacePopoverRef.current) {
      setWorkspacePopoverStyle(computePopoverHorizontalStyle(workspacePopoverRef.current, 320));
    }
  }, []);

  useLayoutEffect(() => {
    if (!modelPopoverOpen && !workspacePopoverOpen) return;
    updatePopoverPositions();
  }, [modelPopoverOpen, workspacePopoverOpen, updatePopoverPositions]);

  useEffect(() => {
    if (!modelPopoverOpen && !workspacePopoverOpen) return;
    window.addEventListener('resize', updatePopoverPositions);
    const anchorEl = modelPopoverRef.current ?? workspacePopoverRef.current;
    const mainEl = anchorEl?.closest('main') ?? null;
    let observer: ResizeObserver | null = null;
    if (mainEl && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(updatePopoverPositions);
      observer.observe(mainEl);
    }
    return () => {
      window.removeEventListener('resize', updatePopoverPositions);
      observer?.disconnect();
    };
  }, [modelPopoverOpen, workspacePopoverOpen, updatePopoverPositions]);

  const closeModelPopover = useCallback((): void => {
    setModelPopoverOpen(false);
    setSelectedBackendTab(null);
  }, []);

  const closeWorkspacePopover = useCallback((): void => {
    setWorkspacePopoverOpen(false);
  }, []);

  useDismissableLayer({
    open: modelPopoverOpen,
    containerRef: modelPopoverRef,
    onDismiss: closeModelPopover,
  });

  useDismissableLayer({
    open: workspacePopoverOpen,
    containerRef: workspacePopoverRef,
    onDismiss: closeWorkspacePopover,
  });

  const activeBackend: LocalImBackend =
    session?.backend ?? chat.defaultBackend ?? 'antigravity';
  const popoverBackend: LocalImBackend = selectedBackendTab ?? activeBackend;
  const activeModel = session?.model ?? chat.defaultModel ?? '默认模型';
  const activeEffort: LocalImEffort | null =
    session?.effort ?? chat.defaultEffort ?? null;
  const workspacePath = session?.workspacePath ?? chat.workspacePath ?? '';
  const personaKey = session?.personaKey ?? chat.personaKey ?? null;
  const isRunning =
    topic ? topic.isRunning || session?.status === 'running' : chat.isRunning || session?.status === 'running';
  const awaitingApproval =
    session?.approvalState === 'awaiting_approval' ||
    session?.status === 'awaiting_approval' ||
    (topic ? topic.hasPendingApproval : chat.hasPendingApproval);

  const availableBackends: readonly LocalImBackend[] =
    session?.availableBackends && session.availableBackends.length > 0
      ? session.availableBackends
      : ['antigravity', 'codex'];
  const modelsForPopover = session?.availableModels[popoverBackend] ?? [];
  const effortsForPopover = session?.availableEfforts[popoverBackend] ?? [
    'low',
    'medium',
    'high',
    'xhigh',
  ];

  const activeModelLabel =
    (session?.availableModels[activeBackend] ?? []).find((m) => m.slug === activeModel)
      ?.shortLabel ??
    (session?.availableModels[activeBackend] ?? []).find((m) => m.slug === activeModel)?.label ??
    activeModel;

  const topicBadgeMeta = topic ? getTopicBadgeMeta(topic.badgeState) : null;
  const topicLinks = useMemo<readonly LocalImTopicLink[]>(() => {
    if (!topic?.meta) return [];
    const list: LocalImTopicLink[] = [];
    const seen = new Set<string>();
    if (topic.meta.links) {
      for (const link of topic.meta.links) {
        if (link.url && !seen.has(link.url)) {
          seen.add(link.url);
          list.push(link);
        }
      }
    }
    if (topic.meta.prUrl && !seen.has(topic.meta.prUrl)) {
      seen.add(topic.meta.prUrl);
      list.unshift({
        label: topic.meta.prNumber ? `PR #${topic.meta.prNumber}` : '打开 PR',
        url: topic.meta.prUrl,
      });
    }
    return list;
  }, [topic?.meta]);

  const handleWorkspaceSubmit = useCallback(
    (e: FormEvent<HTMLFormElement>): void => {
      e.preventDefault();
      const trimmed = customWorkspace.trim();
      if (!trimmed) return;
      onSetWorkspace(trimmed);
      setCustomWorkspace('');
      setWorkspacePopoverOpen(false);
    },
    [customWorkspace, onSetWorkspace],
  );

  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--sf-border)] bg-[var(--sf-hud-sheet)] px-5 py-2.5">
      {/* Left: Chat/Topic Title & Live Status */}
      <div className="flex min-w-0 items-center gap-3">
        <ImAvatar
          chat={chat}
          topic={topic}
          size="sm"
          isRunning={isRunning}
          hasPendingApproval={awaitingApproval}
        />
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-sf-text">
              {topic ? topic.title : chat.title}
            </h2>
            {topic ? (
              <span
                title={chat.title}
                className="max-w-[120px] shrink-0 truncate rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 text-[10px] text-sf-muted"
              >
                {chat.title}
              </span>
            ) : null}
            {personaKey ? (
              <span
                title={`Persona: ${personaKey}`}
                className="inline-flex max-w-[120px] shrink-0 items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium text-sf-muted"
              >
                <CosmicIcon glyph="sparkle" size={10} className="shrink-0" />
                <span className="truncate">{personaKey}</span>
              </span>
            ) : null}
          </div>
          {topic?.meta?.subtitle ? (
            <p className="truncate text-[11px] text-sf-muted">{topic.meta.subtitle}</p>
          ) : chat.subtitle && !topic ? (
            <p className="truncate text-[11px] text-sf-muted">{chat.subtitle}</p>
          ) : null}
        </div>

        {/* Live running / approval / topic badgeState / archive controls */}
        {awaitingApproval ? (
          <StatusPill tone="amber" indicator="pulse" size="sm">
            等待写入审批
          </StatusPill>
        ) : isRunning ? (
          <div className="flex items-center gap-1.5">
            <StatusPill tone="emerald" indicator="orb" size="sm">
              运行中
            </StatusPill>
            <SpacefoldButton
              variant="danger"
              size="xs"
              disabled={stopBusy}
              onClick={() => onStopRun(chat.id, topic?.id ?? null)}
              title="停止当前执行"
            >
              <span aria-hidden="true" className="inline-block h-2 w-2 rounded-[1.5px] bg-current" />
              <span>停止</span>
            </SpacefoldButton>
          </div>
        ) : topicBadgeMeta ? (
          <StatusPill tone={topicBadgeMeta.tone} indicator={topicBadgeMeta.indicator} size="sm">
            {topicBadgeMeta.label}
          </StatusPill>
        ) : topic?.status === 'closed' ? (
          <StatusPill tone="neutral" indicator="dot" size="sm">
            已归档
          </StatusPill>
        ) : null}

        {/* Topic External Links (e.g. 打开 PR) & Quick Archive / Reopen */}
        {topic && topicLinks.length > 0 && onOpenUrl ? (
          <div className="flex flex-wrap items-center gap-1">
            {topicLinks.slice(0, 2).map((link, idx) => (
              <button
                key={`${link.url}-${idx}`}
                type="button"
                onClick={() => onOpenUrl(link.url)}
                className="inline-flex h-6 items-center gap-1 rounded-full border border-[var(--sf-border)] bg-sf-recessed px-2 text-[10.5px] font-medium text-sf-text transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft"
              >
                <span className="truncate max-w-[120px]">{link.label}</span>
                <span aria-hidden="true" className="text-sf-muted">
                  ↗
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {topic && onToggleArchiveTopic ? (
          topic.status === 'closed' ? (
            <SpacefoldButton
              variant="secondary"
              size="xs"
              disabled={actionBusy}
              onClick={onToggleArchiveTopic}
              title="重新打开专题以继续对话"
            >
              重新打开
            </SpacefoldButton>
          ) : (
            <SpacefoldButton
              variant="ghost"
              size="xs"
              disabled={actionBusy}
              onClick={onToggleArchiveTopic}
              title="归档当前专题"
            >
              归档
            </SpacefoldButton>
          )
        ) : null}
      </div>

      {/* Right: Live Session Context Pill (Backend · Model · Effort) + Workspace + Quick Actions */}
      <div className="flex flex-wrap items-center gap-1.5">
        {/* Context Pill Popover */}
        <div ref={modelPopoverRef} className="relative">
          <button
            type="button"
            disabled={actionBusy}
            aria-expanded={modelPopoverOpen}
            aria-haspopup="dialog"
            onClick={() => {
              const next = !modelPopoverOpen;
              setWorkspacePopoverOpen(false);
              if (next) {
                setModelPopoverStyle(computePopoverHorizontalStyle(modelPopoverRef.current, 340));
              }
              setModelPopoverOpen(next);
            }}
            title="点击切换执行后端、模型与思考深度"
            className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--sf-border)] bg-sf-recessed px-2.5 text-[11px] font-medium text-sf-text transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft disabled:opacity-50"
          >
            <CosmicIcon
              glyph={activeBackend === 'antigravity' ? 'antigravity' : 'cosmicTerminal'}
              size={12}
              className="shrink-0 text-sf-muted"
            />
            <span className="truncate max-w-[160px]">
              {IM_BACKEND_LABELS[activeBackend]} · {activeModelLabel}
              {activeEffort ? ` · ${IM_EFFORT_LABELS[activeEffort] ?? activeEffort}` : ''}
            </span>
            <svg
              width="10"
              height="10"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`shrink-0 text-sf-muted transition-transform duration-150 ${modelPopoverOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            >
              <path d="M4 6l4 4 4-4" />
            </svg>
          </button>

          {modelPopoverOpen ? (
            <div
              role="dialog"
              aria-label="切换后端、模型与思考深度"
              style={modelPopoverStyle}
              className="sf-popover absolute top-full z-30 mt-2 max-w-[calc(100vw-32px)] rounded-2xl border border-[var(--sf-border-strong)] p-3 shadow-sf-glass space-y-3"
            >
              {/* Backend Switcher */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[10.5px] font-medium text-sf-muted">执行后端</p>
                  {popoverBackend !== activeBackend ? (
                    <button
                      type="button"
                      onClick={() => {
                        onSelectModel(popoverBackend, undefined, true);
                        closeModelPopover();
                      }}
                      className="text-[10.5px] font-medium text-sf-text underline decoration-sf-muted/60 underline-offset-2 hover:decoration-sf-text"
                    >
                      切换到 {IM_BACKEND_LABELS[popoverBackend]}
                    </button>
                  ) : null}
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {availableBackends.map((b) => {
                    const selected = popoverBackend === b;
                    const isCurrent = activeBackend === b;
                    return (
                      <button
                        key={b}
                        type="button"
                        onClick={() => {
                          setSelectedBackendTab(b);
                        }}
                        className={`flex items-center justify-between rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                          selected
                            ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                            : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                        }`}
                      >
                        <span className="flex items-center gap-1.5">
                          <CosmicIcon
                            glyph={b === 'antigravity' ? 'antigravity' : 'cosmicTerminal'}
                            size={13}
                          />
                          <span>{IM_BACKEND_LABELS[b]}</span>
                        </span>
                        {isCurrent ? (
                          <span className="h-1.5 w-1.5 rounded-full bg-sf-emerald" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Model List */}
              {modelsForPopover.length > 0 ? (
                <div className="space-y-1.5">
                  <p className="text-[10.5px] font-medium text-sf-muted">模型</p>
                  <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
                    {modelsForPopover.map((opt) => {
                      const isSelected =
                        popoverBackend === activeBackend && activeModel === opt.slug;
                      return (
                        <button
                          key={opt.slug}
                          type="button"
                          onClick={() => {
                            onSelectModel(
                              popoverBackend,
                              opt.slug,
                              popoverBackend !== activeBackend,
                            );
                            closeModelPopover();
                          }}
                          className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-1.5 text-left text-xs transition-colors ${
                            isSelected
                              ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft font-semibold text-sf-text'
                              : 'border-transparent bg-sf-recessed text-sf-text/85 hover:border-[var(--sf-border)] hover:bg-sf-accent-soft'
                          }`}
                        >
                          <span className="truncate">{opt.label}</span>
                          {isSelected ? (
                            <CosmicIcon glyph="checkMark" size={13} className="shrink-0 text-sf-text" />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Effort Pills */}
              <div className="space-y-1.5">
                <p className="text-[10.5px] font-medium text-sf-muted">思考深度 (Effort)</p>
                <div className="flex flex-wrap gap-1.5">
                  {effortsForPopover.map((eff) => {
                    const isSelected =
                      popoverBackend === activeBackend && activeEffort === eff;
                    return (
                      <button
                        key={eff}
                        type="button"
                        onClick={() => {
                          onSelectEffort(popoverBackend, eff);
                          closeModelPopover();
                        }}
                        className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          isSelected
                            ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                            : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                        }`}
                      >
                        {IM_EFFORT_LABELS[eff] ?? eff}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* Workspace Path Badge + Switcher */}
        <div ref={workspacePopoverRef} className="relative">
          <button
            type="button"
            disabled={actionBusy}
            aria-expanded={workspacePopoverOpen}
            aria-haspopup="dialog"
            title={workspacePath ? `工作区：${workspacePath}（点击切换）` : '设置工作区目录'}
            onClick={() => {
              const next = !workspacePopoverOpen;
              setModelPopoverOpen(false);
              if (next) {
                setWorkspacePopoverStyle(
                  computePopoverHorizontalStyle(workspacePopoverRef.current, 320),
                );
              }
              setWorkspacePopoverOpen(next);
            }}
            className="inline-flex h-7 max-w-[180px] items-center gap-1 rounded-full border border-[var(--sf-border)] bg-sf-recessed px-2.5 font-mono text-[10.5px] text-sf-muted transition hover:border-[var(--sf-border-strong)] hover:text-sf-text disabled:opacity-50"
          >
            <CosmicIcon glyph="stellarVault" size={11} className="shrink-0" />
            <span className="truncate">{compactWorkspacePath(workspacePath)}</span>
            <svg
              width="10"
              height="10"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`shrink-0 text-sf-muted transition-transform duration-150 ${workspacePopoverOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            >
              <path d="M4 6l4 4 4-4" />
            </svg>
          </button>

          {workspacePopoverOpen ? (
            <div
              role="dialog"
              aria-label="切换工作区路径"
              style={workspacePopoverStyle}
              className="sf-popover absolute top-full z-30 mt-2 max-w-[calc(100vw-32px)] rounded-2xl border border-[var(--sf-border-strong)] p-3 shadow-sf-glass space-y-2.5"
            >
              <p className="text-[11px] font-semibold text-sf-text">切换会话工作区</p>
              {workspacePath ? (
                <p className="break-all rounded-lg bg-sf-recessed px-2 py-1.5 font-mono text-[10.5px] text-sf-muted">
                  当前：{workspacePath}
                </p>
              ) : null}
              {session?.cdAllowedRoots && session.cdAllowedRoots.length > 0 ? (
                <div className="space-y-1">
                  <p className="text-[10px] text-sf-muted">允许的根目录</p>
                  <div className="max-h-32 space-y-1 overflow-y-auto">
                    {session.cdAllowedRoots.map((root) => (
                      <button
                        key={root}
                        type="button"
                        onClick={() => {
                          onSetWorkspace(root);
                          setWorkspacePopoverOpen(false);
                        }}
                        className="flex w-full items-center gap-1.5 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-1.5 text-left font-mono text-[11px] text-sf-text transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft"
                      >
                        <CosmicIcon glyph="stellarVault" size={11} className="shrink-0 text-sf-muted" />
                        <span className="truncate">{root}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              <form onSubmit={handleWorkspaceSubmit} className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={customWorkspace}
                  onChange={(e) => setCustomWorkspace(e.target.value)}
                  placeholder="输入目标路径…"
                  className="sf-input h-8 flex-1 rounded-lg px-2.5 font-mono text-[11px]"
                />
                <SpacefoldButton variant="primary" size="xs" type="submit">
                  切换
                </SpacefoldButton>
              </form>
            </div>
          ) : null}
        </div>

        {/* Utility Icons */}
        <SpacefoldButton
          variant="ghost"
          size="xs"
          icon="search"
          aria-label="在会话中搜索"
          title="搜索消息 (⌘F)"
          onClick={onOpenSearch}
        />
        <ImChatHeaderActions
          chat={chat}
          entityLabel="会话"
          onToggleMute={onToggleMute}
          onTogglePin={onTogglePin}
        />
      </div>
    </header>
  );
});
