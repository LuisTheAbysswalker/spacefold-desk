import { describe, expect, it, vi } from 'vitest';
import {
  APPLY_WINDOW_LAYOUT_JXA_SCRIPT,
  FOCUS_APP_JXA_SCRIPT,
  LIST_APPS_JXA_SCRIPT,
  LIST_WINDOW_TITLES_JXA_SCRIPT,
  MAC_WINDOW_JXA_TIMEOUT_MS,
  MacWindowControl,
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
    const control = new MacWindowControl({
      platform: 'linux',
      runJxa,
    });

    expect(await control.listWindows()).toEqual({ apps: [], accessibilityGranted: false });
    const focus = await control.focusWindow({ pid: 1, layout: 'none' });
    expect(focus.ok).toBe(false);
    expect(runJxa).not.toHaveBeenCalled();
  });
});
