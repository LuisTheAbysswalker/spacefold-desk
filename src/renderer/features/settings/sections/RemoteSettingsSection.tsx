import type { ReactElement } from 'react';
import type {
  MacPrivacyPane,
  RustDeskStatus,
  TailscaleState,
} from '../../../../shared/types';
import {
  CosmicIcon,
  GlassCard,
  SpacefoldButton,
  StatusPill,
} from '../../../components/ui';
import { formatRustDeskEngineLabel } from '../../../lib/bridge';

export interface RemoteSettingsSectionProps {
  readonly rustDeskStatus: RustDeskStatus | null;
  readonly tailscaleState: TailscaleState | { readonly status: 'loading' };
  readonly refreshing: boolean;
  readonly busyRustDeskAction: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onInstallEmbeddedRustDeskHost: () => Promise<void>;
  readonly onRestartRustDeskHost: () => Promise<void>;
  readonly onRequestUninstallEmbeddedRustDeskHost: () => void;
  readonly onOpenMacPrivacySettings: (pane: MacPrivacyPane) => Promise<void>;
  readonly onRevealRustDeskHostInFinder?: () => Promise<void>;
}

function renderRustDeskHeaderBadge(status: RustDeskStatus | null): ReactElement {
  if (!status) {
    return (
      <StatusPill tone="neutral" indicator="orb">
        检测中
      </StatusPill>
    );
  }
  if (status.engine === 'embedded-host' && status.port21118Listening) {
    return (
      <StatusPill tone="emerald" indicator="pulse">
        内置核心在线 · :21118
      </StatusPill>
    );
  }
  if (status.engine === 'system' && status.port21118Listening) {
    return (
      <StatusPill tone="emerald" indicator="dot">
        系统远控在线 · :21118
      </StatusPill>
    );
  }
  if (status.installed && status.serviceRunning) {
    return (
      <StatusPill tone="amber" indicator="dot">
        21118 端口未监听
      </StatusPill>
    );
  }
  if (status.installed) {
    return (
      <StatusPill tone="amber" indicator="dot">
        服务未运行
      </StatusPill>
    );
  }
  return (
    <StatusPill tone="neutral" indicator="dot">
      未安装
    </StatusPill>
  );
}

function renderPermissionCell(
  granted: boolean | null,
  pane: MacPrivacyPane,
  label: string,
  onOpenSettings: (pane: MacPrivacyPane) => Promise<void>,
): ReactElement {
  if (granted === true) {
    return (
      <StatusPill tone="emerald" indicator="dot">
        已授权
      </StatusPill>
    );
  }
  if (granted === false) {
    return (
      <div className="flex items-center gap-1.5 flex-wrap">
        <StatusPill tone="crimson" indicator="dot">
          未授权
        </StatusPill>
        <button
          type="button"
          onClick={() => void onOpenSettings(pane)}
          aria-label={`前往授权${label}`}
          className="rounded-lg border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-[11px] font-medium text-sf-text transition hover:border-[var(--sf-border-strong)]"
        >
          前往授权
        </button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      <StatusPill tone="amber" indicator="dot">
        待确认
      </StatusPill>
      <button
        type="button"
        onClick={() => void onOpenSettings(pane)}
        aria-label={`前往授权${label}`}
        className="rounded-lg border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 text-[11px] font-medium text-sf-text transition hover:border-[var(--sf-border-strong)]"
      >
        前往检查
      </button>
    </div>
  );
}

export function RemoteSettingsSection({
  rustDeskStatus,
  tailscaleState,
  refreshing,
  busyRustDeskAction,
  onRefresh,
  onInstallEmbeddedRustDeskHost,
  onRestartRustDeskHost,
  onRequestUninstallEmbeddedRustDeskHost,
  onOpenMacPrivacySettings,
  onRevealRustDeskHostInFinder,
}: RemoteSettingsSectionProps): ReactElement {
  const rdEmbeddedRunning =
    rustDeskStatus?.engine === 'embedded-host' && Boolean(rustDeskStatus.port21118Listening);
  const rdEmbeddedInstalled = Boolean(rustDeskStatus?.embeddedDaemonInstalled);
  const showRdInstallButton = !rdEmbeddedRunning;
  const showRdRestartButton = Boolean(
    rdEmbeddedInstalled ||
      rustDeskStatus?.serviceRunning ||
      (rustDeskStatus && rustDeskStatus.engine !== 'none'),
  );
  const showRdUninstallButton = rdEmbeddedInstalled;

  return (
    <GlassCard
      variant="surface"
      padding="md"
      header={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CosmicIcon glyph="portalDisplay" size={16} />
            <h2 className="text-xs font-semibold text-sf-text">
              RustDesk 内置远控核心管理（双向无界面核心）
            </h2>
          </div>
          <div className="flex items-center gap-2">
            {renderRustDeskHeaderBadge(rustDeskStatus)}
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
            <p className="text-[11px] text-sf-muted">当前远控引擎</p>
            <p className="mt-1.5 text-xs font-semibold text-sf-text">
              {formatRustDeskEngineLabel(rustDeskStatus?.engine ?? 'none')}
            </p>
          </GlassCard>

          <GlassCard variant="recessed" padding="sm">
            <p className="text-[11px] text-sf-muted">21118 直连端口</p>
            <div className="mt-1.5">
              <StatusPill
                tone={rustDeskStatus?.port21118Listening ? 'emerald' : 'amber'}
                indicator={rustDeskStatus?.port21118Listening ? 'pulse' : 'dot'}
              >
                {rustDeskStatus?.port21118Listening ? '监听中 :21118' : '未监听'}
              </StatusPill>
            </div>
          </GlassCard>

          <GlassCard variant="recessed" padding="sm">
            <p className="text-[11px] text-sf-muted">macOS 屏幕录制</p>
            <div className="mt-1.5">
              {renderPermissionCell(
                rustDeskStatus?.screenRecordingGranted ?? null,
                'screen-recording',
                '屏幕录制',
                onOpenMacPrivacySettings,
              )}
            </div>
          </GlassCard>

          <GlassCard variant="recessed" padding="sm">
            <p className="text-[11px] text-sf-muted">macOS 辅助功能</p>
            <div className="mt-1.5">
              {renderPermissionCell(
                rustDeskStatus?.accessibilityGranted ?? null,
                'accessibility',
                '辅助功能',
                onOpenMacPrivacySettings,
              )}
            </div>
          </GlassCard>
        </div>

        {/* macOS Privacy Permission Target Guidance (explicitly clarifies RustDesk / SpacefoldHost.app vs Spacefold Desk) */}
        <GlassCard variant="recessed" padding="sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-xs font-medium text-sf-text">
                远程桌面画面与键鼠控制请授权给 <span className="font-mono">RustDesk</span>（即{' '}
                <span className="font-mono">SpacefoldHost.app</span>）
              </p>
              <p className="text-[11px] leading-relaxed text-sf-muted">
                远程屏幕采集与键鼠注入由独立内置核心{' '}
                <code className="font-mono">SpacefoldHost.app</code>（签名标识{' '}
                <code className="font-mono">com.carriez.rustdesk</code>
                ）执行；受 macOS 安全隔离限制，主界面无法跨进程读取其系统授权状态。请在「隐私与安全性 → 屏幕录制 / 辅助功能」中确认开启列表里的{' '}
                <strong className="font-medium text-sf-text">RustDesk</strong>
                ；若列表尚未出现，可定位该应用后拖入。如需使用手机端「Mac 窗口速切与排版」，请前往「手机联机」页单独为{' '}
                <strong className="font-medium text-sf-text">Spacefold Desk</strong> 授辅助功能权限。
              </p>
            </div>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="externalLink"
              onClick={() => void onOpenMacPrivacySettings('screen-recording')}
            >
              打开屏幕录制设置
            </SpacefoldButton>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="externalLink"
              onClick={() => void onOpenMacPrivacySettings('accessibility')}
            >
              打开辅助功能设置
            </SpacefoldButton>
            {onRevealRustDeskHostInFinder ? (
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="stellarVault"
                onClick={() => void onRevealRustDeskHostInFinder()}
              >
                在访达中定位 SpacefoldHost.app
              </SpacefoldButton>
            ) : null}
          </div>
        </GlassCard>

        {rustDeskStatus ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-sf-muted">
            <span className="font-mono truncate">
              {rustDeskStatus.appPath ?? '未检测到已安装的远控核心'}
            </span>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {tailscaleState.status === 'ready' && tailscaleState.self?.ip ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-0.5 text-[10.5px]">
                  <span>直连 IP</span>
                  <span className="font-mono font-semibold text-sf-text sf-tabular">
                    {tailscaleState.self.ip}
                  </span>
                </span>
              ) : null}
              <span>{rustDeskStatus.directIpHint || '支持 Tailnet 100.x IP 直连'}</span>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {showRdInstallButton ? (
            <SpacefoldButton
              variant="primary"
              size="sm"
              icon="portalDisplay"
              loading={busyRustDeskAction}
              onClick={() => void onInstallEmbeddedRustDeskHost()}
            >
              {rdEmbeddedInstalled ? '启动 / 修复内置核心' : '安装内置远控核心'}
            </SpacefoldButton>
          ) : null}

          {showRdRestartButton ? (
            <SpacefoldButton
              variant="secondary"
              size="sm"
              icon="orbitalSync"
              loading={busyRustDeskAction}
              onClick={() => void onRestartRustDeskHost()}
            >
              重启远控服务
            </SpacefoldButton>
          ) : null}

          {showRdUninstallButton ? (
            <SpacefoldButton
              variant="danger"
              size="sm"
              icon="trash"
              loading={busyRustDeskAction}
              onClick={onRequestUninstallEmbeddedRustDeskHost}
            >
              卸载内置核心
            </SpacefoldButton>
          ) : null}
        </div>
      </div>
    </GlassCard>
  );
}
