import { memo, useState, type ReactElement } from 'react';
import type {
  ActiveTunnel,
  DeskPreferences,
  OpenPortInput,
  RustDeskStatus,
  SavePeerConfigInput,
  TailscaleDaemonInfo,
  TailscalePeer,
  TailscalePingResult,
  TailscaleState,
  UpsertPortPresetInput,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  GlassCard,
  SpacefoldButton,
  StatusPill,
  type StatusTone,
} from '../../components/ui';
import {
  formatEngineLabel,
  getPeerDisplayName,
  resolveDeviceGlyph,
} from '../../lib/bridge';
import { assertNever } from '../../lib/exhaustive';
import { PeerConfigModal } from './PeerConfigModal';
import { PortForwardModal } from './PortForwardModal';

export type TailscaleViewState =
  | { readonly status: 'loading' }
  | TailscaleState;

export type PeerPingStatus =
  | { readonly state: 'idle' }
  | { readonly state: 'pinging' }
  | { readonly state: 'result'; readonly data: TailscalePingResult };

export interface DevicesViewProps {
  readonly tailscaleState: TailscaleViewState;
  readonly daemonInfo: TailscaleDaemonInfo | null;
  readonly rustDeskStatus: RustDeskStatus | null;
  readonly preferences: DeskPreferences;
  readonly activeTunnels: readonly ActiveTunnel[];
  readonly pingMap: Readonly<Record<string, PeerPingStatus>>;
  readonly refreshing: boolean;
  readonly pingingAll: boolean;
  readonly busyDaemonAction: boolean;
  readonly sshSessionCount?: number;
  readonly onOpenTerminal?: () => void;
  readonly onRefresh: () => Promise<void>;
  readonly onPingPeer: (ip: string) => Promise<void>;
  readonly onPingAll: (peers: readonly TailscalePeer[]) => Promise<void>;
  readonly onCopyIp: (ip: string) => Promise<void>;
  readonly onLaunchRustDesk: (peer: TailscalePeer) => Promise<void>;
  readonly onOpenSsh: (peer: TailscalePeer) => void;
  readonly onSavePeerConfig: (input: SavePeerConfigInput) => Promise<void>;
  readonly onUpsertPortPreset: (preset: UpsertPortPresetInput) => Promise<void>;
  readonly onDeletePortPreset: (presetId: string) => Promise<void>;
  readonly onOpenPort: (input: OpenPortInput) => Promise<void>;
  readonly onCloseTunnel: (tunnelId: string) => Promise<void>;
  readonly onOpenExternalUrl: (url: string) => Promise<void>;
  readonly onStartLogin: () => Promise<void>;
  readonly onInstallEmbeddedDaemon: () => Promise<void>;
  readonly onConnectTailscale: () => Promise<void>;
  readonly onOpenSettings: () => void;
  readonly onNotify?: (message: string, tone?: StatusTone) => void;
}

function renderLatencyPill(
  peer: TailscalePeer,
  pingStatus: PeerPingStatus | undefined,
  onPing: () => void,
): ReactElement {
  if (!peer.online) {
    return (
      <StatusPill tone="neutral" indicator="dot">
        离线
      </StatusPill>
    );
  }
  const current: PeerPingStatus = pingStatus ?? { state: 'idle' };
  switch (current.state) {
    case 'idle':
      return (
        <StatusPill
          tone="emerald"
          indicator="dot"
          onClick={onPing}
          title="点击测量实时延迟"
        >
          在线 · 测速
        </StatusPill>
      );
    case 'pinging':
      return (
        <StatusPill tone="amber" indicator="orb">
          测速中…
        </StatusPill>
      );
    case 'result': {
      const res = current.data;
      switch (res.status) {
        case 'ok':
          return (
            <StatusPill
              tone={res.direct ? 'emerald' : 'amber'}
              indicator="dot"
              onClick={onPing}
              title={
                res.direct
                  ? `P2P 直连 (${res.endpoint}) · 点击重测`
                  : `DERP 中继 (${res.derpRegion || 'relay'}) · 点击重测`
              }
            >
              {Math.round(res.latencyMs)}ms · {res.direct ? '直连' : '中继'}
            </StatusPill>
          );
        case 'error':
          return (
            <StatusPill
              tone="crimson"
              indicator="dot"
              onClick={onPing}
              title={`${res.message} · 点击重试`}
            >
              测速失败
            </StatusPill>
          );
        default:
          return assertNever(res, 'Unhandled TailscalePingResult');
      }
    }
    default:
      return assertNever(current, 'Unhandled PeerPingStatus');
  }
}

export const DevicesView = memo(function DevicesView({
  tailscaleState,
  daemonInfo,
  rustDeskStatus,
  preferences,
  activeTunnels,
  pingMap,
  refreshing,
  pingingAll,
  busyDaemonAction,
  sshSessionCount = 0,
  onOpenTerminal,
  onRefresh,
  onPingPeer,
  onPingAll,
  onCopyIp,
  onLaunchRustDesk,
  onOpenSsh,
  onSavePeerConfig,
  onUpsertPortPreset,
  onDeletePortPreset,
  onOpenPort,
  onCloseTunnel,
  onOpenExternalUrl,
  onStartLogin,
  onInstallEmbeddedDaemon,
  onConnectTailscale,
  onOpenSettings,
  onNotify,
}: DevicesViewProps): ReactElement {
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [portModalPeerIp, setPortModalPeerIp] = useState<string | null>(null);
  const [configModalPeerIp, setConfigModalPeerIp] = useState<string | null>(null);
  const [launchingIp, setLaunchingIp] = useState<string | null>(null);

  const readyPeers: readonly TailscalePeer[] =
    tailscaleState.status === 'ready' ? tailscaleState.peers : [];
  const selfPeer: TailscalePeer | null =
    tailscaleState.status === 'ready' ? tailscaleState.self : null;

  const activeEngine =
    tailscaleState.status === 'ready' ||
    tailscaleState.status === 'needs_login' ||
    tailscaleState.status === 'stopped'
      ? tailscaleState.engine
      : daemonInfo?.activeEngine ?? 'none';

  // Derived sorted & filtered peers (computed during render, zero useEffect)
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visiblePeers = [...readyPeers]
    .filter((peer) => {
      if (normalizedQuery.length === 0) {
        return true;
      }
      const alias = preferences.peerConfigs[peer.ip]?.alias ?? '';
      return (
        peer.hostName.toLowerCase().includes(normalizedQuery) ||
        peer.ip.toLowerCase().includes(normalizedQuery) ||
        peer.dnsName.toLowerCase().includes(normalizedQuery) ||
        peer.os.toLowerCase().includes(normalizedQuery) ||
        alias.toLowerCase().includes(normalizedQuery)
      );
    })
    .sort((a, b) => {
      if (a.online !== b.online) {
        return a.online ? -1 : 1;
      }
      if (a.active !== b.active) {
        return a.active ? -1 : 1;
      }
      const nameA = getPeerDisplayName(a, preferences.peerConfigs[a.ip]?.alias).primary;
      const nameB = getPeerDisplayName(b, preferences.peerConfigs[b.ip]?.alias).primary;
      return nameA.localeCompare(nameB);
    });

  const onlineCount = readyPeers.filter((p) => p.online).length;
  const portModalPeer =
    portModalPeerIp !== null ? readyPeers.find((p) => p.ip === portModalPeerIp) ?? null : null;
  const configModalPeer =
    configModalPeerIp !== null
      ? readyPeers.find((p) => p.ip === configModalPeerIp) ?? null
      : null;

  const handleLaunchDesktop = async (peer: TailscalePeer): Promise<void> => {
    if (launchingIp !== null) {
      return;
    }
    setLaunchingIp(peer.ip);
    try {
      await onLaunchRustDesk(peer);
    } finally {
      setLaunchingIp(null);
    }
  };

  const renderRustDeskPill = (): ReactElement => {
    if (!rustDeskStatus) {
      return (
        <StatusPill tone="neutral" indicator="orb">
          远控核心检测中
        </StatusPill>
      );
    }
    if (!rustDeskStatus.installed || rustDeskStatus.engine === 'none') {
      return (
        <StatusPill tone="amber" indicator="dot" onClick={onOpenSettings}>
          未安装远控核心
        </StatusPill>
      );
    }
    if (rustDeskStatus.port21118Listening) {
      return (
        <StatusPill
          tone="emerald"
          indicator={rustDeskStatus.engine === 'embedded-host' ? 'pulse' : 'dot'}
          onClick={onOpenSettings}
          title={rustDeskStatus.directIpHint}
        >
          {rustDeskStatus.engine === 'embedded-host'
            ? '内置远控在线 · :21118'
            : 'RustDesk 被控在线 · :21118'}
        </StatusPill>
      );
    }
    if (rustDeskStatus.serviceRunning) {
      return (
        <StatusPill tone="amber" indicator="dot" onClick={onOpenSettings}>
          远控端口 :21118 未监听
        </StatusPill>
      );
    }
    return (
      <StatusPill tone="amber" indicator="dot" onClick={onOpenSettings}>
        远控服务未运行
      </StatusPill>
    );
  };

  const renderBody = (): ReactElement => {
    switch (tailscaleState.status) {
      case 'loading':
        return (
          <EmptyErrorState
            kind="loading"
            title="正在扫描 Tailnet 设备星图…"
            description="正在查询本地网络引擎与节点拓扑状态。"
          />
        );

      case 'not_installed':
        return (
          <EmptyErrorState
            kind="action"
            glyph="daemonShield"
            title="尚未安装 Tailscale 网络引擎"
            description={tailscaleState.message}
            actions={
              <>
                <SpacefoldButton
                  variant="primary"
                  size="md"
                  icon="daemonShield"
                  loading={busyDaemonAction}
                  onClick={() => void onInstallEmbeddedDaemon()}
                >
                  一键安装 Spacefold 内置守护 (utun)
                </SpacefoldButton>
                <SpacefoldButton variant="secondary" size="md" onClick={onOpenSettings}>
                  前往守护进程设置
                </SpacefoldButton>
              </>
            }
          />
        );

      case 'needs_login': {
        const authUrl = tailscaleState.authUrl;
        return (
          <EmptyErrorState
            kind="action"
            glyph="quantumKey"
            title="Tailnet 需要完成账户登录"
            description={tailscaleState.message}
            actions={
              <>
                <SpacefoldButton
                  variant="primary"
                  size="md"
                  icon="wormholeLink"
                  loading={busyDaemonAction}
                  onClick={() => void onStartLogin()}
                >
                  立即 OAuth 登录 Tailnet
                </SpacefoldButton>
                {authUrl ? (
                  <SpacefoldButton
                    variant="secondary"
                    size="md"
                    icon="externalLink"
                    onClick={() => void onOpenExternalUrl(authUrl)}
                  >
                    打开授权链接
                  </SpacefoldButton>
                ) : null}
                <SpacefoldButton
                  variant="ghost"
                  size="md"
                  icon="orbitalSync"
                  loading={refreshing}
                  onClick={() => void onRefresh()}
                >
                  刷新状态
                </SpacefoldButton>
              </>
            }
          />
        );
      }

      case 'stopped':
        return (
          <EmptyErrorState
            kind="action"
            glyph="pulsarOps"
            title="Tailnet 连接已暂停"
            description={`${tailscaleState.message}（状态：${tailscaleState.backendState}）`}
            actions={
              <>
                <SpacefoldButton
                  variant="primary"
                  size="md"
                  icon="wormholeLink"
                  loading={busyDaemonAction}
                  onClick={() => void onConnectTailscale()}
                >
                  一键启动连接
                </SpacefoldButton>
                <SpacefoldButton variant="secondary" size="md" onClick={onOpenSettings}>
                  检查守护设置
                </SpacefoldButton>
              </>
            }
          />
        );

      case 'error':
        return (
          <EmptyErrorState
            kind="error"
            title="获取 Tailnet 状态失败"
            description={tailscaleState.message}
            actions={
              <>
                <SpacefoldButton
                  variant="primary"
                  size="md"
                  icon="orbitalSync"
                  loading={refreshing}
                  onClick={() => void onRefresh()}
                >
                  重试连接
                </SpacefoldButton>
                <SpacefoldButton variant="secondary" size="md" onClick={onOpenSettings}>
                  查看网络诊断
                </SpacefoldButton>
              </>
            }
          />
        );

      case 'ready': {
        if (readyPeers.length === 0) {
          return (
            <EmptyErrorState
              kind="empty"
              glyph="wormholeLink"
              title="Tailnet 中尚无其他远程设备"
              description="当前仅检测到本机节点。在其他 Mac / Linux / Windows 设备登录同一 Tailnet 后点击刷新即可出现在星图中。"
              actions={
                <SpacefoldButton
                  variant="secondary"
                  size="sm"
                  icon="orbitalSync"
                  loading={refreshing}
                  onClick={() => void onRefresh()}
                >
                  重新扫描节点
                </SpacefoldButton>
              }
            />
          );
        }

        if (visiblePeers.length === 0) {
          return (
            <EmptyErrorState
              kind="empty"
              glyph="search"
              title="没有匹配的设备节点"
              description={`未找到包含「${searchQuery}」的设备名称、别名或 IP。`}
              actions={
                <SpacefoldButton variant="secondary" size="sm" onClick={() => setSearchQuery('')}>
                  清空筛选
                </SpacefoldButton>
              }
            />
          );
        }

        return (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {visiblePeers.map((peer) => {
              const peerConfig = preferences.peerConfigs[peer.ip];
              const display = getPeerDisplayName(peer, peerConfig?.alias);
              const deviceGlyph = resolveDeviceGlyph(peer.os);
              const peerActiveTunnelCount = activeTunnels.filter(
                (t) => t.peerIp === peer.ip && t.status === 'running',
              ).length;

              return (
                <GlassCard
                  key={peer.id || peer.ip}
                  variant="surface"
                  padding="lg"
                  className={`flex flex-col justify-between gap-4 hover:border-[var(--sf-border-strong)] hover:-translate-y-[1px] ${
                    peer.online ? '' : 'opacity-72'
                  }`}
                >
                  {/* Header: cosmic OS avatar + device identity + live latency pill */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
                        <CosmicIcon glyph={deviceGlyph} size={20} />
                        <span
                          aria-hidden="true"
                          className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--sf-bg)] ${
                            peer.online ? 'bg-sf-emerald' : 'bg-sf-muted/55'
                          }`}
                        />
                      </div>
                      <div className="min-w-0">
                        <h3 className="text-[13.5px] font-semibold text-sf-text truncate leading-tight tracking-tight">
                          {display.primary}
                        </h3>
                        <div className="mt-1 flex items-center gap-1.5 text-[11px] text-sf-muted">
                          <span className="font-mono sf-tabular">{peer.ip}</span>
                          <button
                            type="button"
                            onClick={() => void onCopyIp(peer.ip)}
                            aria-label={`复制 ${display.primary} 的 IP`}
                            title="复制 IP"
                            className="rounded p-0.5 text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-text"
                          >
                            <CosmicIcon glyph="holoCopy" size={12} />
                          </button>
                        </div>
                        {display.secondary ? (
                          <p className="mt-0.5 text-[11px] text-sf-muted/75 truncate">
                            {display.secondary}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    <div className="shrink-0">
                      {renderLatencyPill(peer, pingMap[peer.ip], () => {
                        void onPingPeer(peer.ip);
                      })}
                    </div>
                  </div>

                  {/* Recessed telemetry strip (zero horizontal divider lines) */}
                  <div className="flex items-center justify-between rounded-xl bg-sf-recessed px-3 py-2 text-[11px] text-sf-muted">
                    <span className="truncate">
                      {peer.os || 'Unknown OS'}
                      {peerConfig?.sshUser ? ` · SSH: ${peerConfig.sshUser}` : ''}
                    </span>
                    <span className="sf-tabular shrink-0 font-medium text-sf-text/80">
                      {peerActiveTunnelCount > 0
                        ? `${peerActiveTunnelCount} 条活跃隧道`
                        : peer.relay
                          ? `DERP ${peer.relay}`
                          : 'Tailnet'}
                    </span>
                  </div>

                  {/* Primary Moonlight/Obsidian CTA + Tri-action utility grid */}
                  <div className="space-y-2">
                    <SpacefoldButton
                      variant="primary"
                      size="md"
                      icon="portalDisplay"
                      disabled={!peer.online}
                      loading={launchingIp === peer.ip}
                      onClick={() => void handleLaunchDesktop(peer)}
                      className="w-full"
                    >
                      连接桌面
                    </SpacefoldButton>

                    <div className="grid grid-cols-3 gap-1.5">
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="cosmicTerminal"
                        disabled={!peer.online}
                        onClick={() => onOpenSsh(peer)}
                      >
                        SSH 终端
                      </SpacefoldButton>
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="warpTunnel"
                        onClick={() => setPortModalPeerIp(peer.ip)}
                      >
                        端口映射
                      </SpacefoldButton>
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="stylusEdit"
                        onClick={() => setConfigModalPeerIp(peer.ip)}
                      >
                        设备配置
                      </SpacefoldButton>
                    </div>
                  </div>
                </GlassCard>
              );
            })}
          </div>
        );
      }

      default:
        return assertNever(tailscaleState, 'Unhandled TailscaleViewState');
    }
  };

  return (
    <div className="flex h-full flex-col gap-5 overflow-y-auto px-6 py-5">
      {/* Top local telemetry bar */}
      <GlassCard variant="surface" padding="md">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <StatusPill
              tone={
                activeEngine === 'embedded-daemon'
                  ? 'emerald'
                  : activeEngine === 'system'
                    ? 'amber'
                    : 'neutral'
              }
              size="md"
              indicator={
                tailscaleState.status === 'ready'
                  ? 'pulse'
                  : tailscaleState.status === 'loading'
                    ? 'orb'
                    : 'dot'
              }
            >
              {formatEngineLabel(activeEngine)}
            </StatusPill>

            {selfPeer ? (
              <div className="flex items-center gap-1.5 rounded-full border border-[var(--sf-border)] bg-sf-recessed px-3 py-1 text-xs">
                <span className="font-medium text-sf-text">{selfPeer.hostName}</span>
                <span className="text-sf-muted/60">·</span>
                <span className="font-mono text-sf-muted sf-tabular">{selfPeer.ip}</span>
                <button
                  type="button"
                  onClick={() => void onCopyIp(selfPeer.ip)}
                  aria-label="复制本机 Tailscale IP"
                  title="复制本机 IP"
                  className="ml-0.5 rounded p-0.5 text-sf-muted transition hover:text-sf-text"
                >
                  <CosmicIcon glyph="holoCopy" size={13} />
                </button>
              </div>
            ) : null}

            {renderRustDeskPill()}
          </div>

          <div className="flex items-center gap-2">
            {onOpenTerminal ? (
              <SpacefoldButton
                variant={sshSessionCount > 0 ? 'primary' : 'secondary'}
                size="sm"
                icon="cosmicTerminal"
                data-testid="devices-open-terminal-btn"
                aria-label={
                  sshSessionCount > 0
                    ? `打开 SSH 终端（${sshSessionCount} 个活跃会话）`
                    : '打开 SSH 终端'
                }
                title={
                  sshSessionCount > 0
                    ? `返回正在运行的 ${sshSessionCount} 个 SSH 终端会话`
                    : '打开内嵌 SSH 终端工作区'
                }
                onClick={onOpenTerminal}
              >
                {sshSessionCount > 0 ? `终端 · ${sshSessionCount}` : '打开终端'}
              </SpacefoldButton>
            ) : null}
            {tailscaleState.status === 'ready' && readyPeers.length > 0 ? (
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="pulsarOps"
                loading={pingingAll}
                onClick={() => void onPingAll(readyPeers)}
              >
                并发测速
              </SpacefoldButton>
            ) : null}
            <SpacefoldButton
              variant="secondary"
              size="sm"
              icon="orbitalSync"
              loading={refreshing}
              onClick={() => void onRefresh()}
            >
              刷新
            </SpacefoldButton>
          </div>
        </div>

        {/* Search & online counter row when ready */}
        {tailscaleState.status === 'ready' ? (
          <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--sf-border-subtle)] pt-3">
            <div className="relative flex-1 min-w-[200px] max-w-sm">
              <CosmicIcon
                glyph="search"
                size={14}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sf-muted"
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="筛选设备名称、别名、IP 或系统…"
                aria-label="筛选 Tailnet 设备"
                className="w-full rounded-xl border border-[var(--sf-border)] bg-sf-recessed py-1.5 pl-8 pr-3 text-xs text-sf-text placeholder:text-sf-muted/65 transition focus:border-[var(--sf-border-strong)]"
              />
            </div>
            <div className="flex items-center gap-3 text-xs text-sf-muted sf-tabular">
              <span>
                在线 <strong className="text-sf-text font-semibold">{onlineCount}</strong> /{' '}
                {readyPeers.length}
              </span>
              {tailscaleState.tailnetName ? (
                <span className="truncate max-w-[220px]">{tailscaleState.tailnetName}</span>
              ) : null}
            </div>
          </div>
        ) : null}
      </GlassCard>

      {/* Main peer grid or status view */}
      <div className="flex-1">{renderBody()}</div>

      {/* Port forwarding modal */}
      {portModalPeer ? (
        <PortForwardModal
          peer={portModalPeer}
          displayName={
            getPeerDisplayName(portModalPeer, preferences.peerConfigs[portModalPeer.ip]?.alias)
              .primary
          }
          sshUser={preferences.peerConfigs[portModalPeer.ip]?.sshUser}
          presets={preferences.portPresets}
          activeTunnels={activeTunnels}
          onOpenPort={onOpenPort}
          onCloseTunnel={onCloseTunnel}
          onUpsertPreset={onUpsertPortPreset}
          onDeletePreset={onDeletePortPreset}
          onOpenExternalUrl={onOpenExternalUrl}
          onNotify={onNotify}
          onClose={() => setPortModalPeerIp(null)}
        />
      ) : null}

      {/* Peer config modal */}
      {configModalPeer ? (
        <PeerConfigModal
          peer={configModalPeer}
          currentConfig={preferences.peerConfigs[configModalPeer.ip]}
          onSave={onSavePeerConfig}
          onClose={() => setConfigModalPeerIp(null)}
        />
      ) : null}
    </div>
  );
});
