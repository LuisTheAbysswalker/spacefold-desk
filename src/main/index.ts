import { app, globalShortcut, powerMonitor, protocol, session } from 'electron';
import { join, resolve } from 'node:path';
import { DEFAULT_SEND_CLIPBOARD_SHORTCUT } from '../shared/types';
import { MainServiceContainer } from './bootstrap';
import { LOCAL_IM_MEDIA_PROTOCOL_SCHEME } from './services/local-im-bridge';
import { registerDesktopUpdaterIpc } from './ipc/desktop-updater';
import { registerLocalImIpc } from './ipc/local-im';
import { registerMaintenanceIpc } from './ipc/maintenance';
import { registerMobileCompanionIpc } from './ipc/mobile-companion';
import { configureTrustedIpcOrigin } from './ipc/origin-guard';
import { registerPreferencesIpc } from './ipc/preferences';
import { registerRustDeskIpc } from './ipc/rustdesk';
import { registerSlackIpc } from './ipc/slack';
import { registerSshAndTunnelIpc } from './ipc/ssh';
import { registerTailscaleIpc } from './ipc/tailscale';
import { registerVaultIpc } from './ipc/vault';
import { WindowTrayController } from './window-tray';

function registerAllIpcHandlers(container: MainServiceContainer): void {
  registerTailscaleIpc(container);
  registerRustDeskIpc(container);
  registerSshAndTunnelIpc(container);
  registerSlackIpc(container);
  registerMobileCompanionIpc(container);
  registerLocalImIpc(container);
  registerMaintenanceIpc(container);
  registerDesktopUpdaterIpc(container);
  registerVaultIpc(container);
  registerPreferencesIpc(container);
}

function bootstrapMainProcess(): void {
  const gotSingleInstanceLock = app.requestSingleInstanceLock();
  if (!gotSingleInstanceLock) {
    app.quit();
    return;
  }

  // Must be called synchronously before app 'ready' so Chromium treats spacefold-im-media:// as a secure streamable scheme.
  protocol.registerSchemesAsPrivileged([
    {
      scheme: LOCAL_IM_MEDIA_PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ]);

  // Compiled main bundle sits at <projectRoot>/dist-electron/main.cjs
  // (or <App>/Contents/Resources/app/dist-electron/main.cjs when packaged)
  const appRoot = resolve(__dirname, '..');
  const preloadPath = join(__dirname, 'preload.cjs');
  configureTrustedIpcOrigin({ appRoot });

  let container: MainServiceContainer | null = null;
  const windowTray = new WindowTrayController({
    appRoot,
    preloadPath,
    resourcesPath: process.resourcesPath,
    getSlackCounts: () => container?.getSlackCounts() ?? null,
    onSyncSlackNow: () => {
      container?.syncSlackNow();
    },
  });

  app.on('second-instance', () => {
    windowTray.showAndFocusWindow();
  });

  let quitCleanupStarted = false;
  let quitCleanupDone = false;

  app.whenReady().then(async () => {
    if (quitCleanupStarted || quitCleanupDone) {
      return;
    }
    // Deny all web permission requests (camera/mic/geolocation/notifications/etc.) by default
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false);
    });

    const activeContainer = new MainServiceContainer({
      appRoot,
      resourcesPath: process.resourcesPath,
      userDataPath: app.getPath('userData'),
      windowTray,
    });
    container = activeContainer;

    const prefs = await activeContainer.preferencesStore.load();
    if (activeContainer.isDisposed || quitCleanupStarted || quitCleanupDone) {
      return;
    }
    activeContainer.initCoreServices(prefs);
    activeContainer.registerLocalImMediaProtocol();
    registerAllIpcHandlers(activeContainer);

    // Launch main window as early as possible with the resolved theme background
    windowTray.setTheme(prefs.theme);
    windowTray.createMainWindow(prefs.theme);

    // Defer non-critical startup work until after the window begins loading
    windowTray.applyMacDockIcon();
    const shortcut = (prefs.trayShortcut ?? 'CommandOrControl+Shift+S').trim();
    const sendClipboardShortcut = (
      prefs.sendClipboardShortcut ?? DEFAULT_SEND_CLIPBOARD_SHORTCUT
    ).trim();
    windowTray.createTray({
      trayShortcut: shortcut,
      sendClipboardShortcut,
    });

    if (shortcut.length > 0) {
      try {
        globalShortcut.register(shortcut, () => {
          windowTray.toggleMainWindow();
        });
      } catch {
        // Fallback gracefully if another app owns the global shortcut
      }
    }

    if (sendClipboardShortcut.length > 0 && sendClipboardShortcut !== shortcut) {
      try {
        globalShortcut.register(sendClipboardShortcut, () => {
          void activeContainer.triggerSendClipboardToMobile();
        });
      } catch {
        // Fallback gracefully if another app owns the send-clipboard shortcut
      }
    }

    const onSystemResume = (): void => {
      activeContainer.handleSystemResume();
    };
    powerMonitor.on('resume', onSystemResume);
    activeContainer.registerCleanupHook(() => {
      powerMonitor.removeListener('resume', onSystemResume);
    });

    activeContainer.startMobileCompanionIfEnabled();
    activeContainer.startLocalImBridge();
    activeContainer.startMaintenanceScheduler();

    void activeContainer
      .initSlackRuntime(false)
      .then(() => {
        if (!activeContainer.isDisposed) {
          activeContainer.startSlackListener();
        }
      })
      .catch(() => undefined);
  });

  app.on('activate', () => {
    windowTray.showAndFocusWindow();
  });

  app.on('before-quit', (event) => {
    windowTray.setQuitting(true);
    if (quitCleanupDone) {
      return;
    }
    const active = container;
    if (!active) {
      quitCleanupDone = true;
      return;
    }
    event.preventDefault();
    if (quitCleanupStarted) {
      return;
    }
    quitCleanupStarted = true;
    void active
      .cleanupResourcesAsync(3000)
      .catch(() => undefined)
      .finally(() => {
        quitCleanupDone = true;
        app.quit();
      });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

bootstrapMainProcess();
