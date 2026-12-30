import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackTodoItem } from '../shared/types';

const { createdNotifications, MockNotification, createdWindows, MockBrowserWindow } = vi.hoisted(() => {
  const records: Array<{
    options: { title: string; body: string; silent: boolean };
    shown: boolean;
    handlers: Map<string, () => void>;
  }> = [];

  class HoistedMockNotification {
    static isSupported = vi.fn(() => true);
    private readonly record: {
      options: { title: string; body: string; silent: boolean };
      shown: boolean;
      handlers: Map<string, () => void>;
    };

    constructor(options: { title: string; body: string; silent: boolean }) {
      this.record = {
        options,
        shown: false,
        handlers: new Map(),
      };
      records.push(this.record);
    }

    on(event: string, listener: () => void): void {
      this.record.handlers.set(event, listener);
    }

    show(): void {
      this.record.shown = true;
    }
  }

  interface MockWindowRecord {
    readonly options: Record<string, unknown>;
    visible: boolean;
    destroyed: boolean;
    position: [number, number];
    loadedFile: { filePath: string; options?: Record<string, unknown> } | null;
    loadedUrl: string | null;
    readonly handlers: Map<string, Array<(...args: unknown[]) => void>>;
    readonly webContentsHandlers: Map<string, Array<(...args: unknown[]) => void>>;
    readonly sentMessages: Array<{ channel: string; payload: unknown }>;
    readonly setBackgroundColor: ReturnType<typeof vi.fn>;
    readonly setZoomFactor: ReturnType<typeof vi.fn>;
    emit: (event: string, ...args: unknown[]) => void;
    emitWebContents: (event: string, ...args: unknown[]) => void;
  }

  const winRecords: MockWindowRecord[] = [];

  class HoistedMockBrowserWindow {
    readonly record: MockWindowRecord;
    readonly webContents: {
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
      setZoomFactor: ReturnType<typeof vi.fn>;
      on: (event: string, cb: (...args: unknown[]) => void) => void;
      once: (event: string, cb: (...args: unknown[]) => void) => void;
      send: (channel: string, payload: unknown) => void;
      isLoading: () => boolean;
    };

    constructor(options: Record<string, unknown>) {
      const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
      const webContentsHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
      const sentMessages: Array<{ channel: string; payload: unknown }> = [];
      const setZoomFactor = vi.fn();
      const setBackgroundColor = vi.fn();
      this.setBackgroundColor = setBackgroundColor;
      this.record = {
        options,
        visible: false,
        destroyed: false,
        position: [0, 0],
        loadedFile: null,
        loadedUrl: null,
        handlers,
        webContentsHandlers,
        sentMessages,
        setBackgroundColor,
        setZoomFactor,
        emit: (event: string, ...args: unknown[]) => {
          for (const cb of handlers.get(event) ?? []) {
            cb(...args);
          }
        },
        emitWebContents: (event: string, ...args: unknown[]) => {
          for (const cb of webContentsHandlers.get(event) ?? []) {
            cb(...args);
          }
        },
      };
      this.webContents = {
        setWindowOpenHandler: vi.fn(),
        setZoomFactor,
        on: (event, cb) => {
          const list = webContentsHandlers.get(event) ?? [];
          list.push(cb);
          webContentsHandlers.set(event, list);
        },
        once: (event, cb) => {
          const list = webContentsHandlers.get(event) ?? [];
          list.push(cb);
          webContentsHandlers.set(event, list);
        },
        send: (channel, payload) => {
          sentMessages.push({ channel, payload });
        },
        isLoading: () => false,
      };
      winRecords.push(this.record);
    }

    on(event: string, cb: (...args: unknown[]) => void): void {
      const list = this.record.handlers.get(event) ?? [];
      list.push(cb);
      this.record.handlers.set(event, list);
    }

    once(event: string, cb: (...args: unknown[]) => void): void {
      this.on(event, cb);
    }

    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setBackgroundColor = vi.fn();
    setPosition(x: number, y: number): void {
      this.record.position = [x, y];
    }
    show(): void {
      this.record.visible = true;
    }
    focus = vi.fn();
    hide(): void {
      this.record.visible = false;
    }
    isVisible(): boolean {
      return this.record.visible;
    }
    isFocused(): boolean {
      return this.record.visible;
    }
    isMinimized(): boolean {
      return false;
    }
    restore = vi.fn();
    isDestroyed(): boolean {
      return this.record.destroyed;
    }
    destroy(): void {
      this.record.destroyed = true;
      this.record.visible = false;
    }
    loadFile(filePath: string, options?: Record<string, unknown>): Promise<void> {
      this.record.loadedFile = { filePath, options };
      return Promise.resolve();
    }
    loadURL(url: string): Promise<void> {
      this.record.loadedUrl = url;
      return Promise.resolve();
    }
  }

  return {
    createdNotifications: records,
    MockNotification: HoistedMockNotification,
    createdWindows: winRecords,
    MockBrowserWindow: HoistedMockBrowserWindow,
  };
});

vi.mock('electron', () => ({
  app: { dock: null, isPackaged: true, quit: vi.fn() },
  BrowserWindow: MockBrowserWindow,
  Menu: { buildFromTemplate: vi.fn(() => ({})) },
  nativeImage: {
    createEmpty: vi.fn(),
    createFromPath: vi.fn(),
    createFromBuffer: vi.fn(),
  },
  nativeTheme: { shouldUseDarkColors: true },
  Notification: MockNotification,
  screen: {
    getCursorScreenPoint: vi.fn(() => ({ x: 500, y: 400 })),
    getDisplayNearestPoint: vi.fn(() => ({
      workArea: { x: 0, y: 25, width: 1600, height: 1000 },
    })),
  },
  shell: { openExternal: vi.fn() },
  Tray: vi.fn(),
}));

import { WindowTrayController, isWithinDndWindow } from './window-tray';

function makeLocalTime(hours: number, minutes: number): Date {
  return new Date(2026, 5, 15, hours, minutes, 0, 0);
}

function makeTodo(overrides: Partial<SlackTodoItem> = {}): SlackTodoItem {
  return {
    id: 1,
    source: 'mention',
    channelId: 'C100',
    channelName: '#eng',
    channelType: 'channel',
    messageTs: '1700000100.000100',
    threadTs: null,
    senderId: 'U_ALICE',
    senderName: 'Alice',
    displayText: 'Please take a look',
    permalink: null,
    hasFiles: false,
    status: 'pending',
    snoozedUntil: null,
    replyTs: null,
    replyText: null,
    note: null,
    messageCreatedAt: 1700000100000,
    updatedAt: 1700000100000,
    ...overrides,
  };
}

describe('isWithinDndWindow', () => {
  it('returns false when start or end is empty, malformed, or equal', () => {
    expect(isWithinDndWindow('', '08:30', makeLocalTime(1, 0))).toBe(false);
    expect(isWithinDndWindow('22:00', '', makeLocalTime(23, 0))).toBe(false);
    expect(isWithinDndWindow('', '', makeLocalTime(23, 0))).toBe(false);
    expect(isWithinDndWindow('22:00', '22:00', makeLocalTime(22, 0))).toBe(false);
    expect(isWithinDndWindow('25:00', '08:00', makeLocalTime(1, 0))).toBe(false);
    expect(isWithinDndWindow('22:00', '8:30', makeLocalTime(1, 0))).toBe(false);
  });

  it('evaluates same-day windows as half-open [start, end)', () => {
    expect(isWithinDndWindow('12:00', '14:00', makeLocalTime(11, 59))).toBe(false);
    expect(isWithinDndWindow('12:00', '14:00', makeLocalTime(12, 0))).toBe(true);
    expect(isWithinDndWindow('12:00', '14:00', makeLocalTime(13, 30))).toBe(true);
    expect(isWithinDndWindow('12:00', '14:00', makeLocalTime(13, 59))).toBe(true);
    expect(isWithinDndWindow('12:00', '14:00', makeLocalTime(14, 0))).toBe(false);
    expect(isWithinDndWindow('12:00', '14:00', makeLocalTime(18, 0))).toBe(false);
  });

  it('evaluates midnight-wrapping windows such as 22:00-08:30 accurately', () => {
    expect(isWithinDndWindow('22:00', '08:30', makeLocalTime(21, 59))).toBe(false);
    expect(isWithinDndWindow('22:00', '08:30', makeLocalTime(22, 0))).toBe(true);
    expect(isWithinDndWindow('22:00', '08:30', makeLocalTime(23, 59))).toBe(true);
    expect(isWithinDndWindow('22:00', '08:30', makeLocalTime(0, 0))).toBe(true);
    expect(isWithinDndWindow('22:00', '08:30', makeLocalTime(8, 29))).toBe(true);
    expect(isWithinDndWindow('22:00', '08:30', makeLocalTime(8, 30))).toBe(false);
    expect(isWithinDndWindow('22:00', '08:30', makeLocalTime(15, 0))).toBe(false);
  });
});

describe('WindowTrayController.showSlackNotification', () => {
  beforeEach(() => {
    createdNotifications.length = 0;
    MockNotification.isSupported.mockReturnValue(true);
  });

  function createController(): WindowTrayController {
    return new WindowTrayController({
      appRoot: '/tmp/spacefold-test',
      preloadPath: '/tmp/spacefold-test/preload.js',
      resourcesPath: undefined,
      getSlackCounts: () => null,
      onSyncSlackNow: () => undefined,
    });
  }

  it('silences notifications inside the DND window and shows them outside it', () => {
    const controller = createController();
    const dmTodo = makeTodo({ id: 10, source: 'dm', channelType: 'im', channelName: 'DM · Bob', senderName: 'Bob' });

    controller.showSlackNotification([dmTodo], 'realtime', {
      dndStart: '22:00',
      dndEnd: '08:30',
      nowDate: makeLocalTime(23, 15),
    });
    expect(createdNotifications).toHaveLength(0);

    controller.showSlackNotification([dmTodo], 'realtime', {
      dndStart: '22:00',
      dndEnd: '08:30',
      nowDate: makeLocalTime(9, 0),
    });
    expect(createdNotifications).toHaveLength(1);
    expect(createdNotifications[0]?.shown).toBe(true);
    expect(createdNotifications[0]?.options.title).toBe('DM · Bob · Bob');
  });

  it('filters to DM / im todos when notifyDmOnly is enabled and stays silent if none match', () => {
    const controller = createController();
    const channelMention = makeTodo({ id: 1, source: 'mention', channelType: 'channel' });
    const dmBySource = makeTodo({
      id: 2,
      source: 'dm',
      channelType: 'channel',
      channelName: 'Direct · Carol',
      senderName: 'Carol',
      displayText: 'Ping via source',
    });
    const dmByChannelType = makeTodo({
      id: 3,
      source: 'mention',
      channelType: 'im',
      channelName: 'DM · Dave',
      senderName: 'Dave',
      displayText: 'Ping via im',
    });

    // Only non-DM mention -> silent
    controller.showSlackNotification([channelMention], 'realtime', { notifyDmOnly: true });
    expect(createdNotifications).toHaveLength(0);

    // Mixed list -> only DM survives, rendered as single realtime DM notification
    controller.showSlackNotification([channelMention, dmBySource], 'realtime', {
      notifyDmOnly: true,
    });
    expect(createdNotifications).toHaveLength(1);
    expect(createdNotifications[0]?.options.title).toBe('Direct · Carol · Carol');
    expect(createdNotifications[0]?.options.body).toBe('Ping via source');

    // Both DM kinds survive -> multi-todo notification mentioning only DM senders
    controller.showSlackNotification([channelMention, dmBySource, dmByChannelType], 'realtime', {
      notifyDmOnly: true,
    });
    expect(createdNotifications).toHaveLength(2);
    expect(createdNotifications[1]?.options.title).toContain('2 条新 Slack 待办');
    expect(createdNotifications[1]?.options.body).toContain('Carol、Dave');
    expect(createdNotifications[1]?.options.body).not.toContain('Alice');
  });

  it('formats Slack mention and link markup into readable plain text for desktop notifications', () => {
    const controller = createController();
    const richTodo = makeTodo({
      id: 42,
      channelName: '#eng',
      senderName: 'Troy',
      displayText:
        '<@U0CEV58BZL3|troy-agent> Please review <https://github.com/getBigDog/office-agent/pull/1809|PR #1809>',
    });

    controller.showSlackNotification([richTodo], 'realtime');
    expect(createdNotifications).toHaveLength(1);
    expect(createdNotifications[0]?.options.body).toBe('@troy-agent Please review PR #1809');
  });
});

describe('WindowTrayController Quick Access floating window', () => {
  beforeEach(() => {
    createdWindows.length = 0;
  });

  it('creates frameless #quick-vault window centered on active display and suppresses blur-hide while Touch ID is active', () => {
    let touchIdActive = false;
    const controller = new WindowTrayController({
      appRoot: '/tmp/spacefold-test',
      preloadPath: '/tmp/spacefold-test/preload.cjs',
      resourcesPath: undefined,
      getSlackCounts: () => null,
      onSyncSlackNow: () => undefined,
      isTouchIdPromptActive: () => touchIdActive,
    });

    controller.toggleVaultQuickAccessWindow();
    expect(createdWindows).toHaveLength(1);
    const quickWin = createdWindows[0]!;
    expect(quickWin.options.width).toBe(600);
    expect(quickWin.options.height).toBe(430);
    expect(quickWin.options.frame).toBe(false);
    expect(quickWin.options.alwaysOnTop).toBe(true);
    expect((quickWin.options.webPreferences as { zoomFactor?: number }).zoomFactor).toBe(1.08);
    expect(quickWin.loadedFile?.options).toEqual({
      query: { sfTheme: 'dark' },
      hash: 'quick-vault',
    });
    // Centered horizontally: (1600 - 600) / 2 = 500; ~22% from top: 25 + 220 = 245
    expect(quickWin.position).toEqual([500, 245]);

    quickWin.emit('ready-to-show');
    expect(quickWin.visible).toBe(true);

    // Blur while Touch ID sheet is open MUST NOT hide Quick Access
    touchIdActive = true;
    quickWin.emit('blur');
    expect(quickWin.visible).toBe(true);

    // Blur after Touch ID completes hides Quick Access cleanly
    touchIdActive = false;
    quickWin.emit('blur');
    expect(quickWin.visible).toBe(false);

    // Toggle re-opens the existing window without creating a second BrowserWindow
    controller.toggleVaultQuickAccessWindow();
    expect(createdWindows).toHaveLength(1);
    expect(quickWin.visible).toBe(true);
  });

  it('applies custom dark background color and UI zoom factor live across main and quick-vault windows', () => {
    const controller = new WindowTrayController({
      appRoot: '/tmp/spacefold-test',
      preloadPath: '/tmp/spacefold-test/preload.cjs',
      resourcesPath: undefined,
      getSlackCounts: () => null,
      onSyncSlackNow: () => undefined,
    });

    controller.setAppearance({
      theme: 'dark',
      darkBgColor: '#1A1B26',
      uiZoomFactor: 1.15,
    });
    controller.createMainWindow('dark');
    controller.toggleVaultQuickAccessWindow();

    expect(createdWindows).toHaveLength(2);
    const mainWin = createdWindows[0]!;
    const quickWin = createdWindows[1]!;

    expect(mainWin.options.backgroundColor).toBe('#1A1B26');
    expect((mainWin.options.webPreferences as { zoomFactor?: number }).zoomFactor).toBe(1.15);
    expect(quickWin.options.backgroundColor).toBe('#1A1B26');
    expect((quickWin.options.webPreferences as { zoomFactor?: number }).zoomFactor).toBe(1.15);

    // Live appearance update propagates immediately to both windows & persists across did-finish-load
    controller.setAppearance({
      darkBgColor: '#2E3440',
      uiZoomFactor: 1.25,
    });
    expect(mainWin.setBackgroundColor).toHaveBeenCalledWith('#2E3440');
    expect(mainWin.setZoomFactor).toHaveBeenLastCalledWith(1.25);
    expect(quickWin.setBackgroundColor).toHaveBeenCalledWith('#2E3440');
    expect(quickWin.setZoomFactor).toHaveBeenLastCalledWith(1.25);

    mainWin.emitWebContents('did-finish-load');
    expect(mainWin.setZoomFactor).toHaveBeenLastCalledWith(1.25);
  });
});
