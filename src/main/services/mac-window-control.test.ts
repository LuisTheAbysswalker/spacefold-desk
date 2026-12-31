import { describe, expect, it, vi } from 'vitest';
import {
  APPLY_WINDOW_LAYOUT_JXA_SCRIPT,
  FOCUS_APP_JXA_SCRIPT,
  FRONTMOST_APP_JXA_SCRIPT,
  LIST_APPS_JXA_SCRIPT,
  LIST_WINDOW_TITLES_JXA_SCRIPT,
  LOCATE_APP_DISPLAY_JXA_SCRIPT,
  MAC_WINDOW_JXA_TIMEOUT_MS,
  MacWindowControl,
  parseLsappinfoActiveApp,
} from './mac-window-control';

describe('MacWindowControl', () => {
  it('lists GUI apps via NSWorkspace without calling System Events when accessibility is not granted', async () => {
    const runJxa = vi.fn(async (script: string) => {
      if (script === LIST_APPS_JXA_SCRIPT) {
        return JSON.stringify([
          {
            pid: 202,
            bundleId: 'com.google.Chrome',
            appName: 'Google Chrome',
            isActive: false,
            isHidden: true,
          },
          {
            pid: 101,
            bundleId: 'com.microsoft.VSCode',
            appName: 'Code',
            isActive: true,
            isHidden: false,
          },
          {
            pid: 303,
            bundleId: 'com.apple.Terminal',
            appName: 'Terminal',
            isActive: false,
            isHidden: false,
          },
        ]);
      }
      throw new Error('unexpected script');
    });

    const control = new MacWindowControl({
      platform: 'darwin',
      checkAccessibility: () => false,
      runJxa,
    });

    const res = await control.listWindows();
    expect(res.accessibilityGranted).toBe(false);
    expect(runJxa).toHaveBeenCalledTimes(1);
    expect(runJxa).toHaveBeenCalledWith(LIST_APPS_JXA_SCRIPT, [], MAC_WINDOW_JXA_TIMEOUT_MS);
    // Active app first, then non-hidden alphabetically, then hidden
    expect(res.apps.map((a) => a.appName)).toEqual(['Code', 'Terminal', 'Google Chrome']);
    expect(res.apps.every((a) => a.windowTitle === '')).toBe(true);
  });

  it('enriches window titles via System Events when accessibility is granted', async () => {
    const runJxa = vi.fn(async (script: string) => {
      if (script === LIST_APPS_JXA_SCRIPT) {
        return JSON.stringify([
          {
            pid: 101,
            bundleId: 'com.microsoft.VSCode',
            appName: 'Code',
            isActive: true,
            isHidden: false,
          },
          {
            pid: 303,
            bundleId: 'com.apple.Terminal',
            appName: 'Terminal',
            isActive: false,
            isHidden: false,
          },
        ]);
      }
      if (script === LIST_WINDOW_TITLES_JXA_SCRIPT) {
        return JSON.stringify({
          '101': ['spacefold-desk — VS Code', 'remotedesk — VS Code'],
        });
      }
      throw new Error('unexpected script');
    });

    const control = new MacWindowControl({
      platform: 'darwin',
      checkAccessibility: () => true,
      runJxa,
    });

    const res = await control.listWindows();
    expect(res.accessibilityGranted).toBe(true);
    expect(runJxa).toHaveBeenCalledTimes(2);
    expect(res.apps).toEqual([
      {
        pid: 101,
        bundleId: 'com.microsoft.VSCode',
        appName: 'Code',
        windowTitle: 'spacefold-desk — VS Code',
        isActive: true,
        isHidden: false,
      },
      {
        pid: 101,
        bundleId: 'com.microsoft.VSCode',
        appName: 'Code',
        windowTitle: 'remotedesk — VS Code',
        isActive: false,
        isHidden: false,
      },
      {
        pid: 303,
        bundleId: 'com.apple.Terminal',
        appName: 'Terminal',
        windowTitle: '',
        isActive: false,
        isHidden: false,
      },
    ]);
  });

  it('gracefully falls back to NSWorkspace list with accessibilityGranted=false when System Events fails', async () => {
    const runJxa = vi.fn(async (script: string) => {
      if (script === LIST_APPS_JXA_SCRIPT) {
        return JSON.stringify([
          {
            pid: 101,
            bundleId: 'com.apple.Finder',
            appName: 'Finder',
            isActive: true,
            isHidden: false,
          },
        ]);
      }
      throw new Error('System Events error -1719');
    });

    const control = new MacWindowControl({
      platform: 'darwin',
      checkAccessibility: () => true,
      runJxa,
    });

    const res = await control.listWindows();
    expect(res.accessibilityGranted).toBe(false);
    expect(res.apps).toHaveLength(1);
    expect(res.apps[0]?.windowTitle).toBe('');
  });

  it('focuses app without accessibility and honestly reports accessibilityRequired when layout is requested', async () => {
    const runJxa = vi.fn(async (script: string) => {
      if (script === FOCUS_APP_JXA_SCRIPT) {
        return JSON.stringify({
          focused: true,
          pid: 555,
          bundleId: 'com.apple.Safari',
          appName: 'Safari',
        });
      }
      throw new Error('should not invoke System Events without accessibility');
    });

    const control = new MacWindowControl({
      platform: 'darwin',
      checkAccessibility: () => false,
      runJxa,
    });

    const focusOnly = await control.focusWindow({
      bundleId: 'com.apple.Safari',
      layout: 'none',
    });
    expect(focusOnly).toEqual({
      ok: true,
      focused: true,
      layoutApplied: false,
      accessibilityRequired: false,
    });

    const withLayout = await control.focusWindow({
      bundleId: 'com.apple.Safari',
      layout: 'mobile-compact',
    });
    expect(withLayout).toEqual({
      ok: true,
      focused: true,
      layoutApplied: false,
      accessibilityRequired: true,
    });
    expect(runJxa).toHaveBeenCalledTimes(2);
  });

  it('applies layout via static JXA argv array without interpolating untrusted input into script', async () => {
    const capturedCalls: Array<{ script: string; args: readonly string[]; timeoutMs: number }> = [];
    const runJxa = vi.fn(async (script: string, args: readonly string[], timeoutMs: number) => {
      capturedCalls.push({ script, args, timeoutMs });
      if (script === FOCUS_APP_JXA_SCRIPT) {
        return JSON.stringify({ focused: true, pid: 777, bundleId: 'com.test.app', appName: 'Test' });
      }
      if (script === APPLY_WINDOW_LAYOUT_JXA_SCRIPT) {
        return JSON.stringify({ layoutApplied: true, accessibilityRequired: false });
      }
      throw new Error('unexpected script');
    });

    const control = new MacWindowControl({
      platform: 'darwin',
      checkAccessibility: () => true,
      runJxa,
    });

    const injectionTitle = '"; do shell script "rm -rf /"; //';
    const res = await control.focusWindow({
      pid: 777,
      windowTitle: injectionTitle,
      layout: 'maximize',
    });

    expect(res).toEqual({
      ok: true,
      focused: true,
      layoutApplied: true,
      accessibilityRequired: false,
    });
    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[1]?.script).toBe(APPLY_WINDOW_LAYOUT_JXA_SCRIPT);
    expect(capturedCalls[1]?.script).not.toContain('rm -rf');
    expect(capturedCalls[1]?.args).toEqual(['777', injectionTitle, 'maximize']);
    expect(capturedCalls[1]?.timeoutMs).toBe(2000);
  });

  it('returns clean empty/error results on non-darwin platforms', async () => {
    const runJxa = vi.fn();
    const runLsappinfo = vi.fn();
    const control = new MacWindowControl({
      platform: 'linux',
      runJxa,
      runLsappinfo,
    });

    expect(await control.listWindows()).toEqual({ apps: [], accessibilityGranted: false });
    expect(await control.getActiveApp()).toBeNull();
    const focus = await control.focusWindow({ pid: 1, layout: 'none' });
    expect(focus.ok).toBe(false);
    expect(runJxa).not.toHaveBeenCalled();
    expect(runLsappinfo).not.toHaveBeenCalled();
  });

  it('parses lsappinfo active app output across localized names, quotes, null bundleIds, and malformed inputs', () => {
    expect(
      parseLsappinfoActiveApp(`
"终端" ASN:0x0-0x22022: (in front)
    bundleID="com.apple.Terminal"
    pid = 1482 !cgsConnection
      `),
    ).toEqual({
      pid: 1482,
      bundleId: 'com.apple.Terminal',
      appName: '终端',
    });

    expect(
      parseLsappinfoActiveApp(`
"Helper \\"CLI\\"" ASN:0x0-0x99:
    bundleID=[ NULL ]
    pid = 4242
      `),
    ).toEqual({
      pid: 4242,
      bundleId: '',
      appName: 'Helper "CLI"',
    });

    expect(parseLsappinfoActiveApp('')).toBeNull();
    expect(parseLsappinfoActiveApp('pid = 0\nbundleID="com.test"')).toBeNull();
    expect(parseLsappinfoActiveApp('"Ghost" ASN:0x0-0x1:\n  bundleID="com.test"')).toBeNull();
  });

  it('caches steady-state ASN lookups in getActiveApp and falls back to JXA when lsappinfo fails', async () => {
    let frontAsn = 'ASN:0x0-0xa1:';
    const runLsappinfo = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'front') {
        return frontAsn;
      }
      if (args[0] === 'info' && args[args.length - 1] === 'ASN:0x0-0xa1:') {
        return '"Ghostty" ASN:0x0-0xa1: (in front)\n    bundleID="com.mitchellh.ghostty"\n    pid = 9001';
      }
      if (args[0] === 'info' && args[args.length - 1] === 'ASN:0x0-0xb2:') {
        return '"Google Chrome" ASN:0x0-0xb2: (in front)\n    bundleID="com.google.Chrome"\n    pid = 9002';
      }
      throw new Error('lsappinfo unavailable');
    });
    const runJxa = vi.fn(async (script: string, args: readonly string[]) => {
      if (script === LOCATE_APP_DISPLAY_JXA_SCRIPT) {
        if (args[0] === '9001') {
          return JSON.stringify({
            displayIndex: 0,
            displayId: 1,
            displayOriginX: 0,
            displayOriginY: 0,
            displayCount: 2,
          });
        }
        if (args[0] === '9002') {
          return JSON.stringify({
            displayIndex: 1,
            displayId: 5,
            displayOriginX: 1728,
            displayOriginY: 0,
            displayCount: 2,
          });
        }
      }
      if (script === FRONTMOST_APP_JXA_SCRIPT) {
        return JSON.stringify({
          pid: 9003,
          bundleId: 'com.microsoft.VSCode',
          appName: 'Code',
          displayIndex: 1,
          displayOriginX: 1728,
          displayOriginY: 0,
          displayCount: 2,
        });
      }
      throw new Error('unexpected script');
    });

    let clock = 1000;
    const control = new MacWindowControl({
      platform: 'darwin',
      runLsappinfo,
      runJxa,
      now: () => (clock += 50),
    });

    const first = await control.getActiveApp();
    expect(first).toEqual({
      pid: 9001,
      bundleId: 'com.mitchellh.ghostty',
      appName: 'Ghostty',
      windowTitle: '',
      updatedAt: 1050,
      displayIndex: 0,
      displayId: 1,
      displayOriginX: 0,
      displayOriginY: 0,
      displayCount: 2,
    });
    expect(runLsappinfo).toHaveBeenCalledTimes(2); // front + info
    expect(runJxa).toHaveBeenCalledTimes(1); // locate display on transition

    // Steady-state tick: same ASN hits cache and skips both `lsappinfo info` and JXA
    const second = await control.getActiveApp();
    expect(second?.bundleId).toBe('com.mitchellh.ghostty');
    expect(second?.displayIndex).toBe(0);
    expect(runLsappinfo).toHaveBeenCalledTimes(3); // only `front`
    expect(runJxa).toHaveBeenCalledTimes(1);

    // App switch changes ASN -> resolves new app info and external display coordinates
    frontAsn = 'ASN:0x0-0xb2:';
    const third = await control.getActiveApp();
    expect(third).toEqual({
      pid: 9002,
      bundleId: 'com.google.Chrome',
      appName: 'Google Chrome',
      windowTitle: '',
      updatedAt: 1150,
      displayIndex: 1,
      displayId: 5,
      displayOriginX: 1728,
      displayOriginY: 0,
      displayCount: 2,
    });
    expect(runLsappinfo).toHaveBeenCalledTimes(5);
    expect(runJxa).toHaveBeenCalledTimes(2);

    // lsappinfo failure -> falls back cleanly to permission-free JXA NSWorkspace
    frontAsn = 'ASN:0x0-0xc3:';
    const fallback = await control.getActiveApp();
    expect(fallback).toEqual({
      pid: 9003,
      bundleId: 'com.microsoft.VSCode',
      appName: 'Code',
      windowTitle: '',
      updatedAt: 1200,
      displayIndex: 1,
      displayOriginX: 1728,
      displayOriginY: 0,
      displayCount: 2,
    });
    expect(runJxa).toHaveBeenCalledTimes(3);
  });

  it('reports per-window displays and supports moving a window to targetDisplayIndex', async () => {
    const capturedCalls: Array<{ script: string; args: readonly string[] }> = [];
    const runJxa = vi.fn(async (script: string, args: readonly string[]) => {
      capturedCalls.push({ script, args });
      if (script === LIST_APPS_JXA_SCRIPT) {
        return JSON.stringify({
          displays: [
            { index: 0, displayId: 1, isPrimary: true, x: 0, y: 0, width: 1728, height: 1117, scale: 2 },
            { index: 1, displayId: 5, isPrimary: false, x: 1728, y: 0, width: 2560, height: 1440, scale: 1 },
          ],
          apps: [
            {
              pid: 400,
              bundleId: 'com.google.Chrome',
              appName: 'Google Chrome',
              isActive: false,
              isHidden: false,
              displayIndex: 1,
              displayOriginX: 1728,
              displayOriginY: 0,
            },
          ],
        });
      }
      if (script === LIST_WINDOW_TITLES_JXA_SCRIPT) {
        return JSON.stringify({
          '400': [
            { title: 'Admin Console', displayIndex: 1, displayOriginX: 1728, displayOriginY: 0 },
            { title: 'Docs', displayIndex: 0, displayOriginX: 0, displayOriginY: 0 },
          ],
        });
      }
      if (script === FOCUS_APP_JXA_SCRIPT) {
        return JSON.stringify({
          focused: true,
          pid: 400,
          bundleId: 'com.google.Chrome',
          appName: 'Google Chrome',
          displayIndex: 1,
          displayOriginX: 1728,
          displayOriginY: 0,
        });
      }
      if (script === APPLY_WINDOW_LAYOUT_JXA_SCRIPT) {
        return JSON.stringify({
          layoutApplied: false,
          movedToDisplay: true,
          accessibilityRequired: false,
          displayIndex: 0,
          displayOriginX: 0,
          displayOriginY: 0,
        });
      }
      throw new Error('unexpected script');
    });

    const control = new MacWindowControl({
      platform: 'darwin',
      checkAccessibility: () => true,
      runJxa,
    });

    const listed = await control.listWindows();
    expect(listed.displays).toHaveLength(2);
    expect(listed.apps).toEqual([
      {
        pid: 400,
        bundleId: 'com.google.Chrome',
        appName: 'Google Chrome',
        windowTitle: 'Admin Console',
        isActive: false,
        isHidden: false,
        displayIndex: 1,
        displayOriginX: 1728,
        displayOriginY: 0,
      },
      {
        pid: 400,
        bundleId: 'com.google.Chrome',
        appName: 'Google Chrome',
        windowTitle: 'Docs',
        isActive: false,
        isHidden: false,
        displayIndex: 0,
        displayOriginX: 0,
        displayOriginY: 0,
      },
    ]);

    const moved = await control.focusWindow({
      pid: 400,
      windowTitle: 'Admin Console',
      layout: 'none',
      targetDisplayIndex: 0,
    });
    expect(moved).toEqual({
      ok: true,
      focused: true,
      layoutApplied: false,
      movedToDisplay: true,
      accessibilityRequired: false,
      displayIndex: 0,
      displayOriginX: 0,
      displayOriginY: 0,
    });
    expect(capturedCalls[capturedCalls.length - 1]?.args).toEqual([
      '400',
      'Admin Console',
      'none',
      '0',
    ]);
  });

  it('honestly reports accessibilityRequired when moving window to another display without accessibility', async () => {
    const runJxa = vi.fn(async (script: string) => {
      if (script === FOCUS_APP_JXA_SCRIPT) {
        return JSON.stringify({
          focused: true,
          pid: 401,
          bundleId: 'com.tinyspeck.slackmacgap',
          appName: 'Slack',
          displayIndex: 1,
          displayOriginX: 1728,
          displayOriginY: 0,
        });
      }
      throw new Error('should not call System Events without accessibility');
    });

    const control = new MacWindowControl({
      platform: 'darwin',
      checkAccessibility: () => false,
      runJxa,
    });

    const res = await control.focusWindow({
      pid: 401,
      layout: 'none',
      targetDisplayIndex: 0,
    });
    expect(res).toEqual({
      ok: true,
      focused: true,
      layoutApplied: false,
      movedToDisplay: false,
      accessibilityRequired: true,
      displayIndex: 1,
      displayOriginX: 1728,
      displayOriginY: 0,
    });
  });
});
