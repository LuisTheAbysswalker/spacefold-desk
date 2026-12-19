import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import type {
  MacPrivacyPane,
  RustDeskAccessConfig,
  RustDeskStatus,
  TailscaleState,
  UpdateRustDeskAccessConfigInput,
  UpdateRustDeskAccessConfigResult,
} from '../../../../shared/types';
import {
  CosmicIcon,
  GlassCard,
  SpacefoldButton,
  StatusPill,
} from '../../../components/ui';
import { formatRustDeskEngineLabel } from '../../../lib/bridge';

const TAILNET_IPV4_CIDR = '100.64.0.0/10';

function isValidWhitelistToken(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  if (!/^[0-9a-fA-F.:/]+$/.test(trimmed)) return false;
  const slashIdx = trimmed.indexOf('/');
  const addr = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
  const prefixRaw = slashIdx === -1 ? null : trimmed.slice(slashIdx + 1);
  if (slashIdx !== -1 && trimmed.indexOf('/', slashIdx + 1) !== -1) return false;

  const isV4 =
    /^(\d{1,3}\.){3}\d{1,3}$/.test(addr) && addr.split('.').every((p) => Number(p) <= 255);
  const isV6 = addr.includes(':') && /^[0-9a-fA-F:]+$/.test(addr);
  if (!isV4 && !isV6) return false;
  if (prefixRaw === null) return true;
  if (!/^\d{1,3}$/.test(prefixRaw)) return false;
  const prefix = Number(prefixRaw);
  return isV4 ? prefix >= 0 && prefix <= 32 : prefix >= 0 && prefix <= 128;
}

function isTailnetIpv4Literal(ip: string): boolean {
  const match = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!match) return false;
  const b = Number(match[1]);
  const c = Number(match[2]);
  const d = Number(match[3]);
  return b >= 64 && b <= 127 && c <= 255 && d <= 255;
}

export interface RemoteSettingsSectionProps {
  readonly rustDeskStatus: RustDeskStatus | null;
  readonly rustDeskAccessConfig?: RustDeskAccessConfig | null;
  readonly tailscaleState: TailscaleState | { readonly status: 'loading' };
  readonly refreshing: boolean;
  readonly busyRustDeskAction: boolean;
  readonly busyRustDeskAccessConfig?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onInstallEmbeddedRustDeskHost: () => Promise<void>;
  readonly onRestartRustDeskHost: () => Promise<void>;
  readonly onRequestUninstallEmbeddedRustDeskHost: () => void;
  readonly onUpdateRustDeskAccessConfig?: (
    input: UpdateRustDeskAccessConfigInput,
  ) => Promise<UpdateRustDeskAccessConfigResult>;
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
  rustDeskAccessConfig,
  tailscaleState,
  refreshing,
  busyRustDeskAction,
  busyRustDeskAccessConfig = false,
  onRefresh,
  onInstallEmbeddedRustDeskHost,
  onRestartRustDeskHost,
  onRequestUninstallEmbeddedRustDeskHost,
  onUpdateRustDeskAccessConfig,
  onOpenMacPrivacySettings,
  onRevealRustDeskHostInFinder,
}: RemoteSettingsSectionProps): ReactElement {
  const [directServerDraft, setDirectServerDraft] = useState<boolean>(
    rustDeskAccessConfig?.directServerEnabled ?? false,
  );
  const [whitelistDraft, setWhitelistDraft] = useState<string[]>(
    rustDeskAccessConfig?.ipWhitelist ?? [],
  );
  const [newEntryInput, setNewEntryInput] = useState<string>('');
  const [inputError, setInputError] = useState<string | null>(null);

  const hasAccessConfig = rustDeskAccessConfig !== null;
  const savedDirectServer = rustDeskAccessConfig?.directServerEnabled ?? false;
  const savedWhitelistKey = (rustDeskAccessConfig?.ipWhitelist ?? []).join(',');

  // Depend on primitive config values (not the object reference) so background status refreshes
  // with unchanged saved values never discard the user's unsaved whitelist draft.
  useEffect(() => {
    if (!hasAccessConfig) return;
    setDirectServerDraft(savedDirectServer);
    setWhitelistDraft(savedWhitelistKey.length > 0 ? savedWhitelistKey.split(',') : []);
    setInputError(null);
  }, [hasAccessConfig, savedDirectServer, savedWhitelistKey]);

  const tailnetPeers = useMemo(
    () => (tailscaleState.status === 'ready' ? tailscaleState.peers : []),
    [tailscaleState],
  );

  const peerLabelByIp = useMemo(() => {
    const map = new Map<string, string>();
    for (const peer of tailnetPeers) {
      if (peer.ip) {
        map.set(peer.ip, peer.hostName);
      }
    }
    return map;
  }, [tailnetPeers]);

  const hasTailnetCidr = whitelistDraft.includes(TAILNET_IPV4_CIDR);
  const accessDirty = Boolean(
    rustDeskAccessConfig &&
      (directServerDraft !== rustDeskAccessConfig.directServerEnabled ||
        whitelistDraft.join(',') !== rustDeskAccessConfig.ipWhitelist.join(',')),
  );

  const addWhitelistEntries = useCallback((rawText: string): void => {
    const tokens = rawText
      .split(/[\s,;]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (tokens.length === 0) return;

    const invalid = tokens.find((token) => !isValidWhitelistToken(token));
    if (invalid) {
      setInputError(`格式无效：${invalid}（请输入合法 IPv4 / IPv6 或 CIDR，如 100.64.0.0/10）`);
      return;
    }

    setInputError(null);
    setWhitelistDraft((prev) => {
      const next = [...prev];
      for (const token of tokens) {
        if (!next.includes(token)) {
          next.push(token);
        }
      }
      return next;
    });
    setNewEntryInput('');
  }, []);

  const removeWhitelistEntry = useCallback((target: string): void => {
    setInputError(null);
    setWhitelistDraft((prev) => prev.filter((item) => item !== target));
  }, []);

  const handleResetAccessDraft = useCallback((): void => {
    if (!rustDeskAccessConfig) return;
    setDirectServerDraft(rustDeskAccessConfig.directServerEnabled);
    setWhitelistDraft([...rustDeskAccessConfig.ipWhitelist]);
    setNewEntryInput('');
    setInputError(null);
  }, [rustDeskAccessConfig]);

  const handleSaveAccessConfig = useCallback(async (): Promise<void> => {
    if (!onUpdateRustDeskAccessConfig) return;
    const finalWhitelist = [...whitelistDraft];
    const pendingText = newEntryInput.trim();
    if (pendingText.length > 0) {
      const tokens = pendingText
        .split(/[\s,;]+/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      const invalid = tokens.find((token) => !isValidWhitelistToken(token));
      if (invalid) {
        setInputError(`格式无效：${invalid}（请输入合法 IPv4 / IPv6 或 CIDR，如 100.64.0.0/10）`);
        return;
      }
      for (const token of tokens) {
        if (!finalWhitelist.includes(token)) {
          finalWhitelist.push(token);
        }
      }
      setWhitelistDraft(finalWhitelist);
      setNewEntryInput('');
    }
    setInputError(null);
    await onUpdateRustDeskAccessConfig({
      directServerEnabled: directServerDraft,
      ipWhitelist: finalWhitelist,
    });
  }, [directServerDraft, newEntryInput, onUpdateRustDeskAccessConfig, whitelistDraft]);

  const rdEmbeddedRunning =
    rustDeskStatus?.engine === 'embedded-host' && Boolean(rustDeskStatus.port21118Listening);
  const rdEmbeddedInstalled = Boolean(rustDeskStatus?.embeddedDaemonInstalled);
  const installedHostVersion = rustDeskStatus?.installedHostVersion ?? null;
  const bundledHostVersion = rustDeskStatus?.bundledHostVersion ?? null;
  const sameVersionNewBuild = Boolean(
    rdEmbeddedInstalled &&
      bundledHostVersion &&
      installedHostVersion &&
      bundledHostVersion === installedHostVersion &&
      rustDeskStatus?.bundledHostBuildMismatch,
  );
  const hostUpgradeAvailable = Boolean(
    rdEmbeddedInstalled &&
      bundledHostVersion &&
      installedHostVersion &&
      (bundledHostVersion !== installedHostVersion || rustDeskStatus?.bundledHostBuildMismatch),
  );
  const showRdInstallButton = !rdEmbeddedRunning || hostUpgradeAvailable;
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
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <p className="text-xs font-semibold text-sf-text">
                {formatRustDeskEngineLabel(rustDeskStatus?.engine ?? 'none')}
                {installedHostVersion ? ` v${installedHostVersion}` : ''}
              </p>
              {hostUpgradeAvailable ? (
                <StatusPill tone="amber" size="sm">
                  {sameVersionNewBuild ? '发现新版构建' : `可升级至 v${bundledHostVersion}`}
                </StatusPill>
              ) : null}
            </div>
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

        {/* Direct IP access & IP whitelist management (RustDesk2.toml) */}
        {rustDeskAccessConfig && onUpdateRustDeskAccessConfig ? (
          <GlassCard variant="recessed" padding="sm">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs font-medium text-sf-text">直连访问与 IP 白名单</p>
                  <StatusPill
                    tone={whitelistDraft.length > 0 ? 'emerald' : 'neutral'}
                    indicator="dot"
                    size="sm"
                  >
                    {whitelistDraft.length > 0
                      ? `白名单已启用（${whitelistDraft.length} 项）`
                      : '未限制来源 IP'}
                  </StatusPill>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-sf-text">
                  <input
                    type="checkbox"
                    aria-label="开启 21118 直连 IP 访问"
                    checked={directServerDraft}
                    disabled={busyRustDeskAccessConfig}
                    onChange={(e) => setDirectServerDraft(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-current"
                  />
                  <span>开启直连 IP 访问（:21118）</span>
                </label>
              </div>

              <p className="text-[11px] leading-relaxed text-sf-muted">
                控制哪些设备 IP 或网段允许通过 <code className="font-mono text-sf-text">:21118</code>{' '}
                直连本机远控核心。若手机更换包名或重登导致 Tailnet IP 变动，可在此一键放行新节点，或直接放行整个{' '}
                <code className="font-mono text-sf-text">{TAILNET_IPV4_CIDR}</code> 私有网段。
              </p>

              {/* Quick allow Tailnet CIDR & discovered Tailscale peers */}
              <div className="space-y-1.5">
                <p className="text-[10.5px] font-medium text-sf-muted">快捷放行 Tailnet</p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busyRustDeskAccessConfig || hasTailnetCidr}
                    onClick={() => addWhitelistEntries(TAILNET_IPV4_CIDR)}
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition-colors ${
                      hasTailnetCidr
                        ? 'border-sf-emerald/25 bg-[var(--sf-emerald-soft)] text-sf-emerald'
                        : 'border-[var(--sf-border)] bg-sf-elevated text-sf-text hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft'
                    }`}
                  >
                    <span>
                      {hasTailnetCidr
                        ? `✓ 已放行整个 Tailnet (${TAILNET_IPV4_CIDR})`
                        : `+ 放行整个 Tailnet (${TAILNET_IPV4_CIDR})`}
                    </span>
                  </button>

                  {tailnetPeers.map((peer) => {
                    if (!peer.ip) return null;
                    const exactIncluded = whitelistDraft.includes(peer.ip);
                    const coveredByCidr = hasTailnetCidr && isTailnetIpv4Literal(peer.ip);
                    const covered = exactIncluded || coveredByCidr;
                    return (
                      <button
                        key={peer.id}
                        type="button"
                        disabled={busyRustDeskAccessConfig || exactIncluded}
                        onClick={() => addWhitelistEntries(peer.ip)}
                        title={
                          exactIncluded
                            ? '该节点 IP 已在白名单中'
                            : coveredByCidr
                              ? '已由 100.64.0.0/10 覆盖，也可点击单独加入'
                              : `将 ${peer.hostName} (${peer.ip}) 加入白名单`
                        }
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition-colors ${
                          covered
                            ? 'border-sf-emerald/25 bg-[var(--sf-emerald-soft)] text-sf-emerald'
                            : 'border-[var(--sf-border)] bg-sf-elevated text-sf-text hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${
                            peer.online ? 'bg-sf-emerald' : 'bg-sf-muted/50'
                          }`}
                        />
                        <span>
                          {exactIncluded ? '✓ ' : '+ '}
                          {peer.hostName}
                        </span>
                        <span className="font-mono text-[10.5px] opacity-85">{peer.ip}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Manual IP / CIDR input */}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label="添加远控白名单 IP 或 CIDR"
                  value={newEntryInput}
                  disabled={busyRustDeskAccessConfig}
                  onChange={(e) => {
                    setNewEntryInput(e.target.value);
                    if (inputError) setInputError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      addWhitelistEntries(newEntryInput);
                    }
                  }}
                  placeholder="手动输入 IPv4 / IPv6 或 CIDR（如 100.64.0.10，支持逗号分隔）"
                  className="sf-input h-8 min-w-[220px] flex-1 rounded-lg px-2.5 font-mono text-xs placeholder:font-sans"
                />
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="plus"
                  disabled={busyRustDeskAccessConfig || newEntryInput.trim().length === 0}
                  onClick={() => addWhitelistEntries(newEntryInput)}
                >
                  添加到白名单
                </SpacefoldButton>
              </div>

              {inputError ? (
                <p
                  role="alert"
                  className="rounded-lg border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-2.5 py-1.5 text-[11px] text-sf-crimson"
                >
                  {inputError}
                </p>
              ) : null}

              {/* Configured whitelist entries */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10.5px] font-medium text-sf-muted">
                    当前允许列表（留空则不限制来源 IP）
                  </span>
                  {whitelistDraft.length > 0 ? (
                    <button
                      type="button"
                      disabled={busyRustDeskAccessConfig}
                      onClick={() => {
                        setInputError(null);
                        setWhitelistDraft([]);
                      }}
                      className="text-[11px] text-sf-muted transition-colors hover:text-sf-text"
                    >
                      清空列表
                    </button>
                  ) : null}
                </div>

                {whitelistDraft.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-[var(--sf-border)] bg-sf-surface px-3 py-2 text-[11px] text-sf-muted">
                    当前未配置 IP 白名单，任意可访问 :21118 端口的来源 IP 均可发起连接（仍需远控密码或确认）。
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {whitelistDraft.map((entry) => {
                      const peerName = peerLabelByIp.get(entry);
                      const hint =
                        entry === TAILNET_IPV4_CIDR
                          ? 'Tailnet 全网段'
                          : peerName
                            ? peerName
                            : null;
                      return (
                        <span
                          key={entry}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-elevated py-0.5 pl-2 pr-1 text-[11px] text-sf-text"
                        >
                          <code className="font-mono">{entry}</code>
                          {hint ? (
                            <span className="text-[10px] text-sf-muted">· {hint}</span>
                          ) : null}
                          <button
                            type="button"
                            disabled={busyRustDeskAccessConfig}
                            aria-label={`移除白名单 ${entry}`}
                            onClick={() => removeWhitelistEntry(entry)}
                            className="rounded p-0.5 text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text"
                          >
                            <CosmicIcon glyph="closeX" size={11} />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Footer: config path + save/reload */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sf-border-subtle)] pt-2.5">
                <span className="min-w-0 truncate font-mono text-[10.5px] text-sf-muted">
                  配置文件：{rustDeskAccessConfig.configPath}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {accessDirty ? (
                    <SpacefoldButton
                      variant="ghost"
                      size="xs"
                      disabled={busyRustDeskAccessConfig}
                      onClick={handleResetAccessDraft}
                    >
                      还原
                    </SpacefoldButton>
                  ) : null}
                  <SpacefoldButton
                    variant="primary"
                    size="xs"
                    icon="checkMark"
                    loading={busyRustDeskAccessConfig}
                    disabled={!accessDirty && newEntryInput.trim().length === 0}
                    onClick={() => void handleSaveAccessConfig()}
                  >
                    保存并立即生效
                  </SpacefoldButton>
                </div>
              </div>
            </div>
          </GlassCard>
        ) : null}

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
              {hostUpgradeAvailable
                ? sameVersionNewBuild
                  ? `升级内置核心至 v${bundledHostVersion}（新版构建）`
                  : `升级内置核心至 v${bundledHostVersion}`
                : rdEmbeddedInstalled
                  ? '启动 / 修复内置核心'
                  : '安装内置远控核心'}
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
