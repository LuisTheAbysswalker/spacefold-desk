import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  DEFAULT_DESKTOP_UPDATE_FEED_URL,
  DEFAULT_LOCAL_IM_URL,
  DEFAULT_SEND_CLIPBOARD_SHORTCUT,
  DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT,
  validateLocalImUrl,
  type DesktopUpdateStatus,
  type LocalImServiceStatus,
  type LocalImStatus,
  type ThemeMode,
} from '../../../../shared/types';
import {
  CosmicIcon,
  GlassCard,
  SpacefoldButton,
  SpacefoldOrb,
  SpacefoldProgressBar,
  StatusPill,
} from '../../../components/ui';
import { formatRelativeTime, getBridgeState, getErrorMessage } from '../../../lib/bridge';
import { formatShortcutLabel } from '../../../lib/shortcuts';

export interface GeneralSettingsSectionProps {
  readonly theme: ThemeMode;
  readonly sshFontSize: number;
  readonly trayShortcut?: string;
  readonly sendClipboardShortcut?: string;
  readonly vaultQuickAccessShortcut?: string;
  readonly onChangeTheme: (theme: ThemeMode) => Promise<void>;
  readonly onChangeSshFontSize?: (size: number) => Promise<void>;
  readonly onSetVaultQuickAccessShortcut?: (shortcut: string) => Promise<void>;
  readonly desktopUpdateStatus?: DesktopUpdateStatus | null;
  readonly onCheckDesktopUpdates?: () => Promise<void>;
  readonly onInstallDesktopUpdate?: () => Promise<void>;
  readonly onCancelDesktopUpdate?: () => Promise<void>;
  readonly onSetDesktopUpdateFeedUrl?: (feedUrl: string) => Promise<void>;
  readonly onOpenExternalUrl?: (url: string) => Promise<void>;
}

const THEME_OPTIONS: readonly {
  readonly id: ThemeMode;
  readonly label: string;
  readonly desc: string;
}[] = [
  { id: 'dark', label: '深空暗夜', desc: '液态黑曜磨砂 + 3D 银白虫洞' },
  { id: 'light', label: '星昼浅色', desc: '通透瓷白磨砂 + 水墨黑曜奇点' },
  { id: 'system', label: '跟随系统', desc: '随 macOS 外观自动实时过渡' },
];

function formatBytesCompact(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) {
    return '';
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function GeneralSettingsSection({
  theme,
  sshFontSize,
  trayShortcut = 'CommandOrControl+Shift+S',
  sendClipboardShortcut = DEFAULT_SEND_CLIPBOARD_SHORTCUT,
  vaultQuickAccessShortcut = DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT,
  onChangeTheme,
  onChangeSshFontSize,
  onSetVaultQuickAccessShortcut,
  desktopUpdateStatus,
  onCheckDesktopUpdates,
  onInstallDesktopUpdate,
  onCancelDesktopUpdate,
  onSetDesktopUpdateFeedUrl,
  onOpenExternalUrl,
}: GeneralSettingsSectionProps): ReactElement {
  const [feedEditorOpen, setFeedEditorOpen] = useState(false);
  const [feedDraft, setFeedDraft] = useState(desktopUpdateStatus?.customFeedUrl ?? '');
  const [savingFeed, setSavingFeed] = useState(false);

  const [vaultShortcutDraft, setVaultShortcutDraft] = useState(vaultQuickAccessShortcut);
  const [savingVaultShortcut, setSavingVaultShortcut] = useState(false);
  const [vaultShortcutFeedback, setVaultShortcutFeedback] = useState<{
    readonly tone: 'neutral' | 'error';
    readonly text: string;
  } | null>(null);

  // Agent IM (local-im-agent) loopback connection & local daemon launcher state
  const [imStatus, setImStatus] = useState<LocalImStatus | null>(null);
  const [imService, setImService] = useState<LocalImServiceStatus | null>(null);
  const [imEnabledDraft, setImEnabledDraft] = useState(true);
  const [imUrlDraft, setImUrlDraft] = useState(DEFAULT_LOCAL_IM_URL);
  const [imProjectDraft, setImProjectDraft] = useState('');
  const [imTokenDraft, setImTokenDraft] = useState('');
  const [imSaving, setImSaving] = useState(false);
  const [imReconnecting, setImReconnecting] = useState(false);
  const [imServiceBusy, setImServiceBusy] = useState(false);
  const [imLogsOpen, setImLogsOpen] = useState(false);
  const [imLogsLoading, setImLogsLoading] = useState(false);
  const [imLogPath, setImLogPath] = useState<string | null>(null);
  const [imLogs, setImLogs] = useState<string[]>([]);
  const [imFeedback, setImFeedback] = useState<{
    readonly tone: 'neutral' | 'error';
    readonly text: string;
  } | null>(null);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const bridge = getBridgeState();
    if (bridge.status !== 'available' || !bridge.api.im) {
      return;
    }
    let active = true;
    void bridge.api.im
      .getStatus()
      .then((status) => {
        if (!active) return;
        setImStatus(status);
        setImEnabledDraft(status.enabled ?? true);
        setImUrlDraft(status.url || DEFAULT_LOCAL_IM_URL);
      })
      .catch(() => undefined);

    void bridge.api.im
      .getServiceStatus?.()
      .then((svc) => {
        if (!active) return;
        setImService(svc);
        setImProjectDraft(svc.projectPath);
      })
      .catch(() => undefined);

    const unsubscribe = bridge.api.im.onEvent((event) => {
      if (!active) return;
      if (event.type === 'im_status') {
        setImStatus(event.status);
      } else if (event.type === 'im_service') {
        setImService(event.service);
        setImProjectDraft(event.service.projectPath);
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const handleToggleImEnabled = async (): Promise<void> => {
    const bridge = getBridgeState();
    if (bridge.status !== 'available' || !bridge.api.im || imSaving) return;
    const nextEnabled = !imEnabledDraft;
    setImEnabledDraft(nextEnabled);
    setImSaving(true);
    setImFeedback(null);
    try {
      const res = await bridge.api.im.updateConfig({ enabled: nextEnabled });
      if (!mountedRef.current) return;
      if (res.ok) {
        setImStatus(res.status);
        setImEnabledDraft(res.status.enabled ?? nextEnabled);
        setImFeedback({
          tone: 'neutral',
          text: nextEnabled ? '已启用 Agent IM 自动连接' : '已停用 Agent IM 连接',
        });
      } else {
        setImEnabledDraft(!nextEnabled);
        setImFeedback({ tone: 'error', text: res.message });
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setImEnabledDraft(!nextEnabled);
      setImFeedback({ tone: 'error', text: getErrorMessage(err, '切换 Agent IM 状态失败') });
    } finally {
      if (mountedRef.current) {
        setImSaving(false);
      }
    }
  };

  const handleSaveImConfig = async (): Promise<void> => {
    const bridge = getBridgeState();
    if (bridge.status !== 'available' || !bridge.api.im || imSaving) return;
    const urlCheck = validateLocalImUrl(imUrlDraft);
    if (!urlCheck.ok) {
      setImFeedback({ tone: 'error', text: urlCheck.message });
      return;
    }
    setImSaving(true);
    setImFeedback(null);
    try {
      const trimmedToken = imTokenDraft.trim();
      const res = await bridge.api.im.updateConfig({
        enabled: imEnabledDraft,
        url: urlCheck.normalizedUrl,
        ...(trimmedToken.length > 0 ? { token: trimmedToken } : {}),
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        setImStatus(res.status);
        setImUrlDraft(res.status.url);
        setImTokenDraft('');
        setImFeedback({
          tone: 'neutral',
          text: trimmedToken.length > 0 ? '连接地址与加密令牌已保存' : '连接配置已保存',
        });
      } else {
        setImFeedback({ tone: 'error', text: res.message });
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setImFeedback({ tone: 'error', text: getErrorMessage(err, '保存 Agent IM 配置失败') });
    } finally {
      if (mountedRef.current) {
        setImSaving(false);
      }
    }
  };

  const handleClearImToken = async (): Promise<void> => {
    const bridge = getBridgeState();
    if (bridge.status !== 'available' || !bridge.api.im || imSaving) return;
    setImSaving(true);
    setImFeedback(null);
    try {
      const res = await bridge.api.im.updateConfig({ token: null });
      if (!mountedRef.current) return;
      if (res.ok) {
        setImStatus(res.status);
        setImTokenDraft('');
        setImFeedback({ tone: 'neutral', text: '已清除本地加密令牌' });
      } else {
        setImFeedback({ tone: 'error', text: res.message });
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setImFeedback({ tone: 'error', text: getErrorMessage(err, '清除令牌失败') });
    } finally {
      if (mountedRef.current) {
        setImSaving(false);
      }
    }
  };

  const handleReconnectIm = async (): Promise<void> => {
    const bridge = getBridgeState();
    if (bridge.status !== 'available' || !bridge.api.im || imReconnecting) return;
    setImReconnecting(true);
    setImFeedback(null);
    try {
      const next = await bridge.api.im.reconnect();
      if (!mountedRef.current) return;
      setImStatus(next);
      const svc = await bridge.api.im.getServiceStatus?.().catch(() => null);
      if (!mountedRef.current) return;
      if (svc) setImService(svc);
      setImFeedback({
        tone: next.connected ? 'neutral' : 'error',
        text: next.connected
          ? '已重新连接本地 Agent IM 服务'
          : (next.error ?? '未能连接到本地 Agent IM 服务'),
      });
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setImFeedback({ tone: 'error', text: getErrorMessage(err, '重连失败') });
    } finally {
      if (mountedRef.current) {
        setImReconnecting(false);
      }
    }
  };

  const handlePickImProjectDir = async (): Promise<void> => {
    const bridge = getBridgeState();
    if (bridge.status !== 'available' || !bridge.api.im?.pickProjectDir || imServiceBusy) return;
    setImFeedback(null);
    try {
      const res = await bridge.api.im.pickProjectDir();
      if (!mountedRef.current || res.canceled) return;
      setImService(res.service);
      setImProjectDraft(res.service.projectPath);
      setImFeedback({
        tone: res.service.projectValid ? 'neutral' : 'error',
        text: res.service.projectValid
          ? 'local-im-agent 项目目录已绑定，可直接一键启动服务'
          : (res.service.projectError ?? '所选目录校验未通过'),
      });
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setImFeedback({ tone: 'error', text: getErrorMessage(err, '选择项目目录失败') });
    }
  };

  const handleSaveImProjectDir = async (nextPath: string): Promise<void> => {
    const bridge = getBridgeState();
    if (bridge.status !== 'available' || !bridge.api.im?.setProjectDir || imSaving) return;
    setImSaving(true);
    setImFeedback(null);
    try {
      const res = await bridge.api.im.setProjectDir(nextPath);
      if (!mountedRef.current) return;
      if (res.ok) {
        setImService(res.service);
        setImProjectDraft(res.service.projectPath);
        setImFeedback({
          tone: res.service.projectPath && !res.service.projectValid ? 'error' : 'neutral',
          text: res.message ?? '项目目录已更新',
        });
      } else {
        setImFeedback({ tone: 'error', text: res.message });
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setImFeedback({ tone: 'error', text: getErrorMessage(err, '保存项目目录失败') });
    } finally {
      if (mountedRef.current) {
        setImSaving(false);
      }
    }
  };

  const handleLoadImLogs = async (): Promise<void> => {
    const bridge = getBridgeState();
    if (bridge.status !== 'available' || !bridge.api.im?.getServiceLogs) return;
    setImLogsLoading(true);
    try {
      const res = await bridge.api.im.getServiceLogs(80);
      if (!mountedRef.current) return;
      if (res.ok) {
        setImLogPath(res.logPath);
        setImLogs(res.lines);
      } else {
        setImFeedback({ tone: 'error', text: res.message });
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setImFeedback({ tone: 'error', text: getErrorMessage(err, '读取启动日志失败') });
    } finally {
      if (mountedRef.current) {
        setImLogsLoading(false);
      }
    }
  };

  const handleImServiceAction = async (action: 'start' | 'stop' | 'restart'): Promise<void> => {
    const bridge = getBridgeState();
    if (bridge.status !== 'available' || !bridge.api.im || imServiceBusy) return;
    setImServiceBusy(true);
    setImFeedback(null);
    try {
      // Persist unsaved manual path edit before starting
      if (
        action !== 'stop' &&
        imProjectDraft.trim() !== (imService?.projectPath ?? '') &&
        bridge.api.im.setProjectDir
      ) {
        const saved = await bridge.api.im.setProjectDir(imProjectDraft.trim());
        if (!mountedRef.current) return;
        if (saved.ok) {
          setImService(saved.service);
        }
      }
      const res =
        action === 'start'
          ? await bridge.api.im.startService()
          : action === 'stop'
            ? await bridge.api.im.stopService()
            : await bridge.api.im.restartService();
      if (!mountedRef.current) return;
      if (res.service) {
        setImService(res.service);
        setImProjectDraft(res.service.projectPath);
      }
      if (res.ok) {
        if (res.status) {
          setImStatus(res.status);
        }
        setImFeedback({ tone: 'neutral', text: res.message ?? '操作已完成' });
        if (imLogsOpen) {
          void handleLoadImLogs();
        }
      } else {
        setImFeedback({ tone: 'error', text: res.message });
        setImLogsOpen(true);
        void handleLoadImLogs();
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setImFeedback({ tone: 'error', text: getErrorMessage(err, '执行服务控制失败') });
    } finally {
      if (mountedRef.current) {
        setImServiceBusy(false);
      }
    }
  };

  const handleToggleImLogs = async (): Promise<void> => {
    const nextOpen = !imLogsOpen;
    setImLogsOpen(nextOpen);
    if (nextOpen) {
      await handleLoadImLogs();
    }
  };

  const handleRevealImProjectDir = async (): Promise<void> => {
    const bridge = getBridgeState();
    const target = imService?.projectPath || imProjectDraft.trim();
    if (bridge.status !== 'available' || !bridge.api.im?.revealLocalFile || !target) return;
    const res = await bridge.api.im.revealLocalFile(target);
    if (!mountedRef.current) return;
    if (!res.ok) {
      setImFeedback({ tone: 'error', text: res.message });
    }
  };

  const imEnabled = imStatus?.enabled ?? imEnabledDraft;
  const imStatusTone = !imEnabled
    ? 'neutral'
    : imStatus?.connected
      ? 'emerald'
      : imStatus?.error
        ? 'crimson'
        : 'amber';
  const imStatusLabel = !imEnabled
    ? '已停用'
    : imStatus?.connected
      ? '已连接'
      : imReconnecting
        ? '重连中'
        : '未连接';

  const currentCustomFeed = desktopUpdateStatus?.customFeedUrl ?? '';
  useEffect(() => {
    setFeedDraft(currentCustomFeed);
  }, [currentCustomFeed]);

  useEffect(() => {
    setVaultShortcutDraft(vaultQuickAccessShortcut);
  }, [vaultQuickAccessShortcut]);

  const handleSaveVaultShortcut = async (nextShortcut: string): Promise<void> => {
    if (!onSetVaultQuickAccessShortcut || savingVaultShortcut) return;
    setSavingVaultShortcut(true);
    setVaultShortcutFeedback(null);
    try {
      await onSetVaultQuickAccessShortcut(nextShortcut.trim());
      if (!mountedRef.current) return;
      setVaultShortcutDraft(nextShortcut.trim());
      setVaultShortcutFeedback({
        tone: 'neutral',
        text:
          nextShortcut.trim().length > 0
            ? `密码库快速访问快捷键已更新为 ${formatShortcutLabel(nextShortcut.trim())}`
            : '已禁用密码库快速访问全局快捷键',
      });
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setVaultShortcutFeedback({
        tone: 'error',
        text: getErrorMessage(err, '保存密码库快速访问快捷键失败'),
      });
    } finally {
      if (mountedRef.current) {
        setSavingVaultShortcut(false);
      }
    }
  };

  const phase = desktopUpdateStatus?.phase ?? 'idle';
  const isChecking = phase === 'checking';
  const isDownloading = phase === 'downloading';
  const isVerifying = phase === 'verifying';
  const isInstalling = phase === 'installing';
  const isBusyUpdating = isChecking || isDownloading || isVerifying || isInstalling;

  const statusTone =
    phase === 'available'
      ? 'amber'
      : phase === 'up_to_date'
        ? 'emerald'
        : phase === 'error'
          ? 'crimson'
          : 'neutral';

  const statusLabel =
    phase === 'checking'
      ? '检查中'
      : phase === 'available'
        ? `新版本 v${desktopUpdateStatus?.latestVersion ?? ''}`
        : phase === 'up_to_date'
          ? '已是最新'
          : phase === 'downloading'
            ? desktopUpdateStatus?.percent !== null && desktopUpdateStatus?.percent !== undefined
              ? `下载中 ${desktopUpdateStatus.percent}%`
              : '下载中'
            : phase === 'verifying'
              ? '校验验签中'
              : phase === 'installing'
                ? '安装重启中'
                : phase === 'error'
                  ? '检查失败'
                  : '未检查';

  const handleSaveFeed = async (nextUrl: string): Promise<void> => {
    if (!onSetDesktopUpdateFeedUrl || savingFeed) return;
    setSavingFeed(true);
    try {
      await onSetDesktopUpdateFeedUrl(nextUrl);
      if (!mountedRef.current) return;
      if (nextUrl.trim().length === 0) {
        setFeedDraft('');
      }
    } finally {
      if (mountedRef.current) {
        setSavingFeed(false);
      }
    }
  };

  return (
    <div className="space-y-4">
      {/* Appearance Theme Card */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="eclipseTheme" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">外观与主题</h2>
            </div>
            <span className="text-[11px] text-sf-muted">
              与 Spacefold 移动端 100% 同源 3D 虫洞双色美学
            </span>
          </div>
        }
      >
        <div
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
          role="radiogroup"
          aria-label="外观主题选择"
        >
          {THEME_OPTIONS.map((option) => {
            const selected = theme === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => void onChangeTheme(option.id)}
                className={`flex flex-col items-start rounded-xl border p-3.5 text-left transition-all duration-150 ${
                  selected
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
                    : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text/85 hover:border-[var(--sf-border)] hover:bg-sf-accent-soft'
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="text-xs font-semibold">{option.label}</span>
                  {selected ? (
                    <span aria-hidden="true" className="h-2 w-2 rounded-full bg-sf-accent" />
                  ) : null}
                </div>
                <span className="mt-1 text-[11px] text-sf-muted">{option.desc}</span>
              </button>
            );
          })}
        </div>
      </GlassCard>

      {/* Global Shortcuts Card */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="keyVault" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">全局快捷键</h2>
            </div>
            <StatusPill tone="neutral" indicator="none">
              {vaultQuickAccessShortcut.trim().length > 0
                ? formatShortcutLabel(vaultQuickAccessShortcut)
                : '已禁用'}
            </StatusPill>
          </div>
        }
      >
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label
              htmlFor="general-vault-quick-access-shortcut"
              className="block text-xs font-medium text-sf-text"
            >
              密码库全局快速访问浮窗（Quick Access）
            </label>
            <p className="text-[11px] text-sf-muted">
              在任意 Mac 应用中随时呼出置顶极简搜索浮窗，支持 Touch ID 解锁、键盘复制密码与实时 2FA 动态码；留空可禁用。
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <input
                id="general-vault-quick-access-shortcut"
                type="text"
                aria-label="密码库快速访问快捷键"
                value={vaultShortcutDraft}
                onChange={(e) => {
                  setVaultShortcutDraft(e.target.value);
                  setVaultShortcutFeedback(null);
                }}
                placeholder={DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT}
                disabled={savingVaultShortcut || !onSetVaultQuickAccessShortcut}
                className="min-w-[220px] flex-1 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1.5 font-mono text-[11px] text-sf-text placeholder:text-sf-muted/60 focus:border-[var(--sf-border-strong)] focus:outline-none"
              />
              <SpacefoldButton
                variant="secondary"
                size="xs"
                loading={savingVaultShortcut}
                disabled={savingVaultShortcut || !onSetVaultQuickAccessShortcut}
                onClick={() => void handleSaveVaultShortcut(vaultShortcutDraft)}
              >
                保存快捷键
              </SpacefoldButton>
              {vaultShortcutDraft.trim() !== DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  disabled={savingVaultShortcut || !onSetVaultQuickAccessShortcut}
                  onClick={() => void handleSaveVaultShortcut(DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT)}
                >
                  恢复默认
                </SpacefoldButton>
              ) : null}
            </div>
            {vaultShortcutFeedback ? (
              <p
                className={`text-[11px] ${
                  vaultShortcutFeedback.tone === 'error' ? 'text-sf-crimson' : 'text-sf-muted'
                }`}
              >
                {vaultShortcutFeedback.text}
              </p>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-2 border-t border-[var(--sf-border-subtle)] pt-2.5 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed px-2.5 py-1.5 text-[11px]">
              <span className="text-sf-muted">呼出 / 隐藏主窗口</span>
              <code className="font-mono text-sf-text">
                {trayShortcut.trim().length > 0 ? formatShortcutLabel(trayShortcut) : '已禁用'}
              </code>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed px-2.5 py-1.5 text-[11px]">
              <span className="text-sf-muted">一键发剪贴板到手机</span>
              <code className="font-mono text-sf-text">
                {sendClipboardShortcut.trim().length > 0
                  ? formatShortcutLabel(sendClipboardShortcut)
                  : '已禁用'}
              </code>
            </div>
          </div>
        </div>
      </GlassCard>

      {/* Terminal Typography & Defaults Card */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="cosmicTerminal" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">SSH 终端偏好</h2>
            </div>
            <span className="font-mono text-[11px] text-sf-muted sf-tabular">
              当前 {sshFontSize}px
            </span>
          </div>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-medium text-sf-text">终端默认字体大小</p>
            <p className="mt-0.5 text-[11px] text-sf-muted">
              适用于内置 xterm.js PTY 终端会话（范围 10px–24px），也可在终端顶部栏实时微调。
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              disabled={!onChangeSshFontSize || sshFontSize <= 10}
              aria-label="减小默认终端字号"
              onClick={() => void onChangeSshFontSize?.(Math.max(10, sshFontSize - 1))}
            >
              A-
            </SpacefoldButton>
            <span className="min-w-[42px] text-center font-mono text-xs font-semibold text-sf-text sf-tabular">
              {sshFontSize}px
            </span>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              disabled={!onChangeSshFontSize || sshFontSize >= 24}
              aria-label="增大默认终端字号"
              onClick={() => void onChangeSshFontSize?.(Math.min(24, sshFontSize + 1))}
            >
              A+
            </SpacefoldButton>
          </div>
        </div>
      </GlassCard>

      {/* Agent IM Loopback Connection Card */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="orbitalSync" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">Agent IM 本地连接</h2>
            </div>
            <StatusPill
              tone={imStatusTone}
              indicator={imStatus?.connected ? 'pulse' : 'dot'}
            >
              {imStatusLabel}
            </StatusPill>
          </div>
        }
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-medium text-sf-text">
                自动连接本机 <span className="font-mono">local-im-agent</span> 守护进程
              </p>
              <p className="text-[11px] text-sf-muted">
                {imStatus?.connected
                  ? `已同步至 pts #${imStatus.latestPts} · 活跃任务 ${imStatus.activeRunsCount} · 令牌${imStatus.hasToken ? '已加密保存' : '未设置'}`
                  : imStatus?.error
                    ? imStatus.error
                    : '仅允许本机回环地址（127.0.0.1 / [::1] / localhost），令牌通过 macOS Keychain 加密存储。'}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                role="switch"
                aria-checked={imEnabledDraft}
                aria-label="启用 Agent IM 本地连接"
                disabled={imSaving}
                onClick={() => void handleToggleImEnabled()}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                  imEnabledDraft
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent'
                    : 'border-[var(--sf-border)] bg-sf-recessed'
                } disabled:opacity-50`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full transition-transform ${
                    imEnabledDraft
                      ? 'translate-x-4 bg-[var(--sf-canvas)]'
                      : 'translate-x-0.5 bg-sf-muted'
                  }`}
                />
              </button>
              <SpacefoldButton
                variant="secondary"
                size="xs"
                loading={imReconnecting}
                disabled={imReconnecting || !imEnabledDraft}
                onClick={() => void handleReconnectIm()}
              >
                立即重连
              </SpacefoldButton>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-sf-muted">
                回环服务地址（Loopback URL）
              </span>
              <input
                type="text"
                aria-label="Agent IM 回环服务地址"
                value={imUrlDraft}
                onChange={(e) => setImUrlDraft(e.target.value)}
                placeholder={DEFAULT_LOCAL_IM_URL}
                className="w-full rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1.5 font-mono text-[11px] text-sf-text placeholder:text-sf-muted/60 focus:border-[var(--sf-border-strong)] focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-sf-muted">
                  访问令牌（Bearer Token）
                </span>
                {imStatus?.hasToken ? (
                  <span className="rounded border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 font-mono text-[10px] text-sf-muted">
                    已配置加密令牌
                  </span>
                ) : null}
              </div>
              <input
                type="password"
                autoComplete="off"
                aria-label="Agent IM 访问令牌"
                value={imTokenDraft}
                onChange={(e) => setImTokenDraft(e.target.value)}
                placeholder={imStatus?.hasToken ? '留空保持当前令牌，输入则覆盖' : '可选：输入 LOCAL_IM_TOKEN'}
                className="w-full rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1.5 font-mono text-[11px] text-sf-text placeholder:text-sf-muted/60 focus:border-[var(--sf-border-strong)] focus:outline-none"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <span
              className={`text-[11px] ${
                imFeedback?.tone === 'error' ? 'text-sf-crimson' : 'text-sf-muted'
              }`}
            >
              {imFeedback ? imFeedback.text : '修改地址或令牌后点击保存并自动重连。'}
            </span>
            <div className="flex items-center gap-2">
              {imStatus?.hasToken ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  disabled={imSaving}
                  onClick={() => void handleClearImToken()}
                >
                  清除令牌
                </SpacefoldButton>
              ) : null}
              <SpacefoldButton
                variant="secondary"
                size="xs"
                loading={imSaving}
                disabled={imSaving}
                onClick={() => void handleSaveImConfig()}
              >
                保存配置
              </SpacefoldButton>
            </div>
          </div>

          {/* Local Project Directory & 1-Click Daemon Launcher */}
          <div className="border-t border-[var(--sf-border-subtle)] pt-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-sf-muted">
                本地项目目录（<span className="font-mono">local-im-agent</span> 快捷启停）
              </span>
              <span className="text-[10.5px] font-mono text-sf-muted sf-tabular">
                {imService?.managedByDesk && imService.pid
                  ? `桌面已启动 · PID ${imService.pid}`
                  : imService?.externalRunning
                    ? '外部守护运行中'
                    : imService?.state === 'starting'
                      ? '正在启动…'
                      : imService?.projectValid
                        ? imService.hasDistBuild
                          ? '项目已就绪（dist）'
                          : '项目已就绪（tsx）'
                        : '未绑定项目'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                aria-label="local-im-agent 项目目录"
                value={imProjectDraft}
                onChange={(e) => setImProjectDraft(e.target.value)}
                onBlur={() => {
                  if (imProjectDraft.trim() !== (imService?.projectPath ?? '')) {
                    void handleSaveImProjectDir(imProjectDraft);
                  }
                }}
                placeholder="选择或输入本机 local-im-agent 项目根目录路径"
                className="min-w-[220px] flex-1 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1.5 font-mono text-[11px] text-sf-text placeholder:text-sf-muted/60 focus:border-[var(--sf-border-strong)] focus:outline-none"
              />
              <SpacefoldButton
                variant="secondary"
                size="xs"
                disabled={imServiceBusy}
                onClick={() => void handlePickImProjectDir()}
              >
                选择目录
              </SpacefoldButton>
              {imProjectDraft.trim().length > 0 ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  disabled={imServiceBusy}
                  onClick={() => void handleRevealImProjectDir()}
                >
                  访达显示
                </SpacefoldButton>
              ) : null}
            </div>

            {imService?.projectPath && !imService.projectValid && imService.projectError ? (
              <p className="text-[11px] text-sf-amber">{imService.projectError}</p>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {!imService?.managedByDesk && !imStatus?.connected ? (
                  <SpacefoldButton
                    variant="primary"
                    size="xs"
                    icon="pulsarOps"
                    loading={imServiceBusy || imService?.state === 'starting'}
                    disabled={imServiceBusy || !imProjectDraft.trim()}
                    onClick={() => void handleImServiceAction('start')}
                  >
                    启动服务
                  </SpacefoldButton>
                ) : null}
                {imService?.managedByDesk ? (
                  <>
                    <SpacefoldButton
                      variant="secondary"
                      size="xs"
                      icon="orbitalSync"
                      loading={imServiceBusy}
                      disabled={imServiceBusy}
                      onClick={() => void handleImServiceAction('restart')}
                    >
                      重启服务
                    </SpacefoldButton>
                    <SpacefoldButton
                      variant="danger"
                      size="xs"
                      icon="closeX"
                      disabled={imServiceBusy}
                      onClick={() => void handleImServiceAction('stop')}
                    >
                      停止服务
                    </SpacefoldButton>
                  </>
                ) : null}
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  onClick={() => void handleToggleImLogs()}
                >
                  {imLogsOpen ? '收起日志' : '启动日志'}
                </SpacefoldButton>
              </div>
              <span className="text-[10.5px] text-sf-muted">
                后台独立常驻运行，关闭 Spacefold Desk 不会中断 IM 守护进程
              </span>
            </div>

            {imLogsOpen ? (
              <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-2.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-[10px] text-sf-muted">
                    {imLogPath ?? '尚未生成启动日志'}
                  </span>
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    loading={imLogsLoading}
                    onClick={() => void handleLoadImLogs()}
                  >
                    刷新
                  </SpacefoldButton>
                </div>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-sf-text/85">
                  {imLogs.length > 0 ? imLogs.join('\n') : '暂无日志输出。'}
                </pre>
              </div>
            ) : null}
          </div>
        </div>
      </GlassCard>

      {/* Desktop Self-Updater Card (GitHub Releases + Incremental App Patch) */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="orbitalSync" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">应用更新（GitHub Releases）</h2>
            </div>
            <StatusPill tone={statusTone} indicator={isBusyUpdating ? 'pulse' : 'dot'}>
              {statusLabel}
            </StatusPill>
          </div>
        }
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-sf-text font-mono">
                  当前版本 v{desktopUpdateStatus?.currentVersion ?? '0.1.0'}
                </span>
                {desktopUpdateStatus?.updateAvailable && desktopUpdateStatus.selectedMode ? (
                  <span className="rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium text-sf-muted">
                    {desktopUpdateStatus.selectedMode === 'app_patch'
                      ? `轻量热更 · ${formatBytesCompact(desktopUpdateStatus.downloadSizeBytes)}`
                      : `完整包 · ${formatBytesCompact(desktopUpdateStatus.downloadSizeBytes)}`}
                  </span>
                ) : null}
                {desktopUpdateStatus?.checkedAt ? (
                  <span className="text-[11px] text-sf-muted">
                    上次检查：{formatRelativeTime(desktopUpdateStatus.checkedAt)}
                  </span>
                ) : null}
              </div>
              <p className="text-[11px] text-sf-muted">
                {desktopUpdateStatus?.error
                  ? desktopUpdateStatus.error
                  : desktopUpdateStatus?.message ??
                    '通过 SHA-256 校验从公开 GitHub Releases 拉取更新，支持业务层轻量增量秒更与整包升级。'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isDownloading ? (
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  onClick={() => void onCancelDesktopUpdate?.()}
                >
                  取消下载
                </SpacefoldButton>
              ) : (
                <>
                  {desktopUpdateStatus?.updateAvailable ? (
                    <SpacefoldButton
                      variant="primary"
                      size="xs"
                      disabled={isBusyUpdating || !desktopUpdateStatus.isPackagedApp}
                      loading={isVerifying || isInstalling}
                      onClick={() => void onInstallDesktopUpdate?.()}
                    >
                      立即更新并重启
                    </SpacefoldButton>
                  ) : null}
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    disabled={isBusyUpdating}
                    loading={isChecking}
                    onClick={() => void onCheckDesktopUpdates?.()}
                  >
                    检查更新
                  </SpacefoldButton>
                </>
              )}
              {onOpenExternalUrl ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    void onOpenExternalUrl(
                      desktopUpdateStatus?.releasesPageUrl ??
                        'https://github.com/LuisTheAbysswalker/spacefold-desk/releases',
                    )
                  }
                >
                  发布页
                </SpacefoldButton>
              ) : null}
            </div>
          </div>

          {isDownloading || isVerifying || isInstalling ? (
            <div className="space-y-1.5">
              <SpacefoldProgressBar
                active={isVerifying || isInstalling || desktopUpdateStatus?.percent === null}
                value={
                  isDownloading &&
                  desktopUpdateStatus?.percent !== null &&
                  desktopUpdateStatus?.percent !== undefined
                    ? desktopUpdateStatus.percent / 100
                    : undefined
                }
                tone="neutral"
              />
              {isDownloading && desktopUpdateStatus?.totalBytes ? (
                <p className="text-right font-mono text-[10px] text-sf-muted sf-tabular">
                  {formatBytesCompact(desktopUpdateStatus.downloadedBytes)} /{' '}
                  {formatBytesCompact(desktopUpdateStatus.totalBytes)}
                </p>
              ) : null}
            </div>
          ) : null}

          {desktopUpdateStatus?.updateAvailable && desktopUpdateStatus.releaseNotes.trim() ? (
            <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2.5 text-[11px] leading-relaxed text-sf-text/90 whitespace-pre-wrap">
              {desktopUpdateStatus.releaseNotes.trim()}
            </div>
          ) : null}

          {desktopUpdateStatus?.updateAvailable && !desktopUpdateStatus.isPackagedApp ? (
            <p className="text-[11px] text-sf-amber">
              当前为开发运行模式，打包后的 Spacefold Desk.app 才支持自动原地替换；也可直接点右侧「发布页」下载。
            </p>
          ) : null}

          {/* Feed URL disclosure */}
          <div className="border-t border-[var(--sf-border-subtle)] pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-[10.5px] text-sf-muted">
                更新源：
                {currentCustomFeed
                  ? currentCustomFeed
                  : 'GitHub Releases (Public 默认)'}
              </span>
              {onSetDesktopUpdateFeedUrl ? (
                <button
                  type="button"
                  onClick={() => setFeedEditorOpen((prev) => !prev)}
                  className="shrink-0 text-[11px] font-medium text-sf-text/80 underline-offset-2 hover:text-sf-text hover:underline"
                >
                  {feedEditorOpen ? '收起更新源' : '自定义更新源'}
                </button>
              ) : null}
            </div>

            {feedEditorOpen && onSetDesktopUpdateFeedUrl ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label="自定义桌面更新源 URL"
                  value={feedDraft}
                  onChange={(e) => setFeedDraft(e.target.value)}
                  placeholder={DEFAULT_DESKTOP_UPDATE_FEED_URL}
                  className="min-w-[220px] flex-1 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1.5 font-mono text-[11px] text-sf-text placeholder:text-sf-muted/60 focus:border-[var(--sf-border-strong)] focus:outline-none"
                />
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  loading={savingFeed}
                  disabled={savingFeed}
                  onClick={() => void handleSaveFeed(feedDraft)}
                >
                  保存
                </SpacefoldButton>
                {currentCustomFeed ? (
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    disabled={savingFeed}
                    onClick={() => void handleSaveFeed('')}
                  >
                    恢复默认
                  </SpacefoldButton>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </GlassCard>

      {/* Minimal Brand Signature Footer */}
      <GlassCard
        variant="surface"
        padding="sm"
        className="flex items-center justify-between gap-3"
      >
        <div className="flex items-center gap-3 min-w-0">
          <SpacefoldOrb ambient size={34} />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-sf-text tracking-tight">
              Spacefold Desk v{desktopUpdateStatus?.currentVersion ?? '0.1.0'}
            </p>
            <p className="text-[11px] text-sf-muted truncate">
              Tailnet · Embedded RustDesk Core · Embedded SSH PTY · Slack Todo Inbox · Mobile Companion
            </p>
          </div>
        </div>
        <span className="shrink-0 text-[11px] font-mono text-sf-muted/75">
          WebGL2 · Obsidian Glass
        </span>
      </GlassCard>
    </div>
  );
}
