import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ActiveTunnel,
  MacPrivacyPane,
  OpenPortInput,
  RustDeskAccessConfig,
  RustDeskStatus,
  SpacefoldDeskApi,
  TailscaleDaemonInfo,
  TailscalePeer,
  UpdateRustDeskAccessConfigInput,
  UpdateRustDeskAccessConfigResult,
} from '../../shared/types';
import type { StatusTone } from '../components/ui';
import type { PeerPingStatus, TailscaleViewState } from '../features/devices/DevicesView';
import { getErrorMessage } from '../lib/bridge';

type EngineActionOutcome<TExtra extends object = Record<string, never>> =
  | ({ readonly ok: true } & TExtra)
  | { readonly ok: false; readonly message: string };

interface EngineActionSpec<TExtra extends object = Record<string, never>> {
  readonly setBusy: (busy: boolean) => void;
  readonly execute: () => Promise<EngineActionOutcome<TExtra>>;
  readonly successMessage: string;
  readonly successTone?: StatusTone;
  readonly errorFallback: string;
  readonly afterSuccess?: (result: { readonly ok: true } & TExtra) => Promise<void> | void;
}

export interface UseSystemEnginesOptions {
  readonly api: SpacefoldDeskApi;
  readonly notify: (message: string, tone?: StatusTone) => void;
}

export interface UseSystemEnginesResult {
  readonly tailscaleState: TailscaleViewState;
  readonly daemonInfo: TailscaleDaemonInfo | null;
  readonly rustDeskStatus: RustDeskStatus | null;
  readonly rustDeskAccessConfig: RustDeskAccessConfig | null;
  readonly activeTunnels: readonly ActiveTunnel[];
  readonly pingMap: Readonly<Record<string, PeerPingStatus>>;
  readonly onlinePeers: readonly TailscalePeer[];
  readonly refreshingDevices: boolean;
  readonly pingingAll: boolean;
  readonly busyDaemonAction: boolean;
  readonly busyRustDeskAction: boolean;
  readonly busyRustDeskAccessConfig: boolean;
  readonly globalSyncBusy: boolean;
  readonly refreshSystemStatus: () => Promise<void>;
  readonly refreshActiveTunnels: () => Promise<void>;
  readonly handlePingPeer: (ip: string) => Promise<void>;
  readonly handlePingAll: (peers: readonly TailscalePeer[]) => Promise<void>;
  readonly handleInstallEmbeddedDaemon: () => Promise<void>;
  readonly handleUninstallEmbeddedDaemon: () => Promise<void>;
  readonly handleStartTailscaleLogin: () => Promise<void>;
  readonly handleSetTailscaleConnected: (connected: boolean) => Promise<void>;
  readonly handleInstallEmbeddedRustDeskHost: () => Promise<void>;
  readonly handleRestartRustDeskHost: () => Promise<void>;
  readonly handleUninstallEmbeddedRustDeskHost: () => Promise<void>;
  readonly handleUpdateRustDeskAccessConfig: (
    input: UpdateRustDeskAccessConfigInput,
  ) => Promise<UpdateRustDeskAccessConfigResult>;
  readonly handleOpenMacPrivacySettings: (pane: MacPrivacyPane) => Promise<void>;
  readonly handleRevealRustDeskHostInFinder: () => Promise<void>;
  readonly handleOpenPort: (input: OpenPortInput) => Promise<void>;
  readonly handleCloseTunnel: (tunnelId: string) => Promise<void>;
}

const FOCUS_REFRESH_COOLDOWN_MS = 5000;

export function useSystemEngines({
  api,
  notify,
}: UseSystemEnginesOptions): UseSystemEnginesResult {
  const [tailscaleState, setTailscaleState] = useState<TailscaleViewState>({ status: 'loading' });
  const [daemonInfo, setDaemonInfo] = useState<TailscaleDaemonInfo | null>(null);
  const [rustDeskStatus, setRustDeskStatus] = useState<RustDeskStatus | null>(null);
  const [rustDeskAccessConfig, setRustDeskAccessConfig] = useState<RustDeskAccessConfig | null>(null);
  const [activeTunnels, setActiveTunnels] = useState<readonly ActiveTunnel[]>([]);
  const [pingMap, setPingMap] = useState<Readonly<Record<string, PeerPingStatus>>>({});
  const [refreshingDevices, setRefreshingDevices] = useState<boolean>(false);
  const [pingingAll, setPingingAll] = useState<boolean>(false);
  const [busyDaemonAction, setBusyDaemonAction] = useState<boolean>(false);
  const [busyRustDeskAction, setBusyRustDeskAction] = useState<boolean>(false);
  const [busyRustDeskAccessConfig, setBusyRustDeskAccessConfig] = useState<boolean>(false);

  const mountedRef = useRef<boolean>(true);
  const lastFocusRefreshAtRef = useRef<number>(0);
  const silentRefreshInFlightRef = useRef<boolean>(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshSystemStatus = useCallback(async (): Promise<void> => {
    lastFocusRefreshAtRef.current = Date.now();
    setRefreshingDevices(true);
    try {
      const [tsRes, daemonRes, rdRes, rdAccessRes, tunnelsRes] = await Promise.allSettled([
        api.getTailscaleStatus(),
        api.getTailscaleDaemonInfo(),
        api.getRustDeskStatus(),
        api.getRustDeskAccessConfig(),
        api.listActiveTunnels(),
      ]);

      if (!mountedRef.current) {
        return;
      }

      if (tsRes.status === 'fulfilled') {
        setTailscaleState(tsRes.value);
      } else {
        setTailscaleState({
          status: 'error',
          message: getErrorMessage(tsRes.reason, '获取 Tailscale 状态失败'),
        });
      }

      if (daemonRes.status === 'fulfilled') {
        setDaemonInfo(daemonRes.value);
      }
      if (rdRes.status === 'fulfilled') {
        setRustDeskStatus(rdRes.value);
      }
      if (rdAccessRes.status === 'fulfilled') {
        setRustDeskAccessConfig(rdAccessRes.value);
      }
      if (tunnelsRes.status === 'fulfilled') {
        setActiveTunnels(tunnelsRes.value);
      }
    } finally {
      if (mountedRef.current) {
        setRefreshingDevices(false);
      }
    }
  }, [api]);

  const refreshActiveTunnels = useCallback(async (): Promise<void> => {
    try {
      const tunnels = await api.listActiveTunnels();
      if (mountedRef.current) {
        setActiveTunnels(tunnels);
      }
    } catch {
      // Non-fatal: keep last known active tunnels until next refresh
    }
  }, [api]);

  // Silent throttled refresh on window focus (>= 5s cooldown) so Tailscale, macOS RustDesk
  // permissions, and active tunnels reflect automatically when returning to the app
  useEffect(() => {
    const handleWindowFocus = (): void => {
      if (document.hidden || silentRefreshInFlightRef.current) {
        return;
      }
      const now = Date.now();
      if (now - lastFocusRefreshAtRef.current < FOCUS_REFRESH_COOLDOWN_MS) {
        return;
      }
      lastFocusRefreshAtRef.current = now;
      silentRefreshInFlightRef.current = true;
      void Promise.allSettled([
        api.getTailscaleStatus(),
        api.getTailscaleDaemonInfo(),
        api.getRustDeskStatus(),
        api.listActiveTunnels(),
      ])
        .then(([tsRes, daemonRes, rdRes, tunnelsRes]) => {
          if (!mountedRef.current) {
            return;
          }
          if (tsRes.status === 'fulfilled') {
            setTailscaleState(tsRes.value);
          }
          if (daemonRes.status === 'fulfilled') {
            setDaemonInfo(daemonRes.value);
          }
          if (rdRes.status === 'fulfilled') {
            setRustDeskStatus(rdRes.value);
          }
          if (tunnelsRes.status === 'fulfilled') {
            setActiveTunnels(tunnelsRes.value);
          }
        })
        .finally(() => {
          silentRefreshInFlightRef.current = false;
        });
    };

    window.addEventListener('focus', handleWindowFocus);
    return () => {
      window.removeEventListener('focus', handleWindowFocus);
    };
  }, [api]);

  const runEngineAction = useCallback(
    async <TExtra extends object = Record<string, never>>(
      spec: EngineActionSpec<TExtra>,
    ): Promise<void> => {
      spec.setBusy(true);
      try {
        const res = await spec.execute();
        if (res.ok) {
          notify(spec.successMessage, spec.successTone ?? 'emerald');
          if (spec.afterSuccess) {
            await spec.afterSuccess(res);
          }
          await refreshSystemStatus();
        } else {
          notify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        notify(getErrorMessage(error, spec.errorFallback), 'crimson');
      } finally {
        if (mountedRef.current) {
          spec.setBusy(false);
        }
      }
    },
    [notify, refreshSystemStatus],
  );

  // Tailscale Daemon Actions
  const handleInstallEmbeddedDaemon = useCallback(
    () =>
      runEngineAction({
        setBusy: setBusyDaemonAction,
        execute: () => api.installEmbeddedTailscaleDaemon(),
        successMessage: '已安装并启动 Spacefold 内置守护 (utun)',
        errorFallback: '安装内置守护失败',
      }),
    [api, runEngineAction],
  );

  const handleUninstallEmbeddedDaemon = useCallback(
    () =>
      runEngineAction({
        setBusy: setBusyDaemonAction,
        execute: () => api.uninstallEmbeddedTailscaleDaemon(),
        successMessage: '已卸载 Spacefold 内置守护',
        successTone: 'amber',
        errorFallback: '卸载内置守护失败',
      }),
    [api, runEngineAction],
  );

  const handleStartTailscaleLogin = useCallback(
    () =>
      runEngineAction<{ readonly authUrl?: string }>({
        setBusy: setBusyDaemonAction,
        execute: () => api.startTailscaleLogin(),
        successMessage: '已发起 Tailnet OAuth 登录，请在浏览器完成授权',
        errorFallback: '发起 Tailscale 登录失败',
        afterSuccess: async (res) => {
          if (res.authUrl) {
            await api.openExternalUrl(res.authUrl);
          }
        },
      }),
    [api, runEngineAction],
  );

  const handleSetTailscaleConnected = useCallback(
    (connected: boolean) =>
      runEngineAction({
        setBusy: setBusyDaemonAction,
        execute: () => api.setTailscaleConnected(connected),
        successMessage: connected ? '已启动 Tailnet 连接' : '已暂停 Tailnet 连接',
        errorFallback: '切换 Tailnet 连接状态失败',
      }),
    [api, runEngineAction],
  );

  // V2 Embedded RustDesk Host Actions
  const handleInstallEmbeddedRustDeskHost = useCallback(
    () =>
      runEngineAction({
        setBusy: setBusyRustDeskAction,
        execute: () => api.installEmbeddedRustDeskHost(),
        successMessage: '已安装并接管 Spacefold 内置远控核心 (:21118)',
        errorFallback: '安装内置远控核心失败',
      }),
    [api, runEngineAction],
  );

  const handleRestartRustDeskHost = useCallback(
    () =>
      runEngineAction({
        setBusy: setBusyRustDeskAction,
        execute: () => api.restartRustDeskHost(),
        successMessage: '已重启远程桌面服务',
        errorFallback: '重启远控服务失败',
      }),
    [api, runEngineAction],
  );

  const handleUninstallEmbeddedRustDeskHost = useCallback(
    () =>
      runEngineAction({
        setBusy: setBusyRustDeskAction,
        execute: () => api.uninstallEmbeddedRustDeskHost(),
        successMessage: '已卸载 Spacefold 内置远控核心',
        successTone: 'amber',
        errorFallback: '卸载内置远控核心失败',
      }),
    [api, runEngineAction],
  );

  const handleUpdateRustDeskAccessConfig = useCallback(
    async (
      input: UpdateRustDeskAccessConfigInput,
    ): Promise<UpdateRustDeskAccessConfigResult> => {
      setBusyRustDeskAccessConfig(true);
      try {
        const res = await api.updateRustDeskAccessConfig(input);
        if (res.ok) {
          if (mountedRef.current) {
            setRustDeskAccessConfig(res.config);
          }
          if (res.warning) {
            notify(res.warning, 'amber');
          } else {
            notify(
              res.reloaded
                ? '已保存远控直连与 IP 白名单，并自动热重载生效'
                : '已保存远控直连与 IP 白名单配置',
              'emerald',
            );
          }
          await refreshSystemStatus();
          return res;
        }
        notify(res.message, 'crimson');
        return res;
      } catch (error: unknown) {
        const message = getErrorMessage(error, '保存远控 IP 白名单配置失败');
        notify(message, 'crimson');
        return { ok: false, message };
      } finally {
        if (mountedRef.current) {
          setBusyRustDeskAccessConfig(false);
        }
      }
    },
    [api, notify, refreshSystemStatus],
  );

  const handleOpenMacPrivacySettings = useCallback(
    async (pane: MacPrivacyPane): Promise<void> => {
      try {
        const res = await api.openMacPrivacySettings(pane);
        if (res.ok) {
          notify(
            pane === 'screen-recording'
              ? '已打开「屏幕录制」设置：请勾选列表中的 RustDesk（SpacefoldHost.app）'
              : '已打开「辅助功能」设置：请勾选列表中的 RustDesk（SpacefoldHost.app）',
            'neutral',
          );
        } else {
          notify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        notify(getErrorMessage(error, '打开系统隐私设置失败'), 'crimson');
      }
    },
    [api, notify],
  );

  const handleRevealRustDeskHostInFinder = useCallback(async (): Promise<void> => {
    try {
      const res = await api.revealRustDeskHostInFinder();
      if (res.ok) {
        notify('已在访达中定位 SpacefoldHost.app，可直接拖入系统权限列表', 'emerald');
      } else {
        notify(res.message, 'crimson');
      }
    } catch (error: unknown) {
      notify(getErrorMessage(error, '在访达中定位 SpacefoldHost.app 失败'), 'crimson');
    }
  }, [api, notify]);

  // Peer Ping Actions
  const handlePingPeer = useCallback(
    async (ip: string): Promise<void> => {
      setPingMap((prev) => ({ ...prev, [ip]: { state: 'pinging' } }));
      try {
        const result = await api.pingTailscalePeer(ip);
        if (mountedRef.current) {
          setPingMap((prev) => ({ ...prev, [ip]: { state: 'result', data: result } }));
        }
      } catch (error: unknown) {
        if (mountedRef.current) {
          setPingMap((prev) => ({
            ...prev,
            [ip]: {
              state: 'result',
              data: { status: 'error', ip, message: getErrorMessage(error, '测速失败') },
            },
          }));
        }
      }
    },
    [api],
  );

  const handlePingAll = useCallback(
    async (peers: readonly TailscalePeer[]): Promise<void> => {
      const online = peers.filter((p) => p.online);
      if (online.length === 0) {
        notify('当前没有可测速的在线节点', 'amber');
        return;
      }
      setPingingAll(true);
      try {
        await Promise.allSettled(online.map((peer) => handlePingPeer(peer.ip)));
      } finally {
        if (mountedRef.current) {
          setPingingAll(false);
        }
      }
    },
    [handlePingPeer, notify],
  );

  // Local Tunnel Actions
  const handleOpenPort = useCallback(
    async (input: OpenPortInput): Promise<void> => {
      try {
        const res = await api.openPortOrTunnel(input);
        if (res.ok) {
          if (res.tunnel) {
            const tunnels = await api.listActiveTunnels();
            if (mountedRef.current) {
              setActiveTunnels(tunnels);
            }
            notify(`SSH 隧道已就绪：${res.url}`, 'emerald');
          } else {
            notify(`已打开 ${res.url}`, 'emerald');
          }
        } else {
          notify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        notify(getErrorMessage(error, '打开端口服务失败'), 'crimson');
      }
    },
    [api, notify],
  );

  const handleCloseTunnel = useCallback(
    async (tunnelId: string): Promise<void> => {
      try {
        const res = await api.closeTunnel(tunnelId);
        if (res.ok) {
          const tunnels = await api.listActiveTunnels();
          if (mountedRef.current) {
            setActiveTunnels(tunnels);
          }
          notify('已关闭本地 SSH 隧道', 'neutral');
        } else {
          notify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        notify(getErrorMessage(error, '关闭本地 SSH 隧道失败'), 'crimson');
      }
    },
    [api, notify],
  );

  const onlinePeers = useMemo<readonly TailscalePeer[]>(
    () => (tailscaleState.status === 'ready' ? tailscaleState.peers.filter((p) => p.online) : []),
    [tailscaleState],
  );

  const globalSyncBusy =
    refreshingDevices || pingingAll || busyDaemonAction || busyRustDeskAction;

  return {
    tailscaleState,
    daemonInfo,
    rustDeskStatus,
    rustDeskAccessConfig,
    activeTunnels,
    pingMap,
    onlinePeers,
    refreshingDevices,
    pingingAll,
    busyDaemonAction,
    busyRustDeskAction,
    busyRustDeskAccessConfig,
    globalSyncBusy,
    refreshSystemStatus,
    refreshActiveTunnels,
    handlePingPeer,
    handlePingAll,
    handleInstallEmbeddedDaemon,
    handleUninstallEmbeddedDaemon,
    handleStartTailscaleLogin,
    handleSetTailscaleConnected,
    handleInstallEmbeddedRustDeskHost,
    handleRestartRustDeskHost,
    handleUninstallEmbeddedRustDeskHost,
    handleUpdateRustDeskAccessConfig,
    handleOpenMacPrivacySettings,
    handleRevealRustDeskHostInFinder,
    handleOpenPort,
    handleCloseTunnel,
  };
}
