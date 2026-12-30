import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  screen,
  shell,
  Tray,
} from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_DARK_BG_COLOR,
  DEFAULT_UI_ZOOM_FACTOR,
  clampUiZoomFactor,
  normalizeHexColor,
} from '../shared/appearance';
import { IPC_CHANNELS } from '../shared/ipc-channels';
import { formatSlackPlainPreview } from '../shared/slack-plain-preview';
import {
  DEFAULT_SEND_CLIPBOARD_SHORTCUT,
  DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT,
  createEmptySlackCounts,
  type DesktopUpdatePushEvent,
  type LocalImPushEvent,
  type MobileBridgePushEvent,
  type MobileDropFileAction,
  type MobileDropItem,
  type MobileDropTextAction,
  type SlackPushEvent,
  type SlackTodoCounts,
  type SlackTodoItem,
  type SshSessionEvent,
  type ThemeMode,
  type VaultPushEvent,
} from '../shared/types';
import { isTrustedIpcUrl, parseTrustedDevServerOrigin } from './ipc/origin-guard';
import { validateExternalUrl } from './services/net-validation';
import { resolveResourceSubdir } from './services/resource-paths';
import { buildMonochromeTrayPng } from './tray-icon';

export const WINDOW_BG_DARK = DEFAULT_DARK_BG_COLOR;
export const WINDOW_BG_LIGHT = '#F7F7FA';
export const QUICK_VAULT_WINDOW_BG = '#1E2030';
export const QUICK_VAULT_WINDOW_WIDTH = 600;
export const QUICK_VAULT_WINDOW_HEIGHT = 430;
/**
 * Comfortable macOS Retina UI scale (~8% larger typography across both `rem`
 * and `text-[Npx]` utilities: 11px -> ~12px, 12px -> ~13px, 13px -> ~14px).
 */
export const DEFAULT_WINDOW_ZOOM_FACTOR = DEFAULT_UI_ZOOM_FACTOR;

const DND_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseHhMmToMinutes(raw: string): number | null {
  const match = DND_TIME_RE.exec(raw.trim());
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours * 60 + minutes;
}

/**
 * Checks whether `nowDate` (local time) falls inside the half-open `[start, end)` DND window.
 * Supports same-day ranges (e.g. `12:00`–`14:00`) and midnight-wrapping ranges (e.g. `22:00`–`08:30`).
 * Returns `false` when either endpoint is empty, malformed, or equal.
 */
export function isWithinDndWindow(start: string, end: string, nowDate?: Date): boolean {
  const startMinutes = parseHhMmToMinutes(start);
  const endMinutes = parseHhMmToMinutes(end);
  if (startMinutes === null || endMinutes === null || startMinutes === endMinutes) {
    return false;
  }
  const now = nowDate ?? new Date();
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  if (startMinutes < endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
  }
  return currentMinutes >= startMinutes || currentMinutes < endMinutes;
}

export interface SlackNotificationFilter {
  readonly notifyDmOnly?: boolean;
  readonly suppressedChannelIds?: ReadonlySet<string>;
  readonly dndStart?: string;
  readonly dndEnd?: string;
  readonly nowDate?: Date;
}

export function resolveWindowTheme(
  theme: ThemeMode,
  systemShouldUseDark: boolean = nativeTheme.shouldUseDarkColors,
  darkBgColor: string = WINDOW_BG_DARK,
): { isDark: boolean; backgroundColor: string } {
  const isDark = theme === 'dark' ? true : theme === 'light' ? false : systemShouldUseDark;
  const normalizedDarkBg = normalizeHexColor(darkBgColor) ?? WINDOW_BG_DARK;
  return {
    isDark,
    backgroundColor: isDark ? normalizedDarkBg : WINDOW_BG_LIGHT,
  };
}

export interface BridgeTrayHandlers {
  readonly onSendClipboardToMobile: () => void;
  readonly onPickAndSendFileToMobile: () => void;
  readonly onRevealDropFile?: (dropId: string) => Promise<boolean>;
}

export interface TrayShortcutsConfig {
  readonly trayShortcut?: string;
  readonly sendClipboardShortcut?: string;
  readonly vaultQuickAccessShortcut?: string;
}

export interface WindowTrayControllerDeps {
  readonly appRoot: string;
  readonly preloadPath: string;
  readonly resourcesPath: string | undefined;
  readonly getSlackCounts: () => SlackTodoCounts | null;
  readonly onSyncSlackNow: () => void;
  readonly isTouchIdPromptActive?: () => boolean;
}

export class WindowTrayController {
  private mainWindow: BrowserWindow | null = null;
  private quickVaultWindow: BrowserWindow | null = null;
  private tray: Tray | null = null;
  private isQuitting = false;
  private currentPendingCount = 0;
  private currentTheme: ThemeMode = 'dark';
  private currentDarkBgColor: string = WINDOW_BG_DARK;
  private currentZoomFactor: number = DEFAULT_WINDOW_ZOOM_FACTOR;
  private bridgeTrayHandlers: BridgeTrayHandlers | null = null;
  private nativeThemeListenerAttached = false;

  private readonly handleNativeThemeUpdated = (): void => {
    if (this.currentTheme !== 'system') {
      return;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const resolved = resolveWindowTheme(
        'system',
        nativeTheme.shouldUseDarkColors,
        this.currentDarkBgColor,
      );
      this.mainWindow.setBackgroundColor(resolved.backgroundColor);
    }
  };

  constructor(private readonly deps: WindowTrayControllerDeps) {
    this.attachNativeThemeListener();
  }

  private attachNativeThemeListener(): void {
    if (this.nativeThemeListenerAttached) {
      return;
    }
    if (typeof nativeTheme.on === 'function') {
      nativeTheme.on('updated', this.handleNativeThemeUpdated);
      this.nativeThemeListenerAttached = true;
    }
  }

  private detachNativeThemeListener(): void {
    if (!this.nativeThemeListenerAttached) {
      return;
    }
    if (typeof nativeTheme.removeListener === 'function') {
      nativeTheme.removeListener('updated', this.handleNativeThemeUpdated);
    }
    this.nativeThemeListenerAttached = false;
  }

  setBridgeTrayHandlers(handlers: BridgeTrayHandlers): void {
    this.bridgeTrayHandlers = handlers;
  }

  private syncNativeThemeSource(theme: ThemeMode): void {
    try {
      if (nativeTheme && 'themeSource' in nativeTheme) {
        nativeTheme.themeSource = theme;
      }
    } catch {
      // Ignore in mocked/headless Electron environments
    }
  }

  setTheme(theme: ThemeMode): void {
    this.currentTheme = theme;
    this.syncNativeThemeSource(theme);
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const resolved = resolveWindowTheme(
        theme,
        nativeTheme.shouldUseDarkColors,
        this.currentDarkBgColor,
      );
      this.mainWindow.setBackgroundColor(resolved.backgroundColor);
    }
  }

  setAppearance(appearance: {
    readonly theme?: ThemeMode;
    readonly darkBgColor?: string;
    readonly uiZoomFactor?: number;
  }): void {
    if (appearance.theme !== undefined) {
      this.currentTheme = appearance.theme;
      this.syncNativeThemeSource(appearance.theme);
    }
    if (appearance.darkBgColor !== undefined) {
      const validBg = normalizeHexColor(appearance.darkBgColor);
      if (validBg) {
        this.currentDarkBgColor = validBg;
      }
    }
    if (appearance.uiZoomFactor !== undefined) {
      this.currentZoomFactor = clampUiZoomFactor(appearance.uiZoomFactor);
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const resolved = resolveWindowTheme(
        this.currentTheme,
        nativeTheme.shouldUseDarkColors,
        this.currentDarkBgColor,
      );
      this.mainWindow.setBackgroundColor(resolved.backgroundColor);
      if (typeof this.mainWindow.webContents.setZoomFactor === 'function') {
        this.mainWindow.webContents.setZoomFactor(this.currentZoomFactor);
      }
    }

    if (this.quickVaultWindow && !this.quickVaultWindow.isDestroyed()) {
      this.quickVaultWindow.setBackgroundColor(this.currentDarkBgColor);
      if (typeof this.quickVaultWindow.webContents.setZoomFactor === 'function') {
        this.quickVaultWindow.webContents.setZoomFactor(this.currentZoomFactor);
      }
    }
  }

  setQuitting(value: boolean): void {
    this.isQuitting = value;
  }

  getMainWindow(): BrowserWindow | null {
    return this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null;
  }

  getAppIconPath(): string | undefined {
    const iconsDir = resolveResourceSubdir({
      subdir: 'icons',
      expectedEntry: 'app-icon.png',
      appRoot: this.deps.appRoot,
      resourcesPath: this.deps.resourcesPath,
    });
    const candidate = join(iconsDir, 'app-icon.png');
    return existsSync(candidate) ? candidate : undefined;
  }

  applyMacDockIcon(): void {
    const iconPath = this.getAppIconPath();
    if (process.platform === 'darwin' && iconPath && app.dock) {
      const dockImage = nativeImage.createFromPath(iconPath);
      if (!dockImage.isEmpty()) {
        app.dock.setIcon(dockImage);
      }
    }
  }

  sendToRenderer(
    channel: string,
    payload:
      | SshSessionEvent
      | SlackPushEvent
      | MobileBridgePushEvent
      | DesktopUpdatePushEvent
      | LocalImPushEvent
      | VaultPushEvent,
  ): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, payload);
    }
    if (
      channel === IPC_CHANNELS.VAULT_EVENT &&
      this.quickVaultWindow &&
      !this.quickVaultWindow.isDestroyed() &&
      (!('type' in payload) ||
        (payload.type !== 'vault_open_main' && payload.type !== 'vault_git_sync_changed'))
    ) {
      this.quickVaultWindow.webContents.send(channel, payload);
    }
  }

  isMainWindowFocused(): boolean {
    return Boolean(
      this.mainWindow &&
        !this.mainWindow.isDestroyed() &&
        this.mainWindow.isVisible() &&
        this.mainWindow.isFocused(),
    );
  }

  showAndFocusWindow(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      this.createMainWindow();
    }
    if (!this.mainWindow) return;
    if (this.mainWindow.isMinimized()) {
      this.mainWindow.restore();
    }
    this.mainWindow.show();
    this.mainWindow.focus();
  }

  toggleMainWindow(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      this.createMainWindow();
      return;
    }
    if (this.mainWindow.isVisible() && this.mainWindow.isFocused()) {
      this.mainWindow.hide();
    } else {
      this.showAndFocusWindow();
    }
  }

  private positionQuickVaultWindow(win: BrowserWindow): void {
    if (typeof screen?.getCursorScreenPoint !== 'function') {
      return;
    }
    try {
      const cursor = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(cursor);
      const area = display.workArea;
      const posX = Math.round(area.x + (area.width - QUICK_VAULT_WINDOW_WIDTH) / 2);
      const rawY = Math.round(area.y + area.height * 0.22);
      const maxY = Math.max(area.y, area.y + area.height - QUICK_VAULT_WINDOW_HEIGHT);
      const posY = Math.max(area.y, Math.min(maxY, rawY));
      win.setPosition(posX, posY, false);
    } catch {
      // Keep default OS centering if display lookup fails
    }
  }

  private createQuickVaultWindow(showWhenReady: boolean): BrowserWindow {
    const win = new BrowserWindow({
      width: QUICK_VAULT_WINDOW_WIDTH,
      height: QUICK_VAULT_WINDOW_HEIGHT,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      frame: false,
      transparent: false,
      backgroundColor: this.currentDarkBgColor,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        zoomFactor: this.currentZoomFactor,
      },
    });

    if (typeof win.webContents.setZoomFactor === 'function') {
      win.webContents.setZoomFactor(this.currentZoomFactor);
      win.webContents.on('did-finish-load', () => {
        if (!win.isDestroyed()) {
          win.webContents.setZoomFactor(this.currentZoomFactor);
        }
      });
    }

    if (process.platform === 'darwin') {
      win.setAlwaysOnTop(true, 'floating');
      if (typeof win.setVisibleOnAllWorkspaces === 'function') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
    }

    this.positionQuickVaultWindow(win);

    win.once('ready-to-show', () => {
      if (showWhenReady && !win.isDestroyed()) {
        this.positionQuickVaultWindow(win);
        win.show();
        win.focus();
      }
    });

    win.on('blur', () => {
      if (this.deps.isTouchIdPromptActive?.()) {
        return;
      }
      if (!win.isDestroyed() && win.isVisible()) {
        win.hide();
      }
    });

    win.on('close', (event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        win.hide();
      }
    });

    win.on('closed', () => {
      if (this.quickVaultWindow === win) {
        this.quickVaultWindow = null;
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      const validated = validateExternalUrl(url);
      if (validated.ok) {
        void shell.openExternal(validated.url);
      }
      return { action: 'deny' };
    });

    win.webContents.on('will-navigate', (event, navigationUrl) => {
      if (!isTrustedIpcUrl(navigationUrl, { appRoot: this.deps.appRoot })) {
        event.preventDefault();
      }
    });

    win.webContents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    const devUrl = app.isPackaged
      ? undefined
      : (process.env.VITE_DEV_SERVER_URL ?? process.env.SPACEFOLD_DEV_URL);
    if (devUrl && parseTrustedDevServerOrigin(devUrl) !== null) {
      const devTarget = new URL(devUrl);
      devTarget.searchParams.set('sfTheme', 'dark');
      devTarget.hash = 'quick-vault';
      void win.loadURL(devTarget.toString());
    } else {
      void win.loadFile(join(this.deps.appRoot, 'dist-renderer', 'index.html'), {
        query: { sfTheme: 'dark' },
        hash: 'quick-vault',
      });
    }

    this.quickVaultWindow = win;
    return win;
  }

  toggleVaultQuickAccessWindow(): void {
    if (!this.quickVaultWindow || this.quickVaultWindow.isDestroyed()) {
      this.createQuickVaultWindow(true);
      return;
    }
    if (this.quickVaultWindow.isVisible()) {
      this.quickVaultWindow.hide();
    } else {
      this.positionQuickVaultWindow(this.quickVaultWindow);
      this.quickVaultWindow.show();
      this.quickVaultWindow.focus();
    }
  }

  hideVaultQuickAccessWindow(): void {
    if (this.quickVaultWindow && !this.quickVaultWindow.isDestroyed() && this.quickVaultWindow.isVisible()) {
      this.quickVaultWindow.hide();
    }
  }

  openMainVaultFromQuickAccess(): void {
    this.hideVaultQuickAccessWindow();
    this.showAndFocusWindow();
    const win = this.getMainWindow();
    if (!win) {
      return;
    }
    const payload: VaultPushEvent = { type: 'vault_open_main' };
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => {
        if (!win.isDestroyed()) {
          win.webContents.send(IPC_CHANNELS.VAULT_EVENT, payload);
        }
      });
    } else {
      win.webContents.send(IPC_CHANNELS.VAULT_EVENT, payload);
    }
  }

  updateTrayBadge(counts: SlackTodoCounts): void {
    this.currentPendingCount = counts.pending;
    if (!this.tray || this.tray.isDestroyed()) return;
    this.tray.setTitle(counts.pending > 0 ? ` ${counts.pending}` : '');
    this.tray.setToolTip(
      counts.pending > 0
        ? `Spacefold Desk · ${counts.pending} 条待处理 Slack 待办`
        : 'Spacefold Desk · Mac 个人工作指挥舱',
    );
  }

  showSlackNotification(
    todos: ReadonlyArray<{
      readonly id: number;
      readonly source: string;
      readonly channelId: string;
      readonly channelType?: string;
      readonly channelName: string;
      readonly senderName: string;
      readonly displayText: string;
    }>,
    source: 'realtime' | 'sync',
    filter?: SlackNotificationFilter,
  ): void {
    if (
      filter &&
      isWithinDndWindow(filter.dndStart ?? '', filter.dndEnd ?? '', filter.nowDate)
    ) {
      return;
    }

    const effectiveTodos = todos.filter((item) => {
      if (filter?.suppressedChannelIds?.has(item.channelId)) {
        return false;
      }
      if (filter?.notifyDmOnly === true) {
        return item.source === 'dm' || item.channelType === 'im';
      }
      return true;
    });

    if (effectiveTodos.length === 0 || !Notification.isSupported()) {
      return;
    }

    const primaryTodo = effectiveTodos[0];
    if (!primaryTodo) return;

    let title: string;
    let body: string;

    const cleanPreview = formatSlackPlainPreview(primaryTodo.displayText);
    if (effectiveTodos.length === 1 && source === 'realtime') {
      title = `${primaryTodo.channelName} · ${primaryTodo.senderName}`;
      body = cleanPreview.slice(0, 140) || '(无文本内容)';
    } else if (effectiveTodos.length === 1) {
      title = `离线补拉 · ${primaryTodo.channelName}`;
      body = `${primaryTodo.senderName}: ${cleanPreview.slice(0, 120) || '(无文本内容)'}`;
    } else {
      title = `Spacefold Desk · ${effectiveTodos.length} 条新 Slack 待办`;
      const previewSenders = Array.from(new Set(effectiveTodos.map((t) => t.senderName)))
        .slice(0, 3)
        .join('、');
      body = `来自 ${previewSenders} 等，点击进入收件箱逐条审阅`;
    }

    const notification = new Notification({
      title,
      body,
      silent: false,
    });

    notification.on('click', () => {
      this.showAndFocusWindow();
      const fallbackCounts = createEmptySlackCounts();
      fallbackCounts.pending = this.currentPendingCount;
      fallbackCounts.total = this.currentPendingCount;
      const counts = this.deps.getSlackCounts() ?? fallbackCounts;
      this.sendToRenderer(IPC_CHANNELS.SLACK_EVENT, {
        type: 'todos_updated',
        counts,
        focusTodoId: primaryTodo.id,
      });
    });

    notification.show();
  }

  showMobileDropNotification(
    item: MobileDropItem,
    action: MobileDropTextAction | MobileDropFileAction,
  ): void {
    if (!Notification.isSupported()) {
      return;
    }

    let title: string;
    let body: string;
    const preview = (item.text ?? item.fileName ?? item.title).replace(/\s+/g, ' ').trim().slice(0, 120);

    if (item.kind === 'file' || item.kind === 'image') {
      title = item.kind === 'image' ? '收到来自手机的图片' : '收到来自手机的文件';
      body =
        action === 'clipboard'
          ? `${item.fileName ?? item.title}（已写入剪贴板，点击在 Finder 中显示）`
          : `${item.fileName ?? item.title}（已保存至 Downloads/Spacefold，点击在 Finder 中显示）`;
    } else if (item.kind === 'url') {
      title = '收到来自手机的链接';
      body =
        action === 'open_url'
          ? `已打开链接：${preview}`
          : action === 'clipboard'
            ? `已复制到剪贴板：${preview}`
            : preview;
    } else {
      title = '收到来自手机的文本';
      body = action === 'clipboard' ? `已复制到剪贴板：${preview}` : preview;
    }

    const notification = new Notification({
      title,
      body,
      silent: false,
    });

    notification.on('click', () => {
      if (item.kind === 'file' || item.kind === 'image') {
        const revealFn = this.bridgeTrayHandlers?.onRevealDropFile;
        if (revealFn) {
          void revealFn(item.id)
            .then((revealed) => {
              if (!revealed) {
                this.showAndFocusWindow();
              }
            })
            .catch(() => {
              this.showAndFocusWindow();
            });
          return;
        }
      }
      this.showAndFocusWindow();
    });

    notification.show();
  }

  showBridgeNotice(title: string, body: string): void {
    if (!Notification.isSupported()) {
      return;
    }
    const notification = new Notification({
      title,
      body,
      silent: true,
    });
    notification.show();
  }

  showLocalImNotification(options: {
    readonly title: string;
    readonly body: string;
    readonly chatId: string;
    readonly topicId?: string | null;
    readonly messageId?: string | null;
  }): void {
    if (this.isMainWindowFocused() || !Notification.isSupported()) {
      return;
    }
    const notification = new Notification({
      title: options.title,
      body: options.body,
      silent: false,
    });
    notification.on('click', () => {
      this.showAndFocusWindow();
      this.sendToRenderer(IPC_CHANNELS.IM_EVENT, {
        type: 'im_navigate',
        chatId: options.chatId,
        topicId: options.topicId ?? null,
        messageId: options.messageId ?? null,
      });
    });
    notification.show();
  }

  createMainWindow(initialTheme?: ThemeMode): void {
    if (initialTheme !== undefined) {
      this.currentTheme = initialTheme;
    }
    this.syncNativeThemeSource(this.currentTheme);
    const resolvedTheme = resolveWindowTheme(
      this.currentTheme,
      nativeTheme.shouldUseDarkColors,
      this.currentDarkBgColor,
    );
    const iconPath = this.getAppIconPath();
    const win = new BrowserWindow({
      width: 1240,
      height: 820,
      minWidth: 960,
      minHeight: 640,
      title: 'Spacefold Desk',
      icon: iconPath,
      backgroundColor: resolvedTheme.backgroundColor,
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 18 } : undefined,
      show: false,
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        zoomFactor: this.currentZoomFactor,
      },
    });

    if (typeof win.webContents.setZoomFactor === 'function') {
      win.webContents.setZoomFactor(this.currentZoomFactor);
      win.webContents.on('did-finish-load', () => {
        if (!win.isDestroyed()) {
          win.webContents.setZoomFactor(this.currentZoomFactor);
        }
      });
    }

    win.once('ready-to-show', () => {
      win.show();
    });

    win.on('close', (event) => {
      if (!this.isQuitting && process.platform === 'darwin') {
        event.preventDefault();
        win.hide();
      }
    });

    win.on('closed', () => {
      if (this.mainWindow === win) {
        this.mainWindow = null;
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      const validated = validateExternalUrl(url);
      if (validated.ok) {
        void shell.openExternal(validated.url);
      }
      return { action: 'deny' };
    });

    win.webContents.on('will-navigate', (event, navigationUrl) => {
      if (!isTrustedIpcUrl(navigationUrl, { appRoot: this.deps.appRoot })) {
        event.preventDefault();
      }
    });

    win.webContents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    const themeToken = resolvedTheme.isDark ? 'dark' : 'light';
    const devUrl = app.isPackaged
      ? undefined
      : (process.env.VITE_DEV_SERVER_URL ?? process.env.SPACEFOLD_DEV_URL);
    if (devUrl && parseTrustedDevServerOrigin(devUrl) !== null) {
      const devTarget = new URL(devUrl);
      devTarget.searchParams.set('sfTheme', themeToken);
      void win.loadURL(devTarget.toString());
    } else {
      void win.loadFile(join(this.deps.appRoot, 'dist-renderer', 'index.html'), {
        query: { sfTheme: themeToken },
      });
    }

    this.mainWindow = win;
  }

  private loadTrayIcon(): Electron.NativeImage {
    const iconsDir = resolveResourceSubdir({
      subdir: 'icons',
      expectedEntry: 'trayTemplate.png',
      appRoot: this.deps.appRoot,
      resourcesPath: this.deps.resourcesPath,
    });
    const path1x = join(iconsDir, 'trayTemplate.png');
    const path2x = join(iconsDir, 'trayTemplate@2x.png');

    try {
      if (existsSync(path1x) || existsSync(path2x)) {
        const img = nativeImage.createEmpty();
        if (existsSync(path1x)) {
          img.addRepresentation({
            scaleFactor: 1.0,
            width: 20,
            height: 20,
            buffer: readFileSync(path1x),
          });
        }
        if (existsSync(path2x)) {
          img.addRepresentation({
            scaleFactor: 2.0,
            width: 40,
            height: 40,
            buffer: readFileSync(path2x),
          });
        }
        if (!img.isEmpty()) {
          img.setTemplateImage(true);
          return img;
        }
      }
    } catch {
      // Fall back to programmatic template icon below
    }

    const pngBuffer = buildMonochromeTrayPng(40);
    const fallback = nativeImage.createFromBuffer(pngBuffer, { scaleFactor: 2 });
    fallback.setTemplateImage(true);
    return fallback;
  }

  private buildTrayContextMenu(shortcuts?: TrayShortcutsConfig): Electron.Menu {
    const trayAccelerator = (shortcuts?.trayShortcut ?? 'CommandOrControl+Shift+S').trim();
    const sendClipboardAccelerator = (
      shortcuts?.sendClipboardShortcut ?? DEFAULT_SEND_CLIPBOARD_SHORTCUT
    ).trim();
    const vaultQuickAccelerator = (
      shortcuts?.vaultQuickAccessShortcut ?? DEFAULT_VAULT_QUICK_ACCESS_SHORTCUT
    ).trim();

    return Menu.buildFromTemplate([
      {
        label: '显示 Spacefold Desk',
        ...(trayAccelerator.length > 0 ? { accelerator: trayAccelerator } : {}),
        click: () => {
          this.showAndFocusWindow();
        },
      },
      {
        label: '快速访问密码库',
        ...(vaultQuickAccelerator.length > 0 ? { accelerator: vaultQuickAccelerator } : {}),
        click: () => {
          this.toggleVaultQuickAccessWindow();
        },
      },
      {
        label: '立即同步 Slack 待办',
        click: () => {
          this.deps.onSyncSlackNow();
        },
      },
      { type: 'separator' },
      {
        label: '发送当前剪贴板到手机',
        ...(sendClipboardAccelerator.length > 0 ? { accelerator: sendClipboardAccelerator } : {}),
        click: () => {
          this.bridgeTrayHandlers?.onSendClipboardToMobile();
        },
      },
      {
        label: '选择文件发送到手机…',
        click: () => {
          this.bridgeTrayHandlers?.onPickAndSendFileToMobile();
        },
      },
      { type: 'separator' },
      {
        label: '退出 Spacefold Desk',
        accelerator: 'CommandOrControl+Q',
        click: () => {
          this.isQuitting = true;
          app.quit();
        },
      },
    ]);
  }

  createTray(shortcuts?: TrayShortcutsConfig): void {
    const icon = this.loadTrayIcon();
    const instance = new Tray(icon);
    instance.setToolTip('Spacefold Desk · Mac 个人工作指挥舱');
    instance.setContextMenu(this.buildTrayContextMenu(shortcuts));
    this.tray = instance;
  }

  updateTrayShortcuts(shortcuts?: TrayShortcutsConfig): void {
    if (!this.tray || this.tray.isDestroyed()) {
      return;
    }
    this.tray.setContextMenu(this.buildTrayContextMenu(shortcuts));
  }

  destroyTray(): void {
    this.detachNativeThemeListener();
    if (this.quickVaultWindow && !this.quickVaultWindow.isDestroyed()) {
      this.quickVaultWindow.destroy();
      this.quickVaultWindow = null;
    }
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}
