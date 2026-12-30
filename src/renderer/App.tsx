import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import type { SlackSyncHours } from '../shared/constants';
import {
  DEFAULT_DESK_PREFERENCES,
  DEFAULT_LOCAL_IM_URL,
  EMPTY_SLACK_COUNTS,
  resolveAppearancePatch,
  type DeskPreferences,
  type DesktopUpdatePushEvent,
  type DesktopUpdateStatus,
  type LocalImPushEvent,
  type MacKeepAwakeInput,
  type MacSystemStatus,
  type MobileBridgePushEvent,
  type MobileCompanionStatus,
  type MobilePairingResult,
  type NavTab,
  type SavePeerConfigInput,
  type SlackAgyConfigInput,
  type SlackDoctorResult,
  type SlackListenerState,
  type SlackPreferencesPatch,
  type SlackPushEvent,
  type SlackTodoCounts,
  type SpacefoldDeskApi,
  type TailscalePeer,
  type ThemeMode,
  type UiAppearancePatch,
  type UpsertPortPresetInput,
} from '../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  ShortcutKeys,
  SpacefoldAmbientCanvas,
  SpacefoldButton,
  SpacefoldErrorBoundary,
  SpacefoldOrb,
  SpacefoldPortalOverlay,
  SpacefoldProgressBar,
  SpacefoldToast,
  type CosmicGlyph,
  type PortalOrigin,
  type SpacefoldPortalHandle,
} from './components/ui';
import { MobileBridgePopover } from './features/bridge/MobileBridgePopover';
import { DevicesView } from './features/devices/DevicesView';
import type { ImFocusTarget } from './features/im/LocalImView';
import type { SettingsSection } from './features/settings/SettingsView';
import { useSshSessions } from './hooks/useSshSessions';

const LazyTerminalWorkspace = lazy(() =>
  import('./features/terminal/TerminalWorkspace').then((m) => ({
    default: m.TerminalWorkspace,
  })),
);
const LazyUnifiedMessagesView = lazy(() =>
  import('./features/messages/UnifiedMessagesView').then((m) => ({
    default: m.UnifiedMessagesView,
  })),
);
const LazyVaultView = lazy(() =>
  import('./features/vault/VaultView').then((m) => ({
    default: m.VaultView,
  })),
);
const LazySettingsView = lazy(() =>
  import('./features/settings/SettingsView').then((m) => ({
    default: m.SettingsView,
  })),
);
import { useSystemEngines } from './hooks/useSystemEngines';
import { useToastStack } from './hooks/useToastStack';
import { getBridgeState, getErrorMessage } from './lib/bridge';
import { assertNever, type AsyncState } from './lib/exhaustive';
import { isEditableKeyboardTarget } from './lib/shortcuts';
import {
  clearCachedSlackDoctor,
  loadCachedSlackDoctor,
  saveCachedSlackDoctor,
} from './lib/slack-doctor-cache';
import { applyAppearanceToDocument } from './lib/theme';

interface NavItemSpec {
  readonly id: NavTab;
  readonly label: string;
  readonly glyph: CosmicGlyph;
  readonly shortcut: string;
}

interface SlackDoctorSnapshot {
  readonly state: AsyncState<SlackDoctorResult> | { readonly status: 'idle' };
  readonly checkedAt: number | null;
}

const PRIMARY_NAV_ITEMS: readonly NavItemSpec[] = [
  { id: 'devices', label: '设备星图', glyph: 'deviceCluster', shortcut: '⌘1' },
  { id: 'messages', label: '消息中心', glyph: 'agentIm', shortcut: '⌘2' },
  { id: 'vault', label: '密码库', glyph: 'keyVault', shortcut: '⌘3' },
];

const SETTINGS_NAV_ITEM: NavItemSpec = {
  id: 'settings',
  label: '系统设置',
  glyph: 'astrolabe',
  shortcut: '⌘,',
};

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'spacefold-desk:sidebar-collapsed';
const MOBILE_COMPANION_POLL_MS = 2500;
const MAC_SYSTEM_STATUS_POLL_MS = 15_000;

function readInitialSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function persistSidebarCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // Ignore storage unavailability in restricted contexts
  }
}

function areMobileCompanionStatusesEqual(
  a: MobileCompanionStatus | null,
  b: MobileCompanionStatus | null,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  if (
    a.enabled !== b.enabled ||
    a.running !== b.running ||
    a.bindHost !== b.bindHost ||
    a.port !== b.port ||
    a.macName !== b.macName ||
    a.error !== b.error ||
    a.connectedClients !== b.connectedClients ||
    a.pairedDevices.length !== b.pairedDevices.length
  ) {
    return false;
  }
  const ap = a.activePairing;
  const bp = b.activePairing;
  if ((ap === null) !== (bp === null)) {
    return false;
  }
  if (
    ap &&
    bp &&
    (ap.code !== bp.code ||
      ap.host !== bp.host ||
      ap.port !== bp.port ||
      ap.expiresAt !== bp.expiresAt)
  ) {
    return false;
  }
  return a.pairedDevices.every((dev, idx) => {
    const other = b.pairedDevices[idx];
    return (
      other !== undefined &&
      dev.id === other.id &&
      dev.name === other.name &&
      dev.createdAt === other.createdAt &&
      dev.lastUsedAt === other.lastUsedAt
    );
  });
}

function navTabTitle(tab: NavTab, devicesSubView: 'peers' | 'terminal' = 'peers'): string {
  switch (tab) {
    case 'devices':
      return devicesSubView === 'terminal' ? '设备星图 · SSH 终端' : 'Tailnet 设备星图';
    case 'messages':
      return '消息中心';
    case 'vault':
      return 'Spacefold 密码库';
    case 'settings':
      return '系统与核心守护设置';
    default:
      return assertNever(tab, 'Unhandled NavTab');
  }
}

function nextThemeMode(current: ThemeMode): ThemeMode {
  switch (current) {
    case 'dark':
      return 'light';
    case 'light':
      return 'system';
    case 'system':
      return 'dark';
    default:
      return assertNever(current, 'Unhandled ThemeMode');
  }
}

function themeGlyph(mode: ThemeMode): CosmicGlyph {
  switch (mode) {
    case 'dark':
      return 'moonPhase';
    case 'light':
      return 'sunNova';
    case 'system':
      return 'eclipseTheme';
    default:
      return assertNever(mode, 'Unhandled ThemeMode');
  }
}

function themeLabel(mode: ThemeMode): string {
  switch (mode) {
    case 'dark':
      return '深空暗夜';
    case 'light':
      return '星昼浅色';
    case 'system':
      return '跟随系统';
    default:
      return assertNever(mode, 'Unhandled ThemeMode');
  }
}

interface SpacefoldShellProps {
  readonly api: SpacefoldDeskApi;
}

function SpacefoldShell({ api }: SpacefoldShellProps): ReactElement {
  const [activeTab, setActiveTab] = useState<NavTab>('devices');
  const [devicesSubView, setDevicesSubView] = useState<'peers' | 'terminal'>('peers');
  const [hasVisitedTerminal, setHasVisitedTerminal] = useState<boolean>(false);
  const [hasVisitedMessages, setHasVisitedMessages] = useState<boolean>(false);
  const [hasVisitedVault, setHasVisitedVault] = useState<boolean>(false);
  const [imUnreadTotal, setImUnreadTotal] = useState<number>(0);
  const [localImConnected, setLocalImConnected] = useState<boolean>(true);
  const [localImUrl, setLocalImUrl] = useState<string>(DEFAULT_LOCAL_IM_URL);
  const [startingLocalIm, setStartingLocalIm] = useState<boolean>(false);
  const [imFocusTarget, setImFocusTarget] = useState<ImFocusTarget | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general');
  const activeTabRef = useRef<NavTab>('devices');
  activeTabRef.current = activeTab;
  const devicesSubViewRef = useRef<'peers' | 'terminal'>('peers');
  devicesSubViewRef.current = devicesSubView;

  const portalRef = useRef<SpacefoldPortalHandle | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const navButtonRefs = useRef<Partial<Record<NavTab, HTMLButtonElement | null>>>({});
  const lastPointerRef = useRef<{
    readonly x: number;
    readonly y: number;
    readonly atMs: number;
  } | null>(null);

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    readInitialSidebarCollapsed(),
  );
  const [preferences, setPreferences] = useState<DeskPreferences>(DEFAULT_DESK_PREFERENCES);
  const confirmedPrefsRef = useRef<DeskPreferences>(DEFAULT_DESK_PREFERENCES);
  const themeReqSeqRef = useRef<number>(0);
  const appearanceReqSeqRef = useRef<number>(0);
  const slackSyncHoursReqSeqRef = useRef<number>(0);
  const slackAgyConfigReqSeqRef = useRef<number>(0);
  const slackSettingsReqSeqRef = useRef<number>(0);

  const commitPreferences = useCallback((next: DeskPreferences): void => {
    confirmedPrefsRef.current = next;
    setPreferences(next);
  }, []);

  // Slack global telemetry, notification jump target & single-read cached doctor report
  const [slackListenerState, setSlackListenerState] = useState<SlackListenerState>({
    status: 'connecting',
    attempt: 0,
  });
  const [slackCounts, setSlackCounts] = useState<SlackTodoCounts>(EMPTY_SLACK_COUNTS);
  const [focusTodoId, setFocusTodoId] = useState<number | null>(null);
  const [slackDoctor, setSlackDoctor] = useState<SlackDoctorSnapshot>(() => {
    const cached = loadCachedSlackDoctor();
    return cached
      ? { state: { status: 'ready', data: cached.report }, checkedAt: cached.checkedAt }
      : { state: { status: 'idle' }, checkedAt: null };
  });
  const [mobileCompanionStatus, setMobileCompanionStatus] = useState<MobileCompanionStatus | null>(
    null,
  );
  const [desktopUpdateStatus, setDesktopUpdateStatus] = useState<DesktopUpdateStatus | null>(null);
  const mobileStatusReqSeqRef = useRef<number>(0);
  const mobileRefreshInFlightCountRef = useRef<number>(0);
  const [macSystemStatus, setMacSystemStatus] = useState<MacSystemStatus | null>(null);
  const [macSystemError, setMacSystemError] = useState<string | null>(null);
  const [busyKeepAwake, setBusyKeepAwake] = useState<boolean>(false);
  const [busyWakeDisplay, setBusyWakeDisplay] = useState<boolean>(false);
  const macSystemReqSeqRef = useRef<number>(0);
  const macSystemRefreshInFlightCountRef = useRef<number>(0);
  const keepAwakeInFlightRef = useRef<boolean>(false);
  const wakeDisplayInFlightRef = useRef<boolean>(false);
  const shellMountedRef = useRef<boolean>(true);

  useEffect(() => {
    shellMountedRef.current = true;
    return () => {
      shellMountedRef.current = false;
    };
  }, []);

  // Domain hooks: toasts, system engines (Tailscale/RustDesk/Tunnels), SSH sessions
  const { toasts, notify, pushToast, dismissToast, pauseToast, resumeToast } = useToastStack();
  const engines = useSystemEngines({ api, notify });

  // Apply Dark/Light/System theme to documentElement
  useEffect(() => {
    const root = document.documentElement;
    const applyTheme = (mode: ThemeMode): void => {
      if (mode === 'dark') {
        root.classList.add('dark');
        return;
      }
      if (mode === 'light') {
        root.classList.remove('dark');
        return;
      }
      const prefersDark =
        typeof window.matchMedia === 'function'
          ? window.matchMedia('(prefers-color-scheme: dark)').matches
          : true;
      root.classList.toggle('dark', prefersDark);
    };

    applyTheme(preferences.theme);

    if (preferences.theme !== 'system' || typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent): void => {
      root.classList.toggle('dark', event.matches);
    };
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange);
      return () => media.removeEventListener('change', onChange);
    }
    return undefined;
  }, [preferences.theme]);

  // Apply custom UI font and dark background/foreground tokens live to document & WebGL/Xterm subscribers
  useEffect(() => {
    applyAppearanceToDocument({
      darkBgColor: preferences.darkBgColor,
      darkFgColor: preferences.darkFgColor,
      uiFontFamily: preferences.uiFontFamily,
    });
  }, [preferences.darkBgColor, preferences.darkFgColor, preferences.uiFontFamily]);

  const toggleSidebar = useCallback((): void => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      persistSidebarCollapsed(next);
      return next;
    });
  }, []);

  // Track exact cursor origin passively (matches mobile AbyssPortalOrigin)
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent): void => {
      lastPointerRef.current = {
        x: event.clientX,
        y: event.clientY,
        atMs: performance.now(),
      };
    };
    window.addEventListener('pointerdown', handlePointerDown, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, { capture: true });
    };
  }, []);

  const resolvePortalOrigin = useCallback((fallbackTab?: NavTab): PortalOrigin => {
    const last = lastPointerRef.current;
    if (last && performance.now() - last.atMs <= 650) {
      return { x: last.x, y: last.y };
    }
    if (fallbackTab) {
      const btn = navButtonRefs.current[fallbackTab];
      if (btn) {
        const rect = btn.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return { x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.5 };
        }
      }
    }
    return {
      x: (window.innerWidth || 1280) * 0.5,
      y: (window.innerHeight || 800) * 0.45,
    };
  }, []);

  const navigateToTab = useCallback(
    (
      nextTab: NavTab,
      explicitOrigin?: PortalOrigin,
      options?: { readonly targetDevicesSubView?: 'peers' | 'terminal' },
    ): void => {
      if (nextTab === 'messages') {
        setHasVisitedMessages(true);
      }
      if (nextTab === 'vault') {
        setHasVisitedVault(true);
      }
      const nextSubView =
        nextTab === 'devices' ? (options?.targetDevicesSubView ?? 'peers') : undefined;
      if (nextSubView === 'terminal') {
        setHasVisitedTerminal(true);
      }
      if (nextTab === activeTabRef.current) {
        if (nextSubView && nextSubView !== devicesSubViewRef.current) {
          setDevicesSubView(nextSubView);
        }
        return;
      }
      const origin = explicitOrigin ?? resolvePortalOrigin(nextTab);
      portalRef.current?.trigger(origin, {
        durationMs: 380,
        clipTarget: workspaceRef.current,
      });
      if (nextSubView) {
        setDevicesSubView(nextSubView);
      }
      setActiveTab(nextTab);
    },
    [resolvePortalOrigin],
  );

  const openTerminalTab = useCallback((): void => {
    setHasVisitedTerminal(true);
    navigateToTab('devices', undefined, { targetDevicesSubView: 'terminal' });
  }, [navigateToTab]);

  const ssh = useSshSessions({
    api,
    peerConfigs: preferences.peerConfigs,
    onOpenTerminalTab: openTerminalTab,
  });

  // Global Cmd+1..3, Cmd+, navigation & Cmd+\ (or Cmd+B outside text fields) sidebar collapse shortcuts
  const navigateToTabRef = useRef(navigateToTab);
  navigateToTabRef.current = navigateToTab;
  const toggleSidebarRef = useRef(toggleSidebar);
  toggleSidebarRef.current = toggleSidebar;
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (document.querySelector('[aria-modal="true"]')) {
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
        return;
      }
      if (event.key === '1') {
        event.preventDefault();
        navigateToTabRef.current('devices', undefined, { targetDevicesSubView: 'peers' });
      } else if (event.key === '2') {
        event.preventDefault();
        navigateToTabRef.current('messages');
      } else if (event.key === '3') {
        event.preventDefault();
        navigateToTabRef.current('vault');
      } else if (event.key === ',') {
        event.preventDefault();
        navigateToTabRef.current('settings');
      } else if (
        event.key === '\\' ||
        (event.key.toLowerCase() === 'b' && !isEditableKeyboardTarget(event.target))
      ) {
        event.preventDefault();
        toggleSidebarRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const refreshMobileCompanionStatus = useCallback(async (): Promise<void> => {
    const reqSeq = ++mobileStatusReqSeqRef.current;
    mobileRefreshInFlightCountRef.current += 1;
    try {
      const status = await api.getMobileCompanionStatus();
      if (shellMountedRef.current && mobileStatusReqSeqRef.current === reqSeq) {
        setMobileCompanionStatus((prev) =>
          areMobileCompanionStatusesEqual(prev, status) ? prev : status,
        );
      }
    } catch {
      // Non-fatal: keep last known status until user retries or toggles
    } finally {
      mobileRefreshInFlightCountRef.current = Math.max(
        0,
        mobileRefreshInFlightCountRef.current - 1,
      );
    }
  }, [api]);

  const refreshMacSystemStatus = useCallback(async (): Promise<void> => {
    const reqSeq = ++macSystemReqSeqRef.current;
    macSystemRefreshInFlightCountRef.current += 1;
    try {
      const res = await api.getMacSystemStatus();
      if (!shellMountedRef.current || macSystemReqSeqRef.current !== reqSeq) {
        return;
      }
      if (res.ok) {
        setMacSystemStatus({
          macName: res.macName,
          battery: res.battery,
          keepAwake: res.keepAwake,
          accessibilityGranted: res.accessibilityGranted ?? null,
          updatedAt: res.updatedAt,
        });
        setMacSystemError(null);
      } else {
        setMacSystemError(res.message);
      }
    } catch (error: unknown) {
      if (shellMountedRef.current && macSystemReqSeqRef.current === reqSeq) {
        setMacSystemError(getErrorMessage(error, '读取 Mac 电源状态失败'));
      }
    } finally {
      macSystemRefreshInFlightCountRef.current = Math.max(
        0,
        macSystemRefreshInFlightCountRef.current - 1,
      );
    }
  }, [api]);

  // Initial bootstrap load (parallel)
  const { refreshSystemStatus } = engines;
  useEffect(() => {
    let active = true;
    void Promise.allSettled([
      api.getPreferences(),
      api.getSlackListenerState(),
      api.listSlackTodos('pending'),
      api.getDesktopUpdateStatus(),
      api.im ? api.im.getStatus() : Promise.resolve(null),
    ]).then(([prefRes, listenerRes, slackListRes, updateStatusRes, imStatusRes]) => {
      if (!active) {
        return;
      }
      if (prefRes.status === 'fulfilled') {
        commitPreferences(prefRes.value);
      }
      if (listenerRes.status === 'fulfilled') {
        setSlackListenerState(listenerRes.value);
      }
      if (slackListRes.status === 'fulfilled' && slackListRes.value.ok) {
        setSlackCounts(slackListRes.value.counts);
      }
      if (updateStatusRes.status === 'fulfilled') {
        setDesktopUpdateStatus(updateStatusRes.value);
      }
      if (imStatusRes.status === 'fulfilled' && imStatusRes.value) {
        setImUnreadTotal(imStatusRes.value.unreadTotal);
        setLocalImConnected(imStatusRes.value.connected);
        if (imStatusRes.value.url) {
          setLocalImUrl(imStatusRes.value.url);
        }
      }
    });

    void refreshSystemStatus();
    void refreshMobileCompanionStatus();

    return () => {
      active = false;
    };
  }, [api, commitPreferences, refreshSystemStatus, refreshMobileCompanionStatus]);

  // App-level Desktop Self-Updater push listener
  useEffect(() => {
    const unsubscribe = api.onDesktopUpdateEvent((event: DesktopUpdatePushEvent) => {
      if (event.type === 'status_changed') {
        setDesktopUpdateStatus(event.status);
      }
    });
    return unsubscribe;
  }, [api]);

  // App-level Slack push listener so badges & notification clicks work from any tab
  useEffect(() => {
    const unsubscribe = api.onSlackEvent((event: SlackPushEvent) => {
      switch (event.type) {
        case 'listener_state':
          setSlackListenerState(event.state);
          break;
        case 'todos_updated':
          setSlackCounts(event.counts);
          if (event.focusTodoId !== undefined) {
            setFocusTodoId(event.focusTodoId);
            navigateToTab('messages');
          }
          break;
        case 'assist_stream':
        case 'draft_updated':
          // Consumed by mounted SlackInboxView
          break;
        default:
          assertNever(event, 'Unhandled SlackPushEvent');
      }
    });
    return unsubscribe;
  }, [api, navigateToTab]);

  // App-level Mobile Bridge push listener (companion status, remote preferences, active tunnels)
  const { refreshActiveTunnels } = engines;
  useEffect(() => {
    const unsubscribe = api.onMobileBridgeEvent((event: MobileBridgePushEvent) => {
      switch (event.type) {
        case 'companion_status_changed':
          setMobileCompanionStatus((prev) =>
            prev
              ? prev.connectedClients === event.connectedClients && prev.running === event.running
                ? prev
                : { ...prev, connectedClients: event.connectedClients, running: event.running }
              : prev,
          );
          void refreshMobileCompanionStatus();
          break;
        case 'preferences_updated':
          void api
            .getPreferences()
            .then((next) => {
              if (shellMountedRef.current) {
                commitPreferences(next);
              }
            })
            .catch(() => undefined);
          void refreshMacSystemStatus();
          break;
        case 'tunnels_updated':
          void refreshActiveTunnels();
          break;
        case 'clipboard_changed':
        case 'active_app_changed':
        case 'drop_created':
        case 'drop_deleted':
          // Consumed by MobileBridgePopover or mobile clients
          break;
        default:
          assertNever(event, 'Unhandled MobileBridgePushEvent');
      }
    });
    return unsubscribe;
  }, [
    api,
    commitPreferences,
    refreshActiveTunnels,
    refreshMacSystemStatus,
    refreshMobileCompanionStatus,
  ]);

  // App-level Agent IM push listener for global unread badge & macOS notification jump-to-chat
  useEffect(() => {
    if (!api.im) {
      return undefined;
    }
    const unsubscribe = api.im.onEvent((event: LocalImPushEvent) => {
      switch (event.type) {
        case 'im_status':
          setImUnreadTotal(event.status.unreadTotal);
          setLocalImConnected(event.status.connected);
          if (event.status.url) {
            setLocalImUrl(event.status.url);
          }
          break;
        case 'im_navigate':
          setImFocusTarget({
            chatId: event.chatId,
            topicId: event.topicId ?? null,
            messageId: event.messageId ?? null,
          });
          navigateToTab('messages');
          break;
        case 'im_ready':
        case 'im_pts':
        case 'im_stream':
        case 'im_service':
        case 'im_slack_bridge':
          // Consumed by mounted UnifiedMessagesView / Settings
          break;
        default:
          assertNever(event, 'Unhandled LocalImPushEvent');
      }
    });
    return unsubscribe;
  }, [api, navigateToTab]);

  // App-level Vault push listener (Quick Access -> Open Main Window on Vault tab)
  useEffect(() => {
    if (!api.vault) {
      return undefined;
    }
    const unsubscribe = api.vault.onEvent((event) => {
      if (event.type === 'vault_open_main') {
        navigateToTab('vault');
      }
    });
    return unsubscribe;
  }, [api, navigateToTab]);

  // Clipboard, RustDesk launch & external URL helpers
  const handleCopyIp = useCallback(
    async (ip: string): Promise<void> => {
      try {
        const res = await api.copyToClipboard(ip);
        if (res.ok) {
          notify(`已复制 ${ip}`, 'emerald');
        } else {
          notify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        notify(getErrorMessage(error, '复制失败'), 'crimson');
      }
    },
    [api, notify],
  );

  const handleLaunchRustDesk = useCallback(
    async (peer: TailscalePeer): Promise<void> => {
      portalRef.current?.trigger(resolvePortalOrigin('devices'), { durationMs: 360 });
      try {
        const res = await api.launchRustDesk(peer.ip);
        if (res.ok) {
          notify(`已拉起远程桌面连接 ${res.target}`, 'emerald');
        } else {
          notify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        notify(getErrorMessage(error, '启动远程桌面失败'), 'crimson');
      }
    },
    [api, notify, resolvePortalOrigin],
  );

  const handleOpenExternalUrl = useCallback(
    async (url: string): Promise<void> => {
      try {
        const res = await api.openExternalUrl(url);
        if (!res.ok) {
          notify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        notify(getErrorMessage(error, '打开外链失败'), 'crimson');
      }
    },
    [api, notify],
  );

  // Preference mutations
  const handleSavePeerConfig = useCallback(
    async (input: SavePeerConfigInput): Promise<void> => {
      const next = await api.savePeerConfig(input);
      commitPreferences(next);
      notify('已保存设备配置', 'emerald');
    },
    [api, commitPreferences, notify],
  );

  const handleUpsertPortPreset = useCallback(
    async (preset: UpsertPortPresetInput): Promise<void> => {
      const next = await api.upsertPortPreset(preset);
      commitPreferences(next);
      notify(`已保存端口预设「${preset.title}」`, 'emerald');
    },
    [api, commitPreferences, notify],
  );

  const handleDeletePortPreset = useCallback(
    async (presetId: string): Promise<void> => {
      const next = await api.deletePortPreset(presetId);
      commitPreferences(next);
      notify('已删除端口预设', 'neutral');
    },
    [api, commitPreferences, notify],
  );

  const handleChangeSshFontSize = useCallback(
    async (fontSize: number): Promise<void> => {
      try {
        const next = await api.setSshFontSize(fontSize);
        commitPreferences(next);
      } catch (error: unknown) {
        notify(getErrorMessage(error, '保存终端字号失败'), 'crimson');
      }
    },
    [api, commitPreferences, notify],
  );

  const handleSetVaultQuickAccessShortcut = useCallback(
    async (shortcut: string): Promise<void> => {
      const next = await api.setVaultQuickAccessShortcut(shortcut);
      commitPreferences(next);
      notify(
        next.vaultQuickAccessShortcut.trim().length > 0
          ? '密码库快速访问快捷键已保存并立即生效'
          : '已禁用密码库快速访问快捷键',
        'emerald',
      );
    },
    [api, commitPreferences, notify],
  );

  // Theme change with rollback on IPC failure
  const handleChangeTheme = useCallback(
    async (theme: ThemeMode): Promise<void> => {
      const reqSeq = ++themeReqSeqRef.current;
      setPreferences((prev) => ({ ...prev, theme }));
      try {
        const next = await api.setTheme(theme);
        if (themeReqSeqRef.current === reqSeq) {
          commitPreferences(next);
        }
      } catch (error: unknown) {
        if (themeReqSeqRef.current === reqSeq) {
          const rollbackTheme = confirmedPrefsRef.current.theme;
          setPreferences((prev) => ({ ...prev, theme: rollbackTheme }));
        }
        notify(getErrorMessage(error, '保存主题偏好失败'), 'crimson');
      }
    },
    [api, commitPreferences, notify],
  );

  // Appearance (dark preset / colors / UI font / UI scale) change with rollback on IPC failure
  const handleUpdateAppearance = useCallback(
    async (patch: UiAppearancePatch): Promise<void> => {
      const reqSeq = ++appearanceReqSeqRef.current;
      setPreferences((prev) => ({
        ...prev,
        ...resolveAppearancePatch(prev, patch),
      }));
      try {
        const next = await api.updateAppearance(patch);
        if (appearanceReqSeqRef.current === reqSeq) {
          commitPreferences(next);
        }
      } catch (error: unknown) {
        if (appearanceReqSeqRef.current === reqSeq) {
          const confirmed = confirmedPrefsRef.current;
          setPreferences((prev) => ({
            ...prev,
            darkPreset: confirmed.darkPreset,
            darkBgColor: confirmed.darkBgColor,
            darkFgColor: confirmed.darkFgColor,
            uiFontFamily: confirmed.uiFontFamily,
            uiZoomFactor: confirmed.uiZoomFactor,
          }));
        }
        notify(getErrorMessage(error, '保存外观与排版设置失败'), 'crimson');
      }
    },
    [api, commitPreferences, notify],
  );

  // Slack doctor & config actions
  const handleRunSlackDoctor = useCallback(async (): Promise<SlackDoctorResult> => {
    setSlackDoctor((prev) => ({ state: { status: 'loading' }, checkedAt: prev.checkedAt }));
    try {
      const report = await api.doctorSlackInbox();
      const saved = saveCachedSlackDoctor(report);
      setSlackDoctor({ state: { status: 'ready', data: saved.report }, checkedAt: saved.checkedAt });
      return report;
    } catch (error: unknown) {
      setSlackDoctor((prev) => ({
        state: {
          status: 'error',
          message: getErrorMessage(error, 'Slack 收件箱诊断失败'),
        },
        checkedAt: prev.checkedAt,
      }));
      throw error;
    }
  }, [api]);

  const handleDoctorReportFromInbox = useCallback(
    (report: SlackDoctorResult, checkedAt: number): void => {
      setSlackDoctor({ state: { status: 'ready', data: report }, checkedAt });
    },
    [],
  );

  const handleStartLocalIm = useCallback(async (): Promise<void> => {
    if (!api.im?.startService || startingLocalIm) {
      return;
    }
    setStartingLocalIm(true);
    try {
      const res = await api.im.startService();
      if (res.ok) {
        clearCachedSlackDoctor();
        setSlackDoctor({ state: { status: 'idle' }, checkedAt: null });
        notify('local-im-agent 已启动，正在恢复 Slack 与 Agent IM 连接', 'emerald');
        const [status, listener] = await Promise.all([
          api.im.getStatus().catch(() => null),
          api.getSlackListenerState().catch(() => null),
        ]);
        if (status) {
          setLocalImConnected(status.connected);
          setImUnreadTotal(status.unreadTotal);
          if (status.url) {
            setLocalImUrl(status.url);
          }
        }
        if (listener) {
          setSlackListenerState(listener);
        }
      } else {
        notify(res.message || '启动 local-im-agent 失败', 'crimson');
      }
    } catch (error: unknown) {
      notify(getErrorMessage(error, '启动 local-im-agent 失败'), 'crimson');
    } finally {
      setStartingLocalIm(false);
    }
  }, [api, notify, startingLocalIm]);

  const handleRestartSlackListener = useCallback(async (): Promise<void> => {
    try {
      const res = await api.restartSlackListener();
      if (res.ok) {
        clearCachedSlackDoctor();
        setSlackDoctor({ state: { status: 'idle' }, checkedAt: null });
        const listener = await api.getSlackListenerState().catch(() => null);
        if (listener) {
          setSlackListenerState(listener);
        }
        notify('已向 local-im-agent 发送 Slack 监听重连指令', 'emerald');
      } else {
        notify(res.message || '重连 Slack 监听失败', 'crimson');
      }
    } catch (error: unknown) {
      notify(getErrorMessage(error, '重连 Slack 监听失败'), 'crimson');
    }
  }, [api, notify]);

  const handleChangeSlackSyncHours = useCallback(
    async (hours: SlackSyncHours): Promise<void> => {
      const reqSeq = ++slackSyncHoursReqSeqRef.current;
      setPreferences((prev) => ({ ...prev, slackSyncHours: hours }));
      try {
        const next = await api.setSlackSyncHours(hours);
        if (slackSyncHoursReqSeqRef.current === reqSeq) {
          commitPreferences(next);
        }
      } catch (error: unknown) {
        if (slackSyncHoursReqSeqRef.current === reqSeq) {
          const rollbackHours = confirmedPrefsRef.current.slackSyncHours;
          setPreferences((prev) => ({ ...prev, slackSyncHours: rollbackHours }));
        }
        notify(getErrorMessage(error, '保存 Slack 补拉时长失败'), 'crimson');
      }
    },
    [api, commitPreferences, notify],
  );

  const handleChangeSlackAgyConfig = useCallback(
    async (input: SlackAgyConfigInput): Promise<void> => {
      const reqSeq = ++slackAgyConfigReqSeqRef.current;
      setPreferences((prev) => ({
        ...prev,
        slackAgyModel: input.model,
        slackAgyEffort: input.effort,
      }));
      try {
        const next = await api.setSlackAgyConfig(input);
        if (slackAgyConfigReqSeqRef.current === reqSeq) {
          commitPreferences(next);
        }
      } catch (error: unknown) {
        if (slackAgyConfigReqSeqRef.current === reqSeq) {
          const { slackAgyModel, slackAgyEffort } = confirmedPrefsRef.current;
          setPreferences((prev) => ({
            ...prev,
            slackAgyModel,
            slackAgyEffort,
          }));
        }
        notify(getErrorMessage(error, '保存 AGY 模型与思考深度失败'), 'crimson');
      }
    },
    [api, commitPreferences, notify],
  );

  const handleUpdateSlackSettings = useCallback(
    async (patch: SlackPreferencesPatch): Promise<void> => {
      const reqSeq = ++slackSettingsReqSeqRef.current;
      setPreferences((prev) => ({
        ...prev,
        ...patch,
      }));
      try {
        const next = await api.updateSlackSettings(patch);
        if (slackSettingsReqSeqRef.current === reqSeq) {
          commitPreferences(next);
        }
      } catch (error: unknown) {
        if (slackSettingsReqSeqRef.current === reqSeq) {
          setPreferences(confirmedPrefsRef.current);
        }
        notify(getErrorMessage(error, '保存 Slack 偏好设置失败'), 'crimson');
        throw error;
      }
    },
    [api, commitPreferences, notify],
  );

  // Mobile Companion Settings sync & lightweight polling ONLY on the mobile settings section
  const isViewingMobileSettings = activeTab === 'settings' && settingsSection === 'mobile';
  useEffect(() => {
    if (!isViewingMobileSettings) {
      return;
    }
    void refreshMobileCompanionStatus();
  }, [isViewingMobileSettings, refreshMobileCompanionStatus]);

  const isMobileCompanionEnabled =
    mobileCompanionStatus !== null
      ? mobileCompanionStatus.enabled
      : preferences.mobileCompanionEnabled;
  const shouldPollMobileCompanion = isViewingMobileSettings && isMobileCompanionEnabled;

  useEffect(() => {
    if (!shouldPollMobileCompanion) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      if (document.hidden || mobileRefreshInFlightCountRef.current > 0) {
        return;
      }
      void refreshMobileCompanionStatus();
    }, MOBILE_COMPANION_POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [shouldPollMobileCompanion, refreshMobileCompanionStatus]);

  const handleRefreshSettingsAll = useCallback(async (): Promise<void> => {
    await Promise.all([
      refreshSystemStatus(),
      refreshMobileCompanionStatus(),
      refreshMacSystemStatus(),
    ]);
  }, [refreshSystemStatus, refreshMobileCompanionStatus, refreshMacSystemStatus]);

  // Refresh Mac battery, keep-awake & Accessibility status while viewing Mobile Companion settings
  useEffect(() => {
    if (!isViewingMobileSettings) {
      return undefined;
    }
    void refreshMacSystemStatus();
    const handleWindowFocus = (): void => {
      if (!document.hidden && macSystemRefreshInFlightCountRef.current === 0) {
        void refreshMacSystemStatus();
      }
    };
    window.addEventListener('focus', handleWindowFocus);
    const timer = window.setInterval(() => {
      if (document.hidden || macSystemRefreshInFlightCountRef.current > 0) {
        return;
      }
      void refreshMacSystemStatus();
    }, MAC_SYSTEM_STATUS_POLL_MS);
    return () => {
      window.removeEventListener('focus', handleWindowFocus);
      window.clearInterval(timer);
    };
  }, [isViewingMobileSettings, refreshMacSystemStatus]);

  const handleSetMacKeepAwake = useCallback(
    async (input: MacKeepAwakeInput): Promise<void> => {
      if (keepAwakeInFlightRef.current) {
        return;
      }
      keepAwakeInFlightRef.current = true;
      setBusyKeepAwake(true);
      const reqSeq = ++macSystemReqSeqRef.current;
      try {
        const res = await api.setMacKeepAwake(input);
        if (!shellMountedRef.current) {
          return;
        }
        if (res.ok) {
          if (macSystemReqSeqRef.current === reqSeq) {
            setMacSystemStatus({
              macName: res.macName,
              battery: res.battery,
              keepAwake: res.keepAwake,
              accessibilityGranted: res.accessibilityGranted ?? null,
              updatedAt: res.updatedAt,
            });
            setMacSystemError(null);
          }
          if (res.keepAwake.active) {
            const mins = res.keepAwake.durationMinutes ?? input.durationMinutes ?? 120;
            notify(`已开启 Mac 防休眠（保持亮屏 ${mins} 分钟）`, 'emerald');
          } else {
            notify('已关闭 Mac 防休眠，恢复系统默认休眠策略', 'neutral');
          }
        } else {
          if (macSystemReqSeqRef.current === reqSeq) {
            setMacSystemError(res.message);
          }
          notify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        const msg = getErrorMessage(error, '切换 Mac 防休眠状态失败');
        if (shellMountedRef.current && macSystemReqSeqRef.current === reqSeq) {
          setMacSystemError(msg);
        }
        notify(msg, 'crimson');
      } finally {
        keepAwakeInFlightRef.current = false;
        if (shellMountedRef.current) {
          setBusyKeepAwake(false);
        }
      }
    },
    [api, notify],
  );

  const handleWakeMacDisplay = useCallback(async (): Promise<void> => {
    if (wakeDisplayInFlightRef.current) {
      return;
    }
    wakeDisplayInFlightRef.current = true;
    setBusyWakeDisplay(true);
    try {
      const res = await api.wakeMacDisplay();
      if (!shellMountedRef.current) {
        return;
      }
      if (res.ok) {
        notify('已发送 Mac 亮屏唤醒指令', 'emerald');
      } else {
        notify(res.message, 'crimson');
      }
    } catch (error: unknown) {
      notify(getErrorMessage(error, '唤醒屏幕失败'), 'crimson');
    } finally {
      wakeDisplayInFlightRef.current = false;
      if (shellMountedRef.current) {
        setBusyWakeDisplay(false);
      }
    }
  }, [api, notify]);

  const handleSetMobileCompanionEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      const reqSeq = ++mobileStatusReqSeqRef.current;
      try {
        const next = await api.setMobileCompanionEnabled(enabled);
        if (mobileStatusReqSeqRef.current === reqSeq) {
          setMobileCompanionStatus(next);
          confirmedPrefsRef.current = {
            ...confirmedPrefsRef.current,
            mobileCompanionEnabled: next.enabled,
            mobileCompanionPort: next.port,
          };
          setPreferences((prev) => ({
            ...prev,
            mobileCompanionEnabled: next.enabled,
            mobileCompanionPort: next.port,
          }));
        }
        if (!enabled) {
          notify('已关闭移动端联机服务', 'neutral');
        } else if (next.running && next.bindHost) {
          notify(`已开启移动端联机（仅 Tailnet ${next.bindHost}:${next.port}）`, 'emerald');
        } else {
          notify(
            next.error ?? '已开启联机开关，但尚未检测到可用的 Tailnet 100.x 地址',
            'amber',
          );
        }
      } catch (error: unknown) {
        notify(getErrorMessage(error, '切换移动端联机状态失败'), 'crimson');
      }
    },
    [api, notify],
  );

  const handleCreateMobilePairingSession = useCallback(async (): Promise<MobilePairingResult | null> => {
    const reqSeq = ++mobileStatusReqSeqRef.current;
    try {
      const result = await api.createMobilePairingSession();
      if (mobileStatusReqSeqRef.current === reqSeq) {
        setMobileCompanionStatus(result.status);
      }
      if (result.ok) {
        notify('已生成新的 6 位配对码（5 分钟内有效）', 'emerald');
      } else {
        notify(result.message, 'crimson');
      }
      return result;
    } catch (error: unknown) {
      notify(getErrorMessage(error, '生成配对二维码失败'), 'crimson');
      return null;
    }
  }, [api, notify]);

  const handleRevokeMobileDevice = useCallback(
    async (deviceId: string): Promise<void> => {
      const reqSeq = ++mobileStatusReqSeqRef.current;
      try {
        const next = await api.revokeMobileDevice(deviceId);
        if (mobileStatusReqSeqRef.current === reqSeq) {
          setMobileCompanionStatus(next);
        }
        notify('已吊销该移动设备的访问权限', 'neutral');
      } catch (error: unknown) {
        notify(getErrorMessage(error, '吊销移动设备失败'), 'crimson');
      }
    },
    [api, notify],
  );

  const handleRevokeAllMobileDevices = useCallback(async (): Promise<void> => {
    const reqSeq = ++mobileStatusReqSeqRef.current;
    try {
      const next = await api.revokeAllMobileDevices();
      if (mobileStatusReqSeqRef.current === reqSeq) {
        setMobileCompanionStatus(next);
      }
      notify('已清空全部已配对移动设备', 'neutral');
    } catch (error: unknown) {
      notify(getErrorMessage(error, '清空已配对设备失败'), 'crimson');
    }
  }, [api, notify]);

  const handleCopyMobilePairingCode = useCallback(
    async (code: string): Promise<void> => {
      try {
        const res = await api.copyToClipboard(code);
        if (res.ok) {
          notify(`已复制配对码 ${code}`, 'emerald');
        } else {
          notify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        notify(getErrorMessage(error, '复制配对码失败'), 'crimson');
      }
    },
    [api, notify],
  );

  const handleCheckDesktopUpdates = useCallback(async (): Promise<void> => {
    try {
      const next = await api.checkDesktopUpdates();
      setDesktopUpdateStatus(next);
      if (next.error) {
        notify(next.error, 'crimson');
      } else if (next.updateAvailable && next.latestVersion) {
        notify(`发现新版本 v${next.latestVersion}`, 'emerald');
      } else if (next.message) {
        notify(next.message, 'neutral');
      }
    } catch (error: unknown) {
      notify(getErrorMessage(error, '检查应用更新失败'), 'crimson');
    }
  }, [api, notify]);

  const handleInstallDesktopUpdate = useCallback(async (): Promise<void> => {
    try {
      const res = await api.installDesktopUpdate();
      if (res.ok) {
        notify('已开始安装更新，应用将自动重启', 'emerald');
      } else {
        notify(res.message, 'crimson');
      }
    } catch (error: unknown) {
      notify(getErrorMessage(error, '安装更新失败'), 'crimson');
    }
  }, [api, notify]);

  const handleCancelDesktopUpdate = useCallback(async (): Promise<void> => {
    try {
      const res = await api.cancelDesktopUpdate();
      if (res.ok) {
        notify('已取消下载更新', 'neutral');
      } else {
        notify(res.message, 'crimson');
      }
    } catch (error: unknown) {
      notify(getErrorMessage(error, '取消更新失败'), 'crimson');
    }
  }, [api, notify]);

  const handleSetDesktopUpdateFeedUrl = useCallback(
    async (feedUrl: string): Promise<void> => {
      try {
        const next = await api.setDesktopUpdateFeedUrl(feedUrl);
        setDesktopUpdateStatus(next);
        notify(next.message ?? '已保存更新源配置', 'emerald');
      } catch (error: unknown) {
        notify(getErrorMessage(error, '保存更新源失败'), 'crimson');
      }
    },
    [api, notify],
  );

  const openSettingsSection = useCallback(
    (section: SettingsSection): void => {
      setSettingsSection(section);
      navigateToTab('settings');
    },
    [navigateToTab],
  );

  const openNetworkSettings = useCallback((): void => {
    openSettingsSection('network');
  }, [openSettingsSection]);

  const openMobileSettings = useCallback((): void => {
    openSettingsSection('mobile');
  }, [openSettingsSection]);

  const openSlackSettings = useCallback((): void => {
    openSettingsSection('slack');
  }, [openSettingsSection]);

  const openGeneralSettings = useCallback((): void => {
    openSettingsSection('general');
  }, [openSettingsSection]);

  const handleClearImFocusTarget = useCallback((): void => {
    setImFocusTarget(null);
  }, []);

  const goToDevicesTab = useCallback((): void => {
    navigateToTab('devices', undefined, { targetDevicesSubView: 'peers' });
  }, [navigateToTab]);

  const { handleSetTailscaleConnected } = engines;
  const handleConnectTailscale = useCallback((): Promise<void> => {
    return handleSetTailscaleConnected(true);
  }, [handleSetTailscaleConnected]);

  const handleClearFocusTodo = useCallback((): void => {
    setFocusTodoId(null);
  }, []);

  const vaultPeers = useMemo<readonly TailscalePeer[]>(() => {
    if (engines.tailscaleState.status !== 'ready') {
      return [];
    }
    const list: TailscalePeer[] = [];
    if (engines.tailscaleState.self) {
      list.push(engines.tailscaleState.self);
    }
    for (const peer of engines.tailscaleState.peers) {
      if (!list.some((existing) => existing.id === peer.id)) {
        list.push(peer);
      }
    }
    return list;
  }, [engines.tailscaleState]);

  const badgeForTab = (
    tab: NavTab,
  ): {
    readonly value: number;
    readonly emphasize: boolean;
    readonly detail?: string;
  } | null => {
    switch (tab) {
      case 'devices': {
        const online = engines.onlinePeers.length;
        const sshCount = ssh.sshSessions.length;
        if (online <= 0 && sshCount <= 0) {
          return null;
        }
        const detail =
          sshCount > 0 ? `在线 ${online} 台 · SSH 会话 ${sshCount}` : undefined;
        return { value: online > 0 ? online : sshCount, emphasize: false, detail };
      }
      case 'messages': {
        const total = imUnreadTotal + slackCounts.pending;
        if (total <= 0) {
          return null;
        }
        const detail =
          imUnreadTotal > 0 && slackCounts.pending > 0
            ? `Agent IM ${imUnreadTotal} · Slack ${slackCounts.pending}`
            : undefined;
        return { value: total, emphasize: true, detail };
      }
      case 'vault':
        return null;
      case 'settings':
        return null;
      default:
        return assertNever(tab, 'Unhandled NavTab');
    }
  };

  const renderNavButton = (item: NavItemSpec): ReactElement => {
    const active = activeTab === item.id;
    const badge = badgeForTab(item.id);
    const tooltip = badge?.detail
      ? `${item.label} · ${badge.detail} (${item.shortcut})`
      : badge
        ? `${item.label} · ${badge.value} (${item.shortcut})`
        : `${item.label} (${item.shortcut})`;
    return (
      <button
        ref={(el) => {
          navButtonRefs.current[item.id] = el;
        }}
        type="button"
        aria-current={active ? 'page' : undefined}
        aria-label={sidebarCollapsed ? item.label : undefined}
        title={sidebarCollapsed || badge?.detail ? tooltip : undefined}
        onClick={(event) => {
          const hasPointerCoords = event.clientX !== 0 || event.clientY !== 0;
          navigateToTab(
            item.id,
            hasPointerCoords ? { x: event.clientX, y: event.clientY } : undefined,
          );
        }}
        className={`relative flex h-10 w-full items-center rounded-xl border text-[13px] transition-colors duration-150 ${
          active
            ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft font-bold text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
            : 'border-transparent font-semibold text-sf-text/80 hover:bg-sf-recessed hover:text-sf-text'
        }`}
      >
        {/* Fixed 38px inner slot (+ 1px left/right button borders = 40px) aligns icon center to exact x=32px matching Orb */}
        <span className="flex h-full w-[38px] shrink-0 items-center justify-center">
          <CosmicIcon
            glyph={item.glyph}
            size={17}
            className={`shrink-0 ${active ? 'text-sf-text' : 'text-sf-muted'}`}
          />
        </span>

        {/* Always-mounted nowrap label/badge smoothly fades without wrapping or height jump */}
        <span
          aria-hidden={sidebarCollapsed || undefined}
          className={`flex min-w-0 flex-1 items-center justify-between gap-2 overflow-hidden whitespace-nowrap pr-2.5 transition-opacity duration-150 ${
            sidebarCollapsed ? 'pointer-events-none opacity-0' : 'opacity-100'
          }`}
        >
          <span className="truncate">{item.label}</span>
          {badge ? (
            <span
              className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none sf-tabular ${
                badge.emphasize
                  ? 'bg-[var(--sf-amber-soft)] text-sf-amber'
                  : active
                    ? 'bg-sf-accent-soft text-sf-text'
                    : 'bg-sf-recessed text-sf-muted'
              }`}
            >
              {badge.value}
            </span>
          ) : (
            <ShortcutKeys
              shortcut={item.shortcut}
              formatted
              className={`shrink-0 text-[10px] ${
                active ? 'text-sf-text/65' : 'text-sf-muted/55'
              }`}
            />
          )}
        </span>

        {sidebarCollapsed && badge ? (
          <span
            className={`pointer-events-none absolute -right-1 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[9.5px] font-semibold leading-none sf-tabular shadow-sm ${
              badge.emphasize
                ? 'bg-sf-amber text-sf-on-accent'
                : 'border border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text'
            }`}
          >
            {badge.value > 99 ? '99+' : badge.value}
          </span>
        ) : null}
      </button>
    );
  };

  const isTerminalVisible = activeTab === 'devices' && devicesSubView === 'terminal';

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-sf-bg text-sf-text">
      {/* Full-screen GPU 3D Gargantua wormhole / sumi-e singularity canvas (frozen when opaque terminal covers viewport) */}
      <SpacefoldAmbientCanvas paused={isTerminalVisible && ssh.sshSessions.length > 0} />

      <div className="relative z-10 flex h-full w-full flex-col overflow-hidden">
        {/* macOS hiddenInset immersive frosted drag bar (left 80px reserved for traffic lights) */}
        <header className="sf-drag relative z-30 flex h-11 shrink-0 items-center justify-between border-b border-[var(--sf-border-subtle)] bg-[var(--sf-topbar)] pl-[80px] pr-4 backdrop-blur-md">
          <div className="flex items-center gap-2 min-w-0">
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="sidebarToggle"
              aria-label={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
              aria-expanded={!sidebarCollapsed}
              title={sidebarCollapsed ? '展开侧边栏 (⌘\\)' : '折叠侧边栏 (⌘\\)'}
              onClick={toggleSidebar}
            />
            <span className="text-[13px] font-semibold tracking-tight text-sf-text truncate">
              {navTabTitle(activeTab, devicesSubView)}
            </span>
          </div>
          <div className="sf-no-drag flex items-center gap-2">
            <MobileBridgePopover
              api={api}
              companionStatus={mobileCompanionStatus}
              sendClipboardShortcut={preferences.sendClipboardShortcut}
              onRefreshCompanionStatus={refreshMobileCompanionStatus}
              onOpenCompanionSettings={openMobileSettings}
              onNotify={pushToast}
            />
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon={themeGlyph(preferences.theme)}
              aria-label={`切换外观主题，当前：${themeLabel(preferences.theme)}`}
              title={`主题：${themeLabel(preferences.theme)}（点击切换）`}
              onClick={() => void handleChangeTheme(nextThemeMode(preferences.theme))}
            >
              {themeLabel(preferences.theme)}
            </SpacefoldButton>
          </div>
        </header>

        {/* Main Layout: Collapsible Translucent Obsidian Sidebar + Breathing Workspace */}
        <div className="flex flex-1 min-h-0 overflow-hidden">
          <nav
            aria-label="主导航"
            data-sidebar-collapsed={sidebarCollapsed ? 'true' : 'false'}
            className={`flex shrink-0 flex-col justify-between overflow-hidden border-r border-[var(--sf-border-subtle)] bg-[var(--sf-sidebar)] px-3 py-4 backdrop-blur-md transition-[width] duration-200 ease-out motion-reduce:transition-none ${
              sidebarCollapsed ? 'w-[64px]' : 'w-[216px]'
            }`}
          >
            <div className="space-y-5">
              {/* Brand Lockup — fixed 40px height + fixed 40px left orb rail + nowrap fade prevents any jump */}
              <div
                title={sidebarCollapsed ? 'Spacefold Desk · Command Center' : undefined}
                className="flex h-10 items-center overflow-hidden"
              >
                <div className="flex h-10 w-10 shrink-0 items-center justify-center">
                  <SpacefoldOrb ambient size={32} className="shrink-0 text-sf-text" />
                </div>
                <div
                  aria-hidden={sidebarCollapsed || undefined}
                  className={`ml-2 min-w-0 overflow-hidden whitespace-nowrap transition-opacity duration-150 ${
                    sidebarCollapsed ? 'pointer-events-none opacity-0' : 'opacity-100'
                  }`}
                >
                  <p className="whitespace-nowrap text-[13.5px] font-bold leading-tight tracking-tight text-sf-text">
                    Spacefold Desk
                  </p>
                  <p className="mt-0.5 whitespace-nowrap text-[10px] uppercase leading-tight tracking-[0.14em] text-sf-muted">
                    Command Center
                  </p>
                </div>
              </div>

              {/* Primary Navigation */}
              <ul className="space-y-1">
                {PRIMARY_NAV_ITEMS.map((item) => (
                  <li key={item.id}>{renderNavButton(item)}</li>
                ))}
              </ul>
            </div>

            {/* Bottom-pinned Settings entry */}
            <div className="border-t border-[var(--sf-border-subtle)] pt-3">
              {renderNavButton(SETTINGS_NAV_ITEM)}
            </div>
          </nav>

          {/* Active View Surface — transparent so 3D ambient wormhole shines through frosted cards */}
          <div
            ref={workspaceRef}
            className="relative flex-1 min-w-0 overflow-hidden bg-transparent"
          >
            <SpacefoldProgressBar
              active={engines.globalSyncBusy}
              className="absolute inset-x-0 top-0 z-20 rounded-none"
            />

            {activeTab === 'devices' && devicesSubView === 'peers' ? (
              <SpacefoldErrorBoundary title="设备星图视图渲染异常">
                <DevicesView
                  tailscaleState={engines.tailscaleState}
                  daemonInfo={engines.daemonInfo}
                  rustDeskStatus={engines.rustDeskStatus}
                  preferences={preferences}
                  activeTunnels={engines.activeTunnels}
                  pingMap={engines.pingMap}
                  refreshing={engines.refreshingDevices}
                  pingingAll={engines.pingingAll}
                  busyDaemonAction={engines.busyDaemonAction}
                  sshSessionCount={ssh.sshSessions.length}
                  onOpenTerminal={openTerminalTab}
                  onRefresh={engines.refreshSystemStatus}
                  onPingPeer={engines.handlePingPeer}
                  onPingAll={engines.handlePingAll}
                  onCopyIp={handleCopyIp}
                  onLaunchRustDesk={handleLaunchRustDesk}
                  onOpenSsh={ssh.handleOpenPeerSsh}
                  onSavePeerConfig={handleSavePeerConfig}
                  onUpsertPortPreset={handleUpsertPortPreset}
                  onDeletePortPreset={handleDeletePortPreset}
                  onOpenPort={engines.handleOpenPort}
                  onCloseTunnel={engines.handleCloseTunnel}
                  onOpenExternalUrl={handleOpenExternalUrl}
                  onStartLogin={engines.handleStartTailscaleLogin}
                  onInstallEmbeddedDaemon={engines.handleInstallEmbeddedDaemon}
                  onConnectTailscale={handleConnectTailscale}
                  onOpenSettings={openNetworkSettings}
                  onNotify={notify}
                />
              </SpacefoldErrorBoundary>
            ) : null}

            {/* Lazy-load TerminalWorkspace inside Devices on first visit/session and keep mounted so active xterm PTY buffers survive tab switches */}
            {hasVisitedTerminal || isTerminalVisible || ssh.sshSessions.length > 0 ? (
              <div
                data-testid="terminal-keepalive-container"
                className={isTerminalVisible ? 'h-full w-full' : 'hidden'}
                aria-hidden={!isTerminalVisible || undefined}
              >
                <SpacefoldErrorBoundary title="SSH 终端工作区渲染异常">
                  <Suspense
                    fallback={
                      <div className="flex h-full flex-col items-center justify-center bg-sf-surface px-6 py-5">
                        <EmptyErrorState
                          kind="loading"
                          variant="bare"
                          title="正在加载 SSH 终端工作区…"
                          description="正在按需初始化内嵌 PTY 终端模块。"
                        />
                      </div>
                    }
                  >
                    <LazyTerminalWorkspace
                      api={api}
                      sessions={ssh.sshSessions}
                      activeSessionId={ssh.activeSshId}
                      onlinePeers={engines.onlinePeers}
                      preferences={preferences}
                      isViewVisible={isTerminalVisible}
                      onSelectSession={ssh.selectSshSession}
                      onOpenPeerSsh={ssh.handleOpenPeerSsh}
                      onReconnectSession={ssh.handleReconnectSsh}
                      onCloseSession={ssh.handleCloseSshSession}
                      onSessionStateChange={ssh.handleSshStateChange}
                      onChangeFontSize={handleChangeSshFontSize}
                      onGoToDevices={goToDevicesTab}
                    />
                  </Suspense>
                </SpacefoldErrorBoundary>
              </div>
            ) : null}

            {/* Lazy-load UnifiedMessagesView on first visit and keep alive via CSS hidden so drafts & SSE sync survive tab switches */}
            {hasVisitedMessages || activeTab === 'messages' ? (
              <div
                data-testid="messages-keepalive-container"
                className={activeTab === 'messages' ? 'h-full w-full' : 'hidden'}
                aria-hidden={activeTab !== 'messages' || undefined}
              >
                <SpacefoldErrorBoundary title="消息中心渲染异常">
                  <Suspense
                    fallback={
                      <div className="flex h-full flex-col items-center justify-center bg-sf-surface px-6 py-5">
                        <EmptyErrorState
                          kind="loading"
                          variant="bare"
                          title="正在加载消息中心…"
                          description="正在按需初始化统一 Agent IM 与 Slack 消息工作区。"
                        />
                      </div>
                    }
                  >
                    <LazyUnifiedMessagesView
                      api={api}
                      isActive={activeTab === 'messages'}
                      listenerState={slackListenerState}
                      preferences={preferences}
                      slackSyncHours={preferences.slackSyncHours}
                      slackAgyModel={preferences.slackAgyModel}
                      slackAgyEffort={preferences.slackAgyEffort}
                      focusTodoId={focusTodoId}
                      onClearFocusTodo={handleClearFocusTodo}
                      onCountsUpdated={setSlackCounts}
                      onListenerStateUpdated={setSlackListenerState}
                      onChangeSlackSyncHours={handleChangeSlackSyncHours}
                      onChangeSlackAgyConfig={handleChangeSlackAgyConfig}
                      onUpdateSlackSettings={handleUpdateSlackSettings}
                      onDoctorReport={handleDoctorReportFromInbox}
                      onOpenSlackSettings={openSlackSettings}
                      imFocusTarget={imFocusTarget}
                      onClearImFocusTarget={handleClearImFocusTarget}
                      onImUnreadTotalChange={setImUnreadTotal}
                      onOpenGeneralSettings={openGeneralSettings}
                      onOpenExternalUrl={handleOpenExternalUrl}
                      onNotify={pushToast}
                    />
                  </Suspense>
                </SpacefoldErrorBoundary>
              </div>
            ) : null}

            {/* Lazy-load VaultView on first visit and keep alive via CSS hidden */}
            {hasVisitedVault || activeTab === 'vault' ? (
              <div
                data-testid="vault-keepalive-container"
                className={activeTab === 'vault' ? 'h-full w-full' : 'hidden'}
                aria-hidden={activeTab !== 'vault' || undefined}
              >
                <SpacefoldErrorBoundary title="密码库视图渲染异常">
                  <Suspense
                    fallback={
                      <div className="flex h-full flex-col items-center justify-center bg-sf-surface px-6 py-5">
                        <EmptyErrorState
                          kind="loading"
                          variant="bare"
                          title="正在加载 Spacefold 密码库…"
                          description="正在按需初始化端到端加密凭据工作区。"
                        />
                      </div>
                    }
                  >
                    <LazyVaultView
                      api={api}
                      isActive={activeTab === 'vault'}
                      peers={vaultPeers}
                      peerConfigs={preferences.peerConfigs}
                      onNotify={notify}
                    />
                  </Suspense>
                </SpacefoldErrorBoundary>
              </div>
            ) : null}

            {activeTab === 'settings' ? (
              <SpacefoldErrorBoundary title="系统设置视图渲染异常">
                <Suspense
                  fallback={
                    <div className="flex h-full flex-col items-center justify-center bg-sf-surface px-6 py-5">
                      <EmptyErrorState
                        kind="loading"
                        variant="bare"
                        title="正在加载系统设置…"
                        description="正在按需初始化核心配置模块。"
                      />
                    </div>
                  }
                >
                  <LazySettingsView
                    preferences={preferences}
                    tailscaleState={engines.tailscaleState}
                    daemonInfo={engines.daemonInfo}
                    rustDeskStatus={engines.rustDeskStatus}
                    rustDeskAccessConfig={engines.rustDeskAccessConfig}
                    slackListenerState={slackListenerState}
                    localImConnected={localImConnected}
                    localImUrl={localImUrl || preferences.localImUrl}
                    startingLocalIm={startingLocalIm}
                    slackDoctorState={slackDoctor.state}
                    slackDoctorCheckedAt={slackDoctor.checkedAt}
                    activeSection={settingsSection}
                    onChangeSection={setSettingsSection}
                    busyDaemonAction={engines.busyDaemonAction}
                    busyRustDeskAction={engines.busyRustDeskAction}
                    busyRustDeskAccessConfig={engines.busyRustDeskAccessConfig}
                    onChangeTheme={handleChangeTheme}
                    onUpdateAppearance={handleUpdateAppearance}
                    onChangeSshFontSize={handleChangeSshFontSize}
                    onSetVaultQuickAccessShortcut={handleSetVaultQuickAccessShortcut}
                    onRefreshAll={handleRefreshSettingsAll}
                    onInstallEmbeddedDaemon={engines.handleInstallEmbeddedDaemon}
                    onUninstallEmbeddedDaemon={engines.handleUninstallEmbeddedDaemon}
                    onStartTailscaleLogin={engines.handleStartTailscaleLogin}
                    onSetTailscaleConnected={engines.handleSetTailscaleConnected}
                    onInstallEmbeddedRustDeskHost={engines.handleInstallEmbeddedRustDeskHost}
                    onRestartRustDeskHost={engines.handleRestartRustDeskHost}
                    onUninstallEmbeddedRustDeskHost={engines.handleUninstallEmbeddedRustDeskHost}
                    onUpdateRustDeskAccessConfig={engines.handleUpdateRustDeskAccessConfig}
                    onOpenMacPrivacySettings={engines.handleOpenMacPrivacySettings}
                    onRevealRustDeskHostInFinder={engines.handleRevealRustDeskHostInFinder}
                    onRunSlackDoctor={handleRunSlackDoctor}
                    onStartLocalIm={handleStartLocalIm}
                    onRestartSlackListener={handleRestartSlackListener}
                    onChangeSlackSyncHours={handleChangeSlackSyncHours}
                    onChangeSlackAgyConfig={handleChangeSlackAgyConfig}
                    onUpdateSlackSettings={handleUpdateSlackSettings}
                    mobileCompanionStatus={mobileCompanionStatus}
                    macSystemStatus={macSystemStatus}
                    macSystemError={macSystemError}
                    busyKeepAwake={busyKeepAwake}
                    busyWakeDisplay={busyWakeDisplay}
                    onSetMobileCompanionEnabled={handleSetMobileCompanionEnabled}
                    onCreateMobilePairingSession={handleCreateMobilePairingSession}
                    onRevokeMobileDevice={handleRevokeMobileDevice}
                    onRevokeAllMobileDevices={handleRevokeAllMobileDevices}
                    onCopyMobilePairingCode={handleCopyMobilePairingCode}
                    onSetMacKeepAwake={handleSetMacKeepAwake}
                    onWakeMacDisplay={handleWakeMacDisplay}
                    onRefreshMacSystemStatus={refreshMacSystemStatus}
                    desktopUpdateStatus={desktopUpdateStatus}
                    onCheckDesktopUpdates={handleCheckDesktopUpdates}
                    onInstallDesktopUpdate={handleInstallDesktopUpdate}
                    onCancelDesktopUpdate={handleCancelDesktopUpdate}
                    onSetDesktopUpdateFeedUrl={handleSetDesktopUpdateFeedUrl}
                    onOpenExternalUrl={handleOpenExternalUrl}
                  />
                </Suspense>
              </SpacefoldErrorBoundary>
            ) : null}
          </div>
        </div>
      </div>

      {/* Floating Frosted Glass Toast Stack */}
      <SpacefoldPortalOverlay ref={portalRef} />
      <SpacefoldToast
        toasts={toasts}
        onDismiss={dismissToast}
        onPauseToast={pauseToast}
        onResumeToast={resumeToast}
      />
    </div>
  );
}

export function App(): ReactElement {
  const bridge = getBridgeState();
  switch (bridge.status) {
    case 'unavailable':
      return (
        <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-sf-surface text-sf-text">
          <SpacefoldAmbientCanvas />
          <header className="relative z-10 flex shrink-0 items-center gap-3 border-b border-[var(--sf-border-subtle)] bg-[var(--sf-topbar)] px-6 py-4">
            <SpacefoldOrb ambient size={34} className="text-sf-text" />
            <div>
              <h1 className="text-sm font-semibold tracking-tight">Spacefold Desk</h1>
              <p className="text-xs text-sf-muted">桌面端运行环境提示</p>
            </div>
          </header>
          <div className="relative z-10 flex flex-1 items-center justify-center px-6">
            <EmptyErrorState
              kind="error"
              variant="bare"
              glyph="daemonShield"
              title="桌面桥接未就绪"
              description={bridge.reason}
            />
          </div>
        </div>
      );

    case 'available':
      return <SpacefoldShell api={bridge.api} />;

    default:
      return assertNever(bridge, 'Unhandled BridgeState');
  }
}
