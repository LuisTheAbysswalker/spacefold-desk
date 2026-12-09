import { memo, useState, type ReactElement } from 'react';
import type {
  DeskPreferences,
  SpacefoldDeskApi,
  TailscalePeer,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldModal,
  SpacefoldOrb,
  SpacefoldProgressBar,
  StatusPill,
} from '../../components/ui';
import { getPeerDisplayName, resolveDeviceGlyph } from '../../lib/bridge';
import { assertNever } from '../../lib/exhaustive';
import { useLocalStorageFlag } from '../../lib/useLocalStorageFlag';
import {
  XtermPane,
  type SshTabSession,
  type SshTabState,
} from './XtermPane';

const SSH_RAIL_COLLAPSED_STORAGE_KEY = 'spacefold-desk:ssh-rail-collapsed';

export interface TerminalWorkspaceProps {
  readonly api: SpacefoldDeskApi;
  readonly sessions: readonly SshTabSession[];
  readonly activeSessionId: string | null;
  readonly onlinePeers: readonly TailscalePeer[];
  readonly preferences: DeskPreferences;
  readonly isViewVisible: boolean;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onOpenPeerSsh: (peer: TailscalePeer) => void;
  readonly onReconnectSession: (sessionId: string) => void;
  readonly onCloseSession: (sessionId: string) => Promise<void>;
  readonly onSessionStateChange: (sessionId: string, nextState: SshTabState) => void;
  readonly onChangeFontSize: (nextSize: number) => Promise<void>;
  readonly onGoToDevices: () => void;
}

function renderTabStatusIndicator(state: SshTabState): ReactElement {
  switch (state.status) {
    case 'connecting':
      return <SpacefoldOrb size={14} tone="amber" />;
    case 'connected':
      return <span className="h-2 w-2 shrink-0 rounded-full bg-sf-emerald" />;
    case 'exited':
      return <span className="h-2 w-2 shrink-0 rounded-full bg-sf-muted" />;
    case 'error':
      return <span className="h-2 w-2 shrink-0 rounded-full bg-sf-crimson" />;
    default:
      return assertNever(state, 'Unhandled SshTabState');
  }
}

function sessionStatusMeta(state: SshTabState): {
  readonly label: string;
  readonly tone: 'emerald' | 'amber' | 'crimson' | 'neutral';
} {
  switch (state.status) {
    case 'connected':
      return { label: '在线', tone: 'emerald' };
    case 'connecting':
      return { label: '连接中', tone: 'amber' };
    case 'error':
      return { label: '异常', tone: 'crimson' };
    case 'exited':
      return { label: '已断开', tone: 'neutral' };
    default:
      return assertNever(state, 'Unhandled SshTabState');
  }
}

function renderStatusBanner(
  session: SshTabSession,
  onReconnect: () => void,
  onClose: () => void,
): ReactElement | null {
  switch (session.state.status) {
    case 'connecting':
    case 'connected':
      return null;
    case 'exited': {
      const exitDetail =
        session.state.code !== null
          ? `退出码 ${session.state.code}${session.state.reason ? ` · ${session.state.reason}` : ''}`
          : session.state.reason ?? '远端连接已关闭';
      return (
        <div
          role="status"
          className="flex items-center justify-between gap-3 border-b border-sf-amber/30 bg-[var(--sf-amber-soft)] px-4 py-2 text-xs text-sf-amber"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span className="truncate">
              SSH 会话已断开（{session.peerName} · {exitDetail}）
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <SpacefoldButton variant="primary" size="xs" icon="orbitalSync" onClick={onReconnect}>
              重新连接
            </SpacefoldButton>
            <SpacefoldButton variant="ghost" size="xs" onClick={onClose}>
              关闭标签
            </SpacefoldButton>
          </div>
        </div>
      );
    }
    case 'error':
      return (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 border-b border-sf-crimson/35 bg-[var(--sf-crimson-soft)] px-4 py-2 text-xs text-sf-crimson"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span className="truncate">SSH 连接异常：{session.state.message}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <SpacefoldButton variant="primary" size="xs" icon="orbitalSync" onClick={onReconnect}>
              重试连接
            </SpacefoldButton>
            <SpacefoldButton variant="ghost" size="xs" onClick={onClose}>
              关闭标签
            </SpacefoldButton>
          </div>
        </div>
      );
    default:
      return assertNever(session.state, 'Unhandled SshTabState');
  }
}

function isLiveSshSession(session: SshTabSession): boolean {
  return session.state.status === 'connected' || session.state.status === 'connecting';
}

function formatSessionLabel(session: SshTabSession): string {
  return session.username ? `${session.username}@${session.peerName}` : session.peerName;
}

function formatOsBadge(os: string): string {
  const clean = os.trim();
  if (!clean) {
    return 'Node';
  }
  if (/darwin|macos/i.test(clean)) {
    return 'macOS';
  }
  if (/linux/i.test(clean)) {
    return 'Linux';
  }
  if (/win/i.test(clean)) {
    return 'Windows';
  }
  return clean;
}

export const TerminalWorkspace = memo(function TerminalWorkspace({
  api,
  sessions,
  activeSessionId,
  onlinePeers,
  preferences,
  isViewVisible,
  onSelectSession,
  onOpenPeerSsh,
  onReconnectSession,
  onCloseSession,
  onSessionStateChange,
  onChangeFontSize,
  onGoToDevices,
}: TerminalWorkspaceProps): ReactElement {
  const [railCollapsed, setRailCollapsed] = useLocalStorageFlag(
    SSH_RAIL_COLLAPSED_STORAGE_KEY,
    false,
  );
  const [pendingAction, setPendingAction] = useState<{
    readonly kind: 'reconnect' | 'close';
    readonly sessionId: string;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState<boolean>(false);

  const activeSession =
    sessions.find((item) => item.sessionId === activeSessionId) ?? sessions[0] ?? null;

  const pendingSession =
    pendingAction !== null
      ? sessions.find((item) => item.sessionId === pendingAction.sessionId) ?? null
      : null;

  const fontSize = preferences.sshFontSize;
  const liveSessionCount = sessions.filter(isLiveSshSession).length;

  const requestReconnect = (session: SshTabSession): void => {
    if (isLiveSshSession(session)) {
      setPendingAction({ kind: 'reconnect', sessionId: session.sessionId });
      return;
    }
    onReconnectSession(session.sessionId);
  };

  const requestClose = (session: SshTabSession): void => {
    if (isLiveSshSession(session)) {
      setPendingAction({ kind: 'close', sessionId: session.sessionId });
      return;
    }
    void onCloseSession(session.sessionId);
  };

  const handleConfirmPendingAction = async (): Promise<void> => {
    if (!pendingAction || !pendingSession || confirmBusy) {
      setPendingAction(null);
      return;
    }
    if (pendingAction.kind === 'reconnect') {
      const targetId = pendingSession.sessionId;
      setPendingAction(null);
      onReconnectSession(targetId);
      return;
    }
    setConfirmBusy(true);
    try {
      await onCloseSession(pendingSession.sessionId);
    } finally {
      setConfirmBusy(false);
      setPendingAction(null);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Unified Top Command Bar — aligned with SlackInboxTopBar */}
      <div className="relative flex flex-wrap items-center justify-between gap-3 border-b border-[var(--sf-border-subtle)] bg-[var(--sf-topbar)] px-5 py-2.5 backdrop-blur-md">
        <SpacefoldProgressBar
          active={activeSession?.state.status === 'connecting'}
          tone="amber"
          className="absolute inset-x-0 bottom-0 rounded-none"
        />

        <div className="flex flex-1 items-center gap-1.5 overflow-x-auto min-w-0">
          <button
            type="button"
            aria-label={railCollapsed ? '展开 SSH 节点栏' : '折叠 SSH 节点栏'}
            aria-pressed={!railCollapsed}
            title={railCollapsed ? '展开左侧会话与在线节点栏' : '折叠左侧栏以获得更宽终端视口'}
            onClick={() => setRailCollapsed((prev) => !prev)}
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition ${
              !railCollapsed
                ? 'border-[var(--sf-border)] bg-sf-accent-soft text-sf-text'
                : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
            }`}
          >
            <CosmicIcon glyph="sidebarToggle" size={14} />
          </button>

          <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-[var(--sf-border-subtle)]" />

          {sessions.length > 0 ? (
            <div
              role="tablist"
              aria-label="SSH 终端会话标签"
              className="flex items-center gap-1 overflow-x-auto min-w-0"
            >
              {sessions.map((session) => {
                const selected = activeSession?.sessionId === session.sessionId;
                const label = formatSessionLabel(session);
                return (
                  <div
                    key={session.sessionId}
                    role="presentation"
                    className={`group flex items-center gap-1 rounded-lg border pr-1 text-xs font-medium transition-all duration-150 shrink-0 ${
                      selected
                        ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                        : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                    }`}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => onSelectSession(session.sessionId)}
                      className="flex items-center gap-1.5 min-w-0 py-1.5 pl-2.5 pr-1 text-left"
                    >
                      {renderTabStatusIndicator(session.state)}
                      <span className="max-w-[160px] truncate">{label}</span>
                      <span className="hidden lg:inline font-mono text-[10px] font-normal text-sf-muted sf-tabular">
                        {session.peerIp}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => requestClose(session)}
                      aria-label={`关闭终端 ${label}`}
                      className="rounded p-0.5 text-sf-muted opacity-70 transition hover:bg-sf-surface hover:text-sf-text hover:opacity-100"
                    >
                      <CosmicIcon glyph="closeX" size={11} />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--sf-border-strong)] bg-sf-accent-soft px-2.5 py-1.5 text-xs font-medium text-sf-text">
                <span>活跃会话</span>
                <span className="rounded-full bg-sf-recessed px-1.5 py-0.5 text-[10px] leading-none text-sf-muted sf-tabular">
                  0
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-sf-muted">
                <span>在线节点</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none sf-tabular ${
                    onlinePeers.length > 0
                      ? 'bg-[var(--sf-emerald-soft)] font-semibold text-sf-emerald'
                      : 'bg-sf-recessed text-sf-muted'
                  }`}
                >
                  {onlinePeers.length}
                </span>
              </span>
            </div>
          )}
        </div>

        {/* Right Controls: Font Size Segmented Pill + Active Session Controls + Devices Jump */}
        <div className="flex items-center gap-2 shrink-0">
          <div
            role="group"
            aria-label="终端字号调节"
            className="inline-flex h-7 items-center divide-x divide-[var(--sf-border-subtle)] overflow-hidden rounded-lg border border-[var(--sf-border)] bg-sf-recessed"
          >
            <button
              type="button"
              aria-label="缩小终端字号"
              disabled={fontSize <= 10}
              onClick={() => void onChangeFontSize(Math.max(10, fontSize - 1))}
              className="inline-flex h-full items-center justify-center px-2 text-[11px] font-medium text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-text disabled:cursor-not-allowed disabled:opacity-40"
            >
              A-
            </button>
            <span className="inline-flex h-full items-center px-2 font-mono text-[11px] text-sf-text sf-tabular">
              {fontSize}px
            </span>
            <button
              type="button"
              aria-label="放大终端字号"
              disabled={fontSize >= 24}
              onClick={() => void onChangeFontSize(Math.min(24, fontSize + 1))}
              className="inline-flex h-full items-center justify-center px-2 text-[11px] font-medium text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-text disabled:cursor-not-allowed disabled:opacity-40"
            >
              A+
            </button>
          </div>

          {activeSession ? (
            <div
              role="group"
              aria-label="当前会话控制"
              className="inline-flex h-7 items-center divide-x divide-[var(--sf-border-subtle)] overflow-hidden rounded-lg border border-[var(--sf-border)] bg-sf-recessed"
            >
              <button
                type="button"
                onClick={() => requestReconnect(activeSession)}
                className="inline-flex h-full items-center gap-1 px-2.5 text-[11.5px] font-medium text-sf-text transition hover:bg-sf-accent-soft"
              >
                <CosmicIcon glyph="orbitalSync" size={12} />
                <span>重连</span>
              </button>
              <button
                type="button"
                onClick={() => requestClose(activeSession)}
                className="inline-flex h-full items-center gap-1 px-2.5 text-[11.5px] font-medium text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-crimson"
              >
                <CosmicIcon glyph="closeX" size={12} />
                <span>断开</span>
              </button>
            </div>
          ) : null}

          <SpacefoldButton
            variant="secondary"
            size="xs"
            icon="wormholeLink"
            onClick={onGoToDevices}
          >
            设备星图
          </SpacefoldButton>
        </div>
      </div>

      {/* Main Full-Bleed Split Workspace — 1:1 structural match with SlackInboxView */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {!railCollapsed ? (
          <aside
            aria-label="SSH 会话与在线节点"
            className="flex w-[304px] lg:w-[324px] shrink-0 flex-col border-r border-[var(--sf-border-subtle)] bg-[var(--sf-sidebar)] backdrop-blur-md"
          >
            {/* Engine Identity Header — mirrors SlackTodoSidebar profile strip */}
            <div className="border-b border-[var(--sf-border-subtle)] px-3 py-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--sf-border)] bg-sf-recessed text-sf-text">
                  <CosmicIcon glyph="cosmicTerminal" size={16} />
                  {onlinePeers.length > 0 ? (
                    <span
                      aria-hidden="true"
                      className="absolute -bottom-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-sf-bg"
                    >
                      <span className="absolute inline-flex h-2 w-2 animate-ping motion-reduce:animate-none rounded-full bg-sf-emerald opacity-60" />
                      <span className="relative inline-flex h-2 w-2 rounded-full bg-sf-emerald" />
                    </span>
                  ) : null}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="truncate text-xs font-semibold text-sf-text">内嵌 PTY 引擎</span>
                    <span
                      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ${
                        onlinePeers.length > 0
                          ? 'bg-[var(--sf-emerald-soft)] text-sf-emerald'
                          : 'bg-sf-recessed text-sf-muted'
                      }`}
                    >
                      {onlinePeers.length > 0 ? '就绪' : '待连接'}
                    </span>
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-sf-muted">
                    自动复用 ~/.ssh/config · ssh-agent
                  </p>
                </div>
              </div>

              <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--sf-border-subtle)] pt-2">
                <span className="truncate text-[11px] text-sf-muted sf-tabular">
                  {liveSessionCount > 0
                    ? `${liveSessionCount} 个活跃会话 · ${onlinePeers.length} 台在线`
                    : `${onlinePeers.length} 台在线节点可直连`}
                </span>
                <button
                  type="button"
                  onClick={onGoToDevices}
                  className="shrink-0 text-[11px] text-sf-muted transition hover:text-sf-text"
                >
                  全部节点 →
                </button>
              </div>
            </div>

            {/* Scrollable Active Sessions + Quick-Connect Online Nodes */}
            <div className="flex-1 overflow-y-auto p-2.5 space-y-4">
              {sessions.length > 0 ? (
                <section aria-label="活跃终端会话" className="space-y-1.5">
                  <div className="flex items-center justify-between px-1.5">
                    <span className="text-[11px] font-medium text-sf-muted">活跃会话</span>
                    <span className="rounded-full bg-sf-recessed px-1.5 py-0.5 text-[10px] leading-none text-sf-muted sf-tabular">
                      {sessions.length}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {sessions.map((session) => {
                      const selected = activeSession?.sessionId === session.sessionId;
                      const label = formatSessionLabel(session);
                      const statusMeta = sessionStatusMeta(session.state);
                      return (
                        <button
                          key={session.sessionId}
                          type="button"
                          onClick={() => onSelectSession(session.sessionId)}
                          className={`w-full rounded-xl border p-2.5 text-left transition-all duration-150 ${
                            selected
                              ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                              : 'border-transparent bg-sf-recessed hover:border-[var(--sf-border)] hover:bg-sf-accent-soft'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              {renderTabStatusIndicator(session.state)}
                              <span className="truncate text-xs font-semibold text-sf-text">
                                {label}
                              </span>
                            </div>
                            <StatusPill tone={statusMeta.tone} indicator="none">
                              {statusMeta.label}
                            </StatusPill>
                          </div>
                          <p className="mt-1 truncate font-mono text-[10.5px] text-sf-muted sf-tabular">
                            {session.peerIp}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              <section aria-label="在线节点快速连接" className="space-y-1.5">
                <div className="flex items-center justify-between px-1.5">
                  <span className="text-[11px] font-medium text-sf-muted">在线节点</span>
                  <span className="rounded-full bg-sf-recessed px-1.5 py-0.5 text-[10px] leading-none text-sf-muted sf-tabular">
                    {onlinePeers.length}
                  </span>
                </div>

                {onlinePeers.length > 0 ? (
                  <div className="space-y-1.5">
                    {onlinePeers.map((peer) => {
                      const peerCfg = preferences.peerConfigs[peer.ip];
                      const display = getPeerDisplayName(peer, peerCfg?.alias);
                      const sshUser = peerCfg?.sshUser?.trim();
                      const openCount = sessions.filter((s) => s.peerIp === peer.ip).length;
                      return (
                        <button
                          key={peer.id || peer.ip}
                          type="button"
                          onClick={() => onOpenPeerSsh(peer)}
                          title={`开启到 ${display.primary} (${peer.ip}) 的新 SSH 终端`}
                          className="group flex w-full items-center gap-2.5 rounded-xl border border-transparent bg-sf-recessed p-2.5 text-left transition-all duration-150 hover:border-[var(--sf-border)] hover:bg-sf-accent-soft"
                        >
                          <div className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--sf-border-subtle)] bg-sf-surface text-sf-text/85">
                            <CosmicIcon glyph={resolveDeviceGlyph(peer.os)} size={15} />
                            <span
                              aria-hidden="true"
                              className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full bg-sf-emerald ring-2 ring-[var(--sf-bg)]"
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="truncate text-xs font-semibold text-sf-text">
                                {display.primary}
                              </span>
                              <span className="shrink-0 rounded bg-sf-surface px-1.5 py-0.5 text-[10px] leading-none text-sf-muted">
                                {formatOsBadge(peer.os)}
                              </span>
                            </div>
                            <p className="mt-0.5 truncate font-mono text-[10.5px] text-sf-muted sf-tabular">
                              {sshUser ? `${sshUser}@${peer.ip}` : peer.ip}
                            </p>
                          </div>
                          <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--sf-border-subtle)] bg-sf-surface px-1.5 text-[10.5px] font-medium text-sf-muted transition group-hover:border-[var(--sf-border-strong)] group-hover:text-sf-text">
                            <CosmicIcon glyph="plus" size={11} />
                            <span>{openCount > 0 ? '新开' : '连接'}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center px-4 py-10 text-center select-none">
                    <div className="mb-2.5 flex h-8 w-8 items-center justify-center rounded-full border border-dashed border-[var(--sf-border)] text-sf-muted">
                      <CosmicIcon glyph="wormholeLink" size={13} />
                    </div>
                    <p className="text-xs font-medium text-sf-muted">暂无在线 Tailnet 节点</p>
                    <p className="mt-1 text-[11px] text-sf-muted">
                      连接 Tailnet 后在线主机将自动浮现
                    </p>
                  </div>
                )}
              </section>
            </div>
          </aside>
        ) : null}

        {/* Right Pane: Full-Bleed Workspace (Borderless Empty State or Live PTY Viewport) */}
        <main className="flex flex-1 min-h-0 flex-col overflow-hidden bg-sf-surface">
          {sessions.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 py-8 overflow-y-auto">
              <EmptyErrorState
                kind="empty"
                variant="bare"
                glyph="cosmicTerminal"
                title="尚无活跃 SSH 终端会话"
                description="从左侧选择在线节点一键连接，或点击下方主机立即开启内嵌 PTY 终端（自动复用 ~/.ssh/config 与 ssh-agent）。"
                actions={
                  onlinePeers.length > 0 ? (
                    <div className="flex flex-col items-center gap-3 w-full max-w-lg">
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        {onlinePeers.slice(0, 6).map((peer) => {
                          const display = getPeerDisplayName(
                            peer,
                            preferences.peerConfigs[peer.ip]?.alias,
                          );
                          return (
                            <SpacefoldButton
                              key={peer.id || peer.ip}
                              variant="secondary"
                              size="sm"
                              icon={resolveDeviceGlyph(peer.os)}
                              onClick={() => onOpenPeerSsh(peer)}
                            >
                              {display.primary} ({peer.ip})
                            </SpacefoldButton>
                          );
                        })}
                      </div>
                      <SpacefoldButton variant="ghost" size="xs" onClick={onGoToDevices}>
                        前往设备星图查看全部节点
                      </SpacefoldButton>
                    </div>
                  ) : (
                    <SpacefoldButton
                      variant="primary"
                      size="sm"
                      icon="wormholeLink"
                      onClick={onGoToDevices}
                    >
                      前往设备星图
                    </SpacefoldButton>
                  )
                }
              />
            </div>
          ) : (
            <>
              {/* Disconnect / error banner for active session */}
              {activeSession
                ? renderStatusBanner(
                    activeSession,
                    () => onReconnectSession(activeSession.sessionId),
                    () => void onCloseSession(activeSession.sessionId),
                  )
                : null}

              {/* Terminal viewport area (all tabs stay mounted to keep PTY buffers intact) */}
              <div className="relative flex-1 overflow-hidden bg-[#060609]">
                {sessions.map((session) => (
                  <XtermPane
                    key={`${session.sessionId}-${session.reconnectSeq}`}
                    api={api}
                    session={session}
                    fontSize={fontSize}
                    visible={isViewVisible && activeSession?.sessionId === session.sessionId}
                    onStateChange={onSessionStateChange}
                  />
                ))}
              </div>

              {/* Compact status footer */}
              {activeSession ? (
                <div className="flex items-center justify-between gap-3 border-t border-[var(--sf-border-subtle)] bg-[var(--sf-topbar)] px-4 py-1.5 text-[11px] text-sf-muted backdrop-blur-md">
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusPill
                      tone={
                        activeSession.state.status === 'connected'
                          ? 'emerald'
                          : activeSession.state.status === 'connecting'
                            ? 'amber'
                            : activeSession.state.status === 'error'
                              ? 'crimson'
                              : 'neutral'
                      }
                      indicator={activeSession.state.status === 'connecting' ? 'orb' : 'dot'}
                    >
                      {activeSession.state.status === 'connected'
                        ? 'PTY 已连接'
                        : activeSession.state.status === 'connecting'
                          ? '正在建立 SSH…'
                          : activeSession.state.status === 'error'
                            ? '连接失败'
                            : '会话已结束'}
                    </StatusPill>
                    <span className="font-mono truncate sf-tabular">
                      {activeSession.username ? `${activeSession.username}@` : ''}
                      {activeSession.peerIp}
                    </span>
                  </div>

                  {railCollapsed && onlinePeers.length > 0 ? (
                    <div className="flex items-center gap-1.5 overflow-x-auto">
                      <span className="shrink-0">快速新建:</span>
                      {onlinePeers.slice(0, 3).map((peer) => {
                        const display = getPeerDisplayName(
                          peer,
                          preferences.peerConfigs[peer.ip]?.alias,
                        );
                        return (
                          <button
                            key={peer.ip}
                            type="button"
                            onClick={() => onOpenPeerSsh(peer)}
                            className="rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2 py-0.5 text-[11px] text-sf-text transition hover:border-[var(--sf-border-strong)] shrink-0"
                          >
                            + {display.primary}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <span className="hidden sm:inline font-mono text-[10.5px] text-sf-muted sf-tabular">
                      {sessions.length} 个会话 · {fontSize}px
                    </span>
                  )}
                </div>
              ) : null}
            </>
          )}
        </main>
      </div>

      {pendingAction && pendingSession ? (
        <SpacefoldModal
          title={pendingAction.kind === 'reconnect' ? '确认重新连接终端？' : '确认断开并关闭终端？'}
          subtitle={`${formatSessionLabel(pendingSession)} · ${pendingSession.peerIp}`}
          busy={confirmBusy}
          onClose={() => {
            if (!confirmBusy) {
              setPendingAction(null);
            }
          }}
          maxWidthClass="max-w-sm"
          footer={
            <>
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={confirmBusy}
                onClick={() => setPendingAction(null)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                variant={pendingAction.kind === 'reconnect' ? 'primary' : 'danger'}
                size="sm"
                loading={confirmBusy}
                onClick={() => void handleConfirmPendingAction()}
              >
                {pendingAction.kind === 'reconnect' ? '确认重连' : '确认断开'}
              </SpacefoldButton>
            </>
          }
        >
          <p className="text-xs leading-relaxed text-sf-muted">
            {pendingAction.kind === 'reconnect'
              ? `当前 SSH 会话${pendingSession.state.status === 'connecting' ? '正在建立连接' : '处于在线状态'}，重新连接将中断正在运行的远端命令并开启新的终端会话。`
              : `当前 SSH 会话${pendingSession.state.status === 'connecting' ? '正在建立连接' : '处于在线状态'}，关闭标签将终止当前 PTY 会话与前台进程。`}
          </p>
        </SpacefoldModal>
      ) : null}
    </div>
  );
});
