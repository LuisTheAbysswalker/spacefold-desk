import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  DEFAULT_KEEP_AWAKE_MINUTES,
  DEFAULT_MOBILE_COMPANION_PORT,
  DEFAULT_SEND_CLIPBOARD_SHORTCUT,
  type MacBatteryStatus,
  type MacKeepAwakeInput,
  type MacPrivacyPane,
  type MacSystemStatus,
  type MobileCompanionStatus,
  type MobilePairedDevice,
  type MobilePairingResult,
  type MobilePairingSession,
} from '../../../../shared/types';
import {
  CosmicIcon,
  GlassCard,
  ShortcutKeys,
  SpacefoldButton,
  SpacefoldModal,
  StatusPill,
} from '../../../components/ui';
import { getErrorMessage } from '../../../lib/bridge';
import { encodeQrMatrix, qrMatrixToSvgPath } from '../../../lib/qr-svg';
import { formatShortcutLabel } from '../../../lib/shortcuts';

// Compatibility re-export; canonical implementation lives in src/renderer/lib/shortcuts.ts
export { formatShortcutLabel };

export interface MobileCompanionSettingsSectionProps {
  readonly mobileCompanionStatus?: MobileCompanionStatus | null;
  readonly sendClipboardShortcut?: string;
  readonly macSystemStatus?: MacSystemStatus | null;
  readonly macSystemError?: string | null;
  readonly busyKeepAwake?: boolean;
  readonly busyWakeDisplay?: boolean;
  readonly onSetMobileCompanionEnabled?: (enabled: boolean) => Promise<void>;
  readonly onCreateMobilePairingSession?: () => Promise<MobilePairingResult | null>;
  readonly onRevokeMobileDevice?: (deviceId: string) => Promise<void>;
  readonly onRevokeAllMobileDevices?: () => Promise<void>;
  readonly onCopyMobilePairingCode?: (code: string) => Promise<void>;
  readonly onSetMacKeepAwake?: (input: MacKeepAwakeInput) => Promise<void>;
  readonly onWakeMacDisplay?: () => Promise<void>;
  readonly onRefreshMacSystemStatus?: () => Promise<void>;
  readonly onOpenMacPrivacySettings?: (pane: MacPrivacyPane) => Promise<void>;
}

function renderMobileCompanionBadge(status: MobileCompanionStatus | null | undefined): ReactElement {
  if (!status || !status.enabled) {
    return (
      <StatusPill tone="neutral" indicator="dot">
        已关闭
      </StatusPill>
    );
  }
  if (status.running && status.bindHost) {
    return (
      <StatusPill tone="emerald" indicator="pulse">
        仅 Tailnet · {status.bindHost}:{status.port}
      </StatusPill>
    );
  }
  return (
    <StatusPill tone="amber" indicator="dot">
      等待 Tailnet
    </StatusPill>
  );
}

function formatPairingCode(code: string): string {
  const compact = code.replace(/\s+/g, '');
  if (compact.length === 6) {
    return `${compact.slice(0, 3)} ${compact.slice(3)}`;
  }
  return code;
}

function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatKeepAwakeRemaining(remainingSec: number): string {
  const clamped = Math.max(0, Math.ceil(remainingSec));
  if (clamped < 60) {
    return `${clamped} 秒`;
  }
  const totalMins = Math.ceil(clamped / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours === 0) {
    return `${mins} 分钟`;
  }
  return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
}

function formatBatterySummary(battery: MacBatteryStatus): {
  readonly primary: string;
  readonly detail: string;
  readonly tone: 'emerald' | 'amber' | 'crimson' | 'neutral';
} {
  if (!battery.hasBattery) {
    return {
      primary: '外接电源供电',
      detail: '桌面 Mac（无内置电池）',
      tone: 'neutral',
    };
  }

  const percentText = battery.percent !== null ? `${battery.percent}%` : '电量未知';
  const sourceText = battery.charging
    ? '充电中'
    : battery.pluggedIn || battery.powerSource === 'ac'
      ? '已接电源'
      : battery.powerSource === 'battery'
        ? '电池供电'
        : '电源状态未知';

  const remainingText =
    battery.remainingMinutes !== null && battery.remainingMinutes > 0
      ? ` · 约剩余 ${formatKeepAwakeRemaining(battery.remainingMinutes * 60)}`
      : '';

  let tone: 'emerald' | 'amber' | 'crimson' | 'neutral' = 'neutral';
  if (battery.charging || (battery.percent !== null && battery.percent >= 50)) {
    tone = 'emerald';
  } else if (battery.percent !== null && battery.percent <= 20) {
    tone = 'crimson';
  } else if (battery.percent !== null && battery.percent < 50) {
    tone = 'amber';
  }

  return {
    primary: `${percentText} · ${sourceText}`,
    detail: `当前电源：${sourceText}${remainingText}`,
    tone,
  };
}

function formatDeviceTime(timestampMs: number): string {
  try {
    return new Date(timestampMs).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '-';
  }
}

export function MobileCompanionSettingsSection({
  mobileCompanionStatus,
  sendClipboardShortcut,
  macSystemStatus,
  macSystemError,
  busyKeepAwake = false,
  busyWakeDisplay = false,
  onSetMobileCompanionEnabled,
  onCreateMobilePairingSession,
  onRevokeMobileDevice,
  onRevokeAllMobileDevices,
  onCopyMobilePairingCode,
  onSetMacKeepAwake,
  onWakeMacDisplay,
  onRefreshMacSystemStatus,
  onOpenMacPrivacySettings,
}: MobileCompanionSettingsSectionProps): ReactElement {
  const [togglingMobile, setTogglingMobile] = useState<boolean>(false);
  const [creatingPairing, setCreatingPairing] = useState<boolean>(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [localPairingOverride, setLocalPairingOverride] = useState<MobilePairingSession | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [revokingDeviceId, setRevokingDeviceId] = useState<string | null>(null);
  const [confirmRevokeDevice, setConfirmRevokeDevice] = useState<MobilePairedDevice | null>(null);
  const [revokingAllDevices, setRevokingAllDevices] = useState<boolean>(false);
  const [confirmRevokeAllOpen, setConfirmRevokeAllOpen] = useState<boolean>(false);
  const [localBusyKeepAwake, setLocalBusyKeepAwake] = useState<boolean>(false);
  const [localBusyWakeDisplay, setLocalBusyWakeDisplay] = useState<boolean>(false);
  const [refreshingSystem, setRefreshingSystem] = useState<boolean>(false);

  const mountedRef = useRef<boolean>(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const mobileEnabled = Boolean(mobileCompanionStatus?.enabled);
  const mobileRunning = Boolean(mobileCompanionStatus?.enabled && mobileCompanionStatus.running);
  const mobilePort = mobileCompanionStatus?.port ?? DEFAULT_MOBILE_COMPANION_PORT;
  const pairedDevices = mobileCompanionStatus?.pairedDevices ?? [];
  const activePairing: MobilePairingSession | null = mobileRunning
    ? (mobileCompanionStatus?.activePairing ?? localPairingOverride)
    : null;

  const keepAwake = macSystemStatus?.keepAwake ?? null;
  const keepAwakeActive = Boolean(keepAwake?.active);
  const keepAwakeExpiresAt = keepAwake?.expiresAt ?? null;

  useEffect(() => {
    setLocalPairingOverride(null);
  }, [mobileCompanionStatus]);

  useEffect(() => {
    if (!mobileRunning || activePairing) {
      setPairingError(null);
    }
  }, [mobileRunning, activePairing]);

  useEffect(() => {
    const needsPairingTick = activePairing !== null;
    const needsKeepAwakeTick = keepAwakeActive && keepAwakeExpiresAt !== null;
    if (!needsPairingTick && !needsKeepAwakeTick) {
      return undefined;
    }

    const now = Date.now();
    setNowMs(now);

    const pairingAlive = needsPairingTick && now < activePairing.expiresAt;
    const keepAwakeAlive = needsKeepAwakeTick && now < keepAwakeExpiresAt;
    if (!pairingAlive && !keepAwakeAlive) {
      return undefined;
    }

    const timer = window.setInterval(() => {
      const tick = Date.now();
      setNowMs(tick);
      const stillPairing = needsPairingTick && tick < activePairing.expiresAt;
      const stillKeepAwake = needsKeepAwakeTick && tick < keepAwakeExpiresAt;
      if (!stillPairing && !stillKeepAwake) {
        window.clearInterval(timer);
      }
    }, 1000);

    return () => {
      window.clearInterval(timer);
    };
  }, [activePairing, keepAwakeActive, keepAwakeExpiresAt]);

  const qrRender = useMemo(() => {
    if (!activePairing) {
      return null;
    }
    try {
      const matrix = encodeQrMatrix(activePairing.uri);
      return {
        ok: true as const,
        size: matrix.size,
        path: qrMatrixToSvgPath(matrix),
      };
    } catch (error: unknown) {
      return {
        ok: false as const,
        message: getErrorMessage(error, '配对二维码生成失败'),
      };
    }
  }, [activePairing]);

  const remainingPairingMs = activePairing ? Math.max(0, activePairing.expiresAt - nowMs) : 0;
  const isPairingExpired = activePairing !== null && remainingPairingMs <= 0;

  const effectiveKeepAwakeRemainingSec = useMemo(() => {
    if (!keepAwake || !keepAwake.active) {
      return 0;
    }
    if (keepAwake.expiresAt !== null) {
      return Math.max(0, Math.ceil((keepAwake.expiresAt - nowMs) / 1000));
    }
    return keepAwake.remainingSec;
  }, [keepAwake, nowMs]);

  const effectiveKeepAwakeActive =
    keepAwakeActive && (keepAwakeExpiresAt === null || effectiveKeepAwakeRemainingSec > 0);

  const shortcutRaw = (sendClipboardShortcut ?? '').trim() || DEFAULT_SEND_CLIPBOARD_SHORTCUT;
  const shortcutLabel = formatShortcutLabel(shortcutRaw);
  const batterySummary = macSystemStatus ? formatBatterySummary(macSystemStatus.battery) : null;
  const isKeepAwakeBusy = busyKeepAwake || localBusyKeepAwake;
  const isWakeDisplayBusy = busyWakeDisplay || localBusyWakeDisplay;

  const handleToggleMobileCompanion = async (): Promise<void> => {
    if (!onSetMobileCompanionEnabled || togglingMobile) {
      return;
    }
    setTogglingMobile(true);
    setPairingError(null);
    try {
      await onSetMobileCompanionEnabled(!mobileEnabled);
    } finally {
      if (mountedRef.current) {
        setTogglingMobile(false);
      }
    }
  };

  const handleCreatePairing = async (): Promise<void> => {
    if (!onCreateMobilePairingSession || creatingPairing) {
      return;
    }
    setCreatingPairing(true);
    setPairingError(null);
    try {
      const result = await onCreateMobilePairingSession();
      if (!mountedRef.current || !result) {
        return;
      }
      if (result.ok) {
        setLocalPairingOverride(result.pairing);
        setNowMs(Date.now());
      } else {
        setLocalPairingOverride(null);
        setPairingError(result.message);
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        setPairingError(getErrorMessage(error, '生成配对二维码失败'));
      }
    } finally {
      if (mountedRef.current) {
        setCreatingPairing(false);
      }
    }
  };

  const handleCopyPairingCode = async (code: string): Promise<void> => {
    if (onCopyMobilePairingCode) {
      await onCopyMobilePairingCode(code);
      return;
    }
    try {
      await navigator.clipboard?.writeText(code);
    } catch {
      // Ignore clipboard fallback error in restricted environments
    }
  };

  const handleConfirmRevokeDevice = async (): Promise<void> => {
    if (!confirmRevokeDevice || !onRevokeMobileDevice || revokingDeviceId || revokingAllDevices) {
      return;
    }
    const targetId = confirmRevokeDevice.id;
    setRevokingDeviceId(targetId);
    try {
      await onRevokeMobileDevice(targetId);
    } finally {
      if (mountedRef.current) {
        setRevokingDeviceId(null);
        setConfirmRevokeDevice(null);
      }
    }
  };

  const handleConfirmRevokeAll = async (): Promise<void> => {
    if (!onRevokeAllMobileDevices || revokingAllDevices) {
      return;
    }
    setRevokingAllDevices(true);
    try {
      await onRevokeAllMobileDevices();
    } finally {
      if (mountedRef.current) {
        setRevokingAllDevices(false);
        setConfirmRevokeAllOpen(false);
      }
    }
  };

  const handleToggleKeepAwake = async (enable: boolean): Promise<void> => {
    if (!onSetMacKeepAwake || isKeepAwakeBusy) {
      return;
    }
    setLocalBusyKeepAwake(true);
    try {
      await onSetMacKeepAwake(
        enable
          ? { enabled: true, durationMinutes: DEFAULT_KEEP_AWAKE_MINUTES }
          : { enabled: false },
      );
    } finally {
      if (mountedRef.current) {
        setLocalBusyKeepAwake(false);
      }
    }
  };

  const handleWakeDisplay = async (): Promise<void> => {
    if (!onWakeMacDisplay || isWakeDisplayBusy) {
      return;
    }
    setLocalBusyWakeDisplay(true);
    try {
      await onWakeMacDisplay();
    } finally {
      if (mountedRef.current) {
        setLocalBusyWakeDisplay(false);
      }
    }
  };

  const handleRefreshSystem = async (): Promise<void> => {
    if (!onRefreshMacSystemStatus || refreshingSystem) {
      return;
    }
    setRefreshingSystem(true);
    try {
      await onRefreshMacSystemStatus();
    } finally {
      if (mountedRef.current) {
        setRefreshingSystem(false);
      }
    }
  };

  return (
    <div className="space-y-4">
      {/* Card 1: Mobile Companion Service, QR Pairing & Paired Devices */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="deviceMobile" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">
                手机联机（Spacefold Mobile）
              </h2>
            </div>
            <div className="flex items-center gap-2">
              {renderMobileCompanionBadge(mobileCompanionStatus)}
              <SpacefoldButton
                variant={mobileEnabled ? 'secondary' : 'primary'}
                size="xs"
                icon={mobileEnabled ? 'closeX' : 'broadcastScreen'}
                loading={togglingMobile}
                disabled={!onSetMobileCompanionEnabled}
                onClick={() => void handleToggleMobileCompanion()}
              >
                {mobileEnabled ? '关闭联机' : '开启联机'}
              </SpacefoldButton>
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          {!mobileEnabled ? (
            <GlassCard variant="recessed" padding="sm">
              <p className="text-xs leading-relaxed text-sf-muted">
                默认关闭。开启后仅在本机 Tailnet（<code className="font-mono text-sf-text">100.64.0.0/10</code>）内网监听{' '}
                <code className="font-mono text-sf-text">:{mobilePort}</code>，为手机端 Spacefold 提供随手传文件、跨端剪贴板同步、Mac 窗口速切、系统防休眠及 Slack / Agent IM 协作，严禁监听公网或普通局域网。
              </p>
            </GlassCard>
          ) : null}

          {mobileEnabled && (!mobileRunning || mobileCompanionStatus?.error) ? (
            <div className="flex items-start gap-2.5 rounded-xl border border-sf-amber/20 bg-[var(--sf-amber-soft)] px-3 py-2.5 text-xs text-sf-amber">
              <CosmicIcon glyph="warning" size={15} className="mt-0.5 shrink-0" />
              <div className="min-w-0 leading-relaxed">
                <p className="font-medium">未能启动 Tailnet 联机监听</p>
                <p className="mt-0.5 text-[11px] opacity-90">
                  {mobileCompanionStatus?.error ??
                    '当前未检测到可用的 Tailnet 100.x IPv4 地址，请先在「Tailnet 网络」中连接后点击刷新。'}
                </p>
              </div>
            </div>
          ) : null}

          {mobileRunning ? (
            <GlassCard variant="recessed" padding="sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-medium text-sf-text">扫码或输入配对码绑定手机</p>
                  <p className="mt-0.5 text-[11px] text-sf-muted">
                    仅监听 Tailnet{' '}
                    <code className="font-mono text-sf-text">
                      {mobileCompanionStatus?.bindHost}:{mobilePort}
                    </code>
                    {mobileCompanionStatus && mobileCompanionStatus.connectedClients > 0
                      ? ` · 当前 ${mobileCompanionStatus.connectedClients} 台实时在线`
                      : ''}
                  </p>
                </div>
                <SpacefoldButton
                  variant="primary"
                  size="sm"
                  icon="quantumKey"
                  loading={creatingPairing}
                  disabled={!onCreateMobilePairingSession}
                  onClick={() => void handleCreatePairing()}
                >
                  {activePairing ? '重新生成二维码' : '生成配对二维码'}
                </SpacefoldButton>
              </div>

              {pairingError ? (
                <div className="mt-3 rounded-xl border border-sf-crimson/20 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson">
                  {pairingError}
                </div>
              ) : null}

              {activePairing ? (
                <div className="mt-3.5 flex flex-col gap-4 border-t border-[var(--sf-border-subtle)] pt-3.5 sm:flex-row sm:items-center">
                  <div
                    className={`inline-flex shrink-0 self-start items-center justify-center rounded-xl bg-white p-3 shadow-sm ${
                      isPairingExpired ? 'opacity-45' : ''
                    }`}
                  >
                    {qrRender && qrRender.ok ? (
                      <svg
                        role="img"
                        aria-label="移动端配对二维码"
                        width={156}
                        height={156}
                        viewBox={`-4 -4 ${qrRender.size + 8} ${qrRender.size + 8}`}
                        shapeRendering="crispEdges"
                      >
                        <rect
                          x={-4}
                          y={-4}
                          width={qrRender.size + 8}
                          height={qrRender.size + 8}
                          fill="#FFFFFF"
                        />
                        <path d={qrRender.path} fill="#000000" />
                      </svg>
                    ) : (
                      <div className="flex h-[156px] w-[156px] items-center justify-center text-center text-xs text-sf-crimson">
                        {qrRender && !qrRender.ok ? qrRender.message : '二维码不可用'}
                      </div>
                    )}
                  </div>

                  <div className="min-w-0 flex-1 space-y-2.5">
                    <div>
                      <p className="text-[11px] text-sf-muted">6 位一次性配对码</p>
                      <div className="mt-1 flex flex-wrap items-center gap-2.5">
                        <span
                          data-testid="mobile-pairing-code"
                          className="font-mono text-2xl font-semibold tracking-[0.18em] text-sf-text sf-tabular"
                        >
                          {formatPairingCode(activePairing.code)}
                        </span>
                        <SpacefoldButton
                          variant="secondary"
                          size="xs"
                          icon="holoCopy"
                          disabled={isPairingExpired}
                          onClick={() => void handleCopyPairingCode(activePairing.code)}
                        >
                          复制配对码
                        </SpacefoldButton>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <code className="rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2 py-0.5 font-mono text-[11px] text-sf-text sf-tabular">
                        {activePairing.host}:{activePairing.port}
                      </code>
                      {isPairingExpired ? (
                        <StatusPill tone="amber" indicator="dot">
                          配对码已过期，请重新生成
                        </StatusPill>
                      ) : (
                        <StatusPill tone="emerald" indicator="dot">
                          有效剩余 {formatCountdown(remainingPairingMs)}
                        </StatusPill>
                      )}
                    </div>

                    <p className="text-[11px] leading-relaxed text-sf-muted">
                      在手机端 Spacefold → 设置（Mac 联机配对）中扫码或输入配对码即可一次绑定（覆盖随手传、剪贴板、切窗、保活与 Slack 收件箱，仅走 Tailnet 100.x 内网）。
                    </p>
                  </div>
                </div>
              ) : null}
            </GlassCard>
          ) : null}

          {mobileEnabled || pairedDevices.length > 0 ? (
            <GlassCard variant="recessed" padding="sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <p className="text-xs font-medium text-sf-text">已配对设备</p>
                  <StatusPill tone="neutral" indicator="none">
                    {pairedDevices.length} 台
                  </StatusPill>
                </div>
                {pairedDevices.length > 0 ? (
                  <SpacefoldButton
                    variant="danger"
                    size="xs"
                    icon="trash"
                    disabled={revokingAllDevices || !onRevokeAllMobileDevices}
                    onClick={() => setConfirmRevokeAllOpen(true)}
                  >
                    清空全部设备
                  </SpacefoldButton>
                ) : null}
              </div>

              {pairedDevices.length === 0 ? (
                <p className="mt-2 text-[11px] text-sf-muted">
                  暂无已配对的移动设备。生成配对二维码并在手机端完成绑定后会显示在此处。
                </p>
              ) : (
                <ul className="mt-2.5 divide-y divide-[var(--sf-border-subtle)]">
                  {pairedDevices.map((device) => (
                    <li
                      key={device.id}
                      className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <CosmicIcon
                          glyph="deviceMobile"
                          size={15}
                          className="shrink-0 text-sf-muted"
                        />
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-sf-text">
                            {device.name}
                          </p>
                          <p className="mt-0.5 text-[11px] text-sf-muted sf-tabular">
                            配对于 {formatDeviceTime(device.createdAt)} · 最近活跃{' '}
                            {device.lastUsedAt ? formatDeviceTime(device.lastUsedAt) : '尚未连接'}
                          </p>
                        </div>
                      </div>
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        icon="closeX"
                        title={`吊销 ${device.name}`}
                        loading={revokingDeviceId === device.id}
                        disabled={revokingAllDevices || !onRevokeMobileDevice}
                        onClick={() => setConfirmRevokeDevice(device)}
                      >
                        吊销
                      </SpacefoldButton>
                    </li>
                  ))}
                </ul>
              )}
            </GlassCard>
          ) : null}
        </div>
      </GlassCard>

      {/* Card 2: Global Clipboard Send Shortcut */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="clipboard" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">
                全局一键发剪贴板到手机
              </h2>
            </div>
            <StatusPill tone="neutral" indicator="none">
              <ShortcutKeys shortcut={shortcutLabel} formatted />
            </StatusPill>
          </div>
        }
      >
        <GlassCard variant="recessed" padding="sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-sf-text">
                在任意 Mac 应用中一键推送剪贴板
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-sf-muted">
                按下{' '}
                <kbd
                  data-testid="mobile-clipboard-shortcut-kbd"
                  className="inline-flex items-center rounded-md border border-[var(--sf-border-strong)] bg-sf-elevated px-1.5 py-0.5 text-[11px] font-medium text-sf-text"
                >
                  <ShortcutKeys shortcut={shortcutLabel} formatted />
                </kbd>{' '}
                （<code className="font-mono text-sf-text">{shortcutRaw}</code>）即可立即把当前剪贴板中的文本、链接或图片发送到已配对手机；手机后台将弹系统通知，远控前台将展示可点击顶条。
              </p>
            </div>
          </div>
        </GlassCard>
      </GlassCard>

      {/* Card 3: Mac Battery & Keep-Awake Power Control */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="sunNova" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">
                Mac 电量与防休眠保活
              </h2>
            </div>
            <div className="flex items-center gap-2">
              {effectiveKeepAwakeActive ? (
                <StatusPill tone="emerald" indicator="pulse">
                  防休眠生效中 · 剩余 {formatKeepAwakeRemaining(effectiveKeepAwakeRemainingSec)}
                </StatusPill>
              ) : (
                <StatusPill tone="neutral" indicator="dot">
                  跟随系统休眠
                </StatusPill>
              )}
              {onRefreshMacSystemStatus ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="orbitalSync"
                  loading={refreshingSystem}
                  aria-label="刷新 Mac 电源状态"
                  title="刷新电量与防休眠状态"
                  onClick={() => void handleRefreshSystem()}
                />
              ) : null}
            </div>
          </div>
        }
      >
        <div className="space-y-3">
          {macSystemError ? (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-sf-crimson/20 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson">
              <span className="min-w-0 truncate">{macSystemError}</span>
              {onRefreshMacSystemStatus ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  loading={refreshingSystem}
                  onClick={() => void handleRefreshSystem()}
                >
                  重试
                </SpacefoldButton>
              ) : null}
            </div>
          ) : null}

          <GlassCard variant="recessed" padding="sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs font-medium text-sf-text">本机电量与防休眠控制</p>
                  {batterySummary ? (
                    <StatusPill tone={batterySummary.tone} indicator="dot">
                      {batterySummary.primary}
                    </StatusPill>
                  ) : (
                    <StatusPill tone="neutral" indicator="none">
                      正在读取电量…
                    </StatusPill>
                  )}
                </div>
                <p className="text-[11px] leading-relaxed text-sf-muted">
                  {batterySummary
                    ? `${batterySummary.detail}。`
                    : '获取本机电源状态后可实时查看电量。'}
                  开启防休眠后将通过系统 <code className="font-mono text-sf-text">powerSaveBlocker</code> 保持屏幕与网络唤醒，手机端远程控制菜单亦可同步开关。
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {effectiveKeepAwakeActive ? (
                  <SpacefoldButton
                    variant="secondary"
                    size="sm"
                    icon="moonPhase"
                    loading={isKeepAwakeBusy}
                    disabled={!onSetMacKeepAwake}
                    onClick={() => void handleToggleKeepAwake(false)}
                  >
                    关闭防休眠
                  </SpacefoldButton>
                ) : (
                  <SpacefoldButton
                    variant="primary"
                    size="sm"
                    icon="sunNova"
                    loading={isKeepAwakeBusy}
                    disabled={!onSetMacKeepAwake}
                    onClick={() => void handleToggleKeepAwake(true)}
                  >
                    保持亮屏 2h
                  </SpacefoldButton>
                )}
                {onWakeMacDisplay ? (
                  <SpacefoldButton
                    variant="secondary"
                    size="sm"
                    icon="pulsarOps"
                    loading={isWakeDisplayBusy}
                    onClick={() => void handleWakeDisplay()}
                  >
                    立即亮屏
                  </SpacefoldButton>
                ) : null}
              </div>
            </div>
          </GlassCard>
        </div>
      </GlassCard>

      {/* Card 4: Mobile Window Control Accessibility Permission Guidance */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="daemonShield" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">
                移动窗口控制辅助功能
              </h2>
            </div>
            {macSystemStatus?.accessibilityGranted === true ? (
              <StatusPill tone="emerald" indicator="dot">
                已授权
              </StatusPill>
            ) : macSystemStatus?.accessibilityGranted === false ? (
              <StatusPill tone="amber" indicator="dot">
                需授权 Spacefold Desk
              </StatusPill>
            ) : (
              <StatusPill tone={mobileRunning ? 'amber' : 'neutral'} indicator="dot">
                {mobileRunning ? '需授权 Spacefold Desk' : '联机开启后生效'}
              </StatusPill>
            )}
          </div>
        }
      >
        <GlassCard variant="recessed" padding="sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-xs font-medium text-sf-text">
                {macSystemStatus?.accessibilityGranted === true ? (
                  <>
                    <strong className="font-semibold">Spacefold Desk</strong> 已获得 macOS 辅助功能权限
                  </>
                ) : (
                  <>
                    为 <strong className="font-semibold">Spacefold Desk</strong> 开启 macOS 辅助功能权限
                  </>
                )}
              </p>
              <p className="text-[11px] leading-relaxed text-sf-muted">
                {macSystemStatus?.accessibilityGranted === true ? (
                  <>
                    手机端「Mac 窗口速切与窗口自适应排版」已就绪，可直接通过系统 Accessibility API 调度前置窗口（独立于远程桌面核心{' '}
                    <code className="font-mono text-sf-text">RustDesk / SpacefoldHost.app</code>）。
                  </>
                ) : (
                  <>
                    手机端「Mac 窗口速切与窗口自适应排版」由本应用直接通过系统 Accessibility API 调度前置窗口，因此需要在「隐私与安全性 → 辅助功能」中勾选{' '}
                    <code className="font-mono text-sf-text">Spacefold Desk</code>（独立于远程桌面核心{' '}
                    <code className="font-mono text-sf-text">RustDesk / SpacefoldHost.app</code>）。
                  </>
                )}
              </p>
            </div>
            {onOpenMacPrivacySettings ? (
              <SpacefoldButton
                variant={macSystemStatus?.accessibilityGranted === true ? 'ghost' : 'secondary'}
                size="xs"
                icon="externalLink"
                onClick={() => void onOpenMacPrivacySettings('accessibility')}
              >
                {macSystemStatus?.accessibilityGranted === true ? '系统设置' : '前往辅助功能设置'}
              </SpacefoldButton>
            ) : null}
          </div>
        </GlassCard>
      </GlassCard>

      {confirmRevokeDevice ? (
        <SpacefoldModal
          title="确认吊销该移动设备？"
          subtitle={confirmRevokeDevice.name}
          busy={revokingDeviceId === confirmRevokeDevice.id}
          onClose={() => {
            if (revokingDeviceId !== confirmRevokeDevice.id) {
              setConfirmRevokeDevice(null);
            }
          }}
          maxWidthClass="max-w-md"
          footer={
            <>
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={revokingDeviceId === confirmRevokeDevice.id}
                onClick={() => setConfirmRevokeDevice(null)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                variant="danger"
                size="sm"
                icon="trash"
                loading={revokingDeviceId === confirmRevokeDevice.id}
                onClick={() => void handleConfirmRevokeDevice()}
              >
                确认吊销
              </SpacefoldButton>
            </>
          }
        >
          <p className="text-xs leading-relaxed text-sf-muted">
            吊销后设备「
            <strong className="font-medium text-sf-text">{confirmRevokeDevice.name}</strong>
            」的访问令牌将立刻作废并返回 <code className="font-mono text-sf-text">401</code>
            ，下次连接需重新扫码或输入 6 位配对码完成绑定。
          </p>
        </SpacefoldModal>
      ) : null}

      {confirmRevokeAllOpen ? (
        <SpacefoldModal
          title="确认清空全部已配对设备？"
          subtitle={`共 ${pairedDevices.length} 台设备将立即失效`}
          busy={revokingAllDevices}
          onClose={() => {
            if (!revokingAllDevices) {
              setConfirmRevokeAllOpen(false);
            }
          }}
          maxWidthClass="max-w-md"
          footer={
            <>
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={revokingAllDevices}
                onClick={() => setConfirmRevokeAllOpen(false)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                variant="danger"
                size="sm"
                icon="trash"
                loading={revokingAllDevices}
                onClick={() => void handleConfirmRevokeAll()}
              >
                确认清空
              </SpacefoldButton>
            </>
          }
        >
          <p className="text-xs leading-relaxed text-sf-muted">
            清空后所有已绑定手机的访问令牌将立刻作废并返回{' '}
            <code className="font-mono text-sf-text">401</code>，下次连接需重新扫码或输入 6 位配对码完成绑定。
          </p>
        </SpacefoldModal>
      ) : null}
    </div>
  );
}
