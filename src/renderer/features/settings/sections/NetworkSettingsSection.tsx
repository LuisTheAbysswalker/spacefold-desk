import { useState, type ReactElement } from 'react';
import type { TailscaleDaemonInfo, TailscaleState } from '../../../../shared/types';
import {
  CosmicIcon,
  GlassCard,
  SpacefoldButton,
  SpacefoldModal,
  StatusPill,
} from '../../../components/ui';
import { formatEngineLabel } from '../../../lib/bridge';
import { assertNever } from '../../../lib/exhaustive';

export interface NetworkSettingsSectionProps {
  readonly tailscaleState: TailscaleState | { readonly status: 'loading' };
  readonly daemonInfo: TailscaleDaemonInfo | null;
  readonly refreshing: boolean;
  readonly busyDaemonAction: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onInstallEmbeddedDaemon: () => Promise<void>;
  readonly onUninstallEmbeddedDaemon: () => Promise<void>;
  readonly onStartTailscaleLogin: () => Promise<void>;
  readonly onSetTailscaleConnected: (connected: boolean) => Promise<void>;
}

function renderTailscaleStatusBadge(
  state: TailscaleState | { readonly status: 'loading' },
): ReactElement {
  switch (state.status) {
    case 'loading':
      return (
        <StatusPill tone="neutral" indicator="orb">
          检测中
        </StatusPill>
      );
    case 'ready':
      return (
        <StatusPill tone="emerald" indicator="pulse">
          已连接 ({state.backendState})
        </StatusPill>
      );
    case 'needs_login':
      return (
        <StatusPill tone="amber" indicator="dot">
          需要登录
        </StatusPill>
      );
    case 'stopped':
      return (
        <StatusPill tone="amber" indicator="dot">
          已暂停 ({state.backendState})
        </StatusPill>
      );
    case 'not_installed':
      return (
        <StatusPill tone="crimson" indicator="dot">
          未安装
        </StatusPill>
      );
    case 'error':
      return (
        <StatusPill tone="crimson" indicator="dot">
          连接异常
        </StatusPill>
      );
    default:
      return assertNever(state, 'Unhandled TailscaleState');
  }
}

export function NetworkSettingsSection({
  tailscaleState,
  daemonInfo,
  refreshing,
  busyDaemonAction,
  onRefresh,
  onInstallEmbeddedDaemon,
  onUninstallEmbeddedDaemon,
  onStartTailscaleLogin,
  onSetTailscaleConnected,
}: NetworkSettingsSectionProps): ReactElement {
  const [confirmUninstallOpen, setConfirmUninstallOpen] = useState<boolean>(false);

  const isTailscaleConnected = tailscaleState.status === 'ready';
  const isDaemonRunning = Boolean(daemonInfo?.launchDaemonRunning);
  const isDaemonInstalled = Boolean(daemonInfo?.launchDaemonInstalled);
  const showInstallButton = !isDaemonRunning;
  const showLoginButton =
    !isTailscaleConnected &&
    (tailscaleState.status === 'needs_login' ||
      isDaemonRunning ||
      daemonInfo?.activeEngine === 'system');
  const showConnectToggle =
    tailscaleState.status === 'ready' || tailscaleState.status === 'stopped';

  return (
    <GlassCard
      variant="surface"
      padding="md"
      header={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CosmicIcon glyph="daemonShield" size={16} />
            <h2 className="text-xs font-semibold text-sf-text">
              Tailscale 内置守护进程管理（utun 全局虚拟网卡）
            </h2>
          </div>
          <div className="flex items-center gap-2">
            {renderTailscaleStatusBadge(tailscaleState)}
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="orbitalSync"
              loading={refreshing}
              onClick={() => void onRefresh()}
            >
              刷新
            </SpacefoldButton>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <GlassCard variant="recessed" padding="sm">
            <p className="text-[11px] text-sf-muted">当前网络引擎</p>
            <p className="mt-1.5 text-xs font-semibold text-sf-text">
              {formatEngineLabel(daemonInfo?.activeEngine ?? 'none')}
            </p>
          </GlassCard>
          <GlassCard variant="recessed" padding="sm">
            <p className="text-[11px] text-sf-muted">内置二进制</p>
            <div className="mt-1.5">
              <StatusPill
                tone={daemonInfo?.binaryBuilt ? 'emerald' : 'amber'}
                indicator="dot"
              >
                {daemonInfo?.binaryBuilt ? '已就绪' : '待编译'}
              </StatusPill>
            </div>
          </GlassCard>
          <GlassCard variant="recessed" padding="sm">
            <p className="text-[11px] text-sf-muted">LaunchDaemon</p>
            <div className="mt-1.5">
              <StatusPill
                tone={
                  daemonInfo?.launchDaemonRunning
                    ? 'emerald'
                    : daemonInfo?.launchDaemonInstalled
                      ? 'amber'
                      : 'neutral'
                }
                indicator="dot"
              >
                {daemonInfo?.launchDaemonRunning
                  ? '运行中'
                  : daemonInfo?.launchDaemonInstalled
                    ? '已安装未启动'
                    : '未安装'}
              </StatusPill>
            </div>
          </GlassCard>
          <GlassCard variant="recessed" padding="sm">
            <p className="text-[11px] text-sf-muted">本机 Tailnet IP</p>
            <p className="mt-1.5 font-mono text-xs font-semibold text-sf-text sf-tabular truncate">
              {tailscaleState.status === 'ready' && tailscaleState.self?.ip
                ? tailscaleState.self.ip
                : '未分配'}
            </p>
          </GlassCard>
        </div>

        {daemonInfo?.socketPath ? (
          <p className="text-[11px] font-mono text-sf-muted">
            Socket: {daemonInfo.socketPath}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {showInstallButton ? (
            <SpacefoldButton
              variant="primary"
              size="sm"
              icon="daemonShield"
              loading={busyDaemonAction}
              onClick={() => void onInstallEmbeddedDaemon()}
            >
              {isDaemonInstalled
                ? '启动 / 修复内置守护 (utun)'
                : '安装 Spacefold 内置守护 (utun)'}
            </SpacefoldButton>
          ) : null}

          {showLoginButton ? (
            <SpacefoldButton
              variant={tailscaleState.status === 'needs_login' ? 'primary' : 'secondary'}
              size="sm"
              icon="quantumKey"
              loading={busyDaemonAction}
              onClick={() => void onStartTailscaleLogin()}
            >
              登录 Tailnet
            </SpacefoldButton>
          ) : null}

          {showConnectToggle ? (
            <SpacefoldButton
              variant="secondary"
              size="sm"
              icon="wormholeLink"
              loading={busyDaemonAction}
              onClick={() => void onSetTailscaleConnected(!isTailscaleConnected)}
            >
              {isTailscaleConnected ? '暂停连接' : '启动连接'}
            </SpacefoldButton>
          ) : null}

          {isDaemonInstalled ? (
            <SpacefoldButton
              variant="danger"
              size="sm"
              icon="trash"
              loading={busyDaemonAction}
              onClick={() => setConfirmUninstallOpen(true)}
            >
              卸载内置守护
            </SpacefoldButton>
          ) : null}
        </div>
      </div>

      {confirmUninstallOpen ? (
        <SpacefoldModal
          title="确认卸载 Spacefold 内置 Tailscale 守护？"
          subtitle="将移除系统级 utun 守护进程与相关 LaunchDaemon 配置"
          busy={busyDaemonAction}
          onClose={() => {
            if (!busyDaemonAction) {
              setConfirmUninstallOpen(false);
            }
          }}
          maxWidthClass="max-w-md"
          footer={
            <>
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={busyDaemonAction}
                onClick={() => setConfirmUninstallOpen(false)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                variant="danger"
                size="sm"
                icon="trash"
                loading={busyDaemonAction}
                onClick={() => {
                  void onUninstallEmbeddedDaemon().finally(() => {
                    setConfirmUninstallOpen(false);
                  });
                }}
              >
                确认卸载
              </SpacefoldButton>
            </>
          }
        >
          <div className="space-y-2.5 text-xs leading-relaxed text-sf-muted">
            <p className="text-sf-text">
              此操作需要管理员提权，卸载后将立即中断当前 Tailnet 虚拟网卡、活跃 SSH
              终端、本地端口转发隧道与远程桌面连接。
            </p>
            <p>卸载后可随时重新点击「安装 Spacefold 内置守护 (utun)」恢复网络能力。</p>
          </div>
        </SpacefoldModal>
      ) : null}
    </GlassCard>
  );
}
