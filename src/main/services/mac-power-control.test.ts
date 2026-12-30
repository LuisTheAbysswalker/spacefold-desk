import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAFFEINATE_PATH,
  CAFFEINATE_WAKE_TIMEOUT_MS,
  MacPowerControl,
  PMSET_PATH,
  PMSET_TIMEOUT_MS,
  parsePmsetBatteryOutput,
  type ExecCommandFn,
  type PowerSaveBlockerLike,
} from './mac-power-control';

function createMockPowerSaveBlocker(): {
  readonly blocker: PowerSaveBlockerLike;
  readonly activeIds: Set<number>;
  readonly startSpy: ReturnType<typeof vi.fn>;
  readonly stopSpy: ReturnType<typeof vi.fn>;
} {
  let nextId = 1;
  const activeIds = new Set<number>();
  const startSpy = vi.fn((_type: 'prevent-app-suspension' | 'prevent-display-sleep') => {
    const id = nextId++;
    activeIds.add(id);
    return id;
  });
  const stopSpy = vi.fn((id: number) => {
    activeIds.delete(id);
  });
  const blocker: PowerSaveBlockerLike = {
    start: startSpy,
    stop: stopSpy,
    isStarted: (id: number) => activeIds.has(id),
  };
  return { blocker, activeIds, startSpy, stopSpy };
}

describe('parsePmsetBatteryOutput', () => {
  it('parses discharging MacBook battery with remaining time', () => {
    const raw = [
      "Now drawing from 'Battery Power'",
      " -InternalBattery-0 (id=1234567)\t82%; discharging; 5:12 remaining present: true",
    ].join('\n');

    expect(parsePmsetBatteryOutput(raw)).toEqual({
      hasBattery: true,
      percent: 82,
      charging: false,
      pluggedIn: false,
      powerSource: 'battery',
      remainingMinutes: 312,
    });
  });

  it('parses charging and finishing-charge states accurately', () => {
    const chargingRaw = [
      "Now drawing from 'AC Power'",
      " -InternalBattery-0 (id=1234567)\t64%; charging; 0:48 remaining present: true",
    ].join('\n');

    expect(parsePmsetBatteryOutput(chargingRaw)).toEqual({
      hasBattery: true,
      percent: 64,
      charging: true,
      pluggedIn: true,
      powerSource: 'ac',
      remainingMinutes: 48,
    });

    const finishingRaw = [
      "Now drawing from 'AC Power'",
      " -InternalBattery-0 (id=1234567)\t99%; finishing charge; (no estimate) present: true",
    ].join('\n');

    expect(parsePmsetBatteryOutput(finishingRaw)).toEqual({
      hasBattery: true,
      percent: 99,
      charging: true,
      pluggedIn: true,
      powerSource: 'ac',
      remainingMinutes: null,
    });
  });

  it('parses charged (ignoring 0:00 placeholder) and AC attached not charging states', () => {
    const chargedRaw = [
      "Now drawing from 'AC Power'",
      " -InternalBattery-0 (id=35979363)\t100%; charged; 0:00 remaining present: true",
    ].join('\n');

    expect(parsePmsetBatteryOutput(chargedRaw)).toEqual({
      hasBattery: true,
      percent: 100,
      charging: false,
      pluggedIn: true,
      powerSource: 'ac',
      remainingMinutes: null,
    });

    const notChargingRaw = [
      "Now drawing from 'AC Power'",
      " -InternalBattery-0 (id=1234567)\t80%; AC attached; not charging present: true",
    ].join('\n');

    expect(parsePmsetBatteryOutput(notChargingRaw)).toEqual({
      hasBattery: true,
      percent: 80,
      charging: false,
      pluggedIn: true,
      powerSource: 'ac',
      remainingMinutes: null,
    });
  });

  it('parses desktop Macs without an internal battery and malformed output safely', () => {
    expect(parsePmsetBatteryOutput("Now drawing from 'AC Power'\n")).toEqual({
      hasBattery: false,
      percent: null,
      charging: false,
      pluggedIn: true,
      powerSource: 'ac',
      remainingMinutes: null,
    });

    expect(parsePmsetBatteryOutput('')).toEqual({
      hasBattery: false,
      percent: null,
      charging: false,
      pluggedIn: false,
      powerSource: 'unknown',
      remainingMinutes: null,
    });
  });
});

describe('MacPowerControl', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads battery via pmset execFile and manages timed powerSaveBlocker lifecycle without leaks', async () => {
    vi.useFakeTimers();
    let nowMs = 1_700_000_000_000;
    const { blocker, activeIds, startSpy, stopSpy } = createMockPowerSaveBlocker();
    const execMock = vi.fn<ExecCommandFn>(async () => ({
      stdout:
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t75%; charging; 0:30 remaining present: true\n",
      stderr: '',
    }));

    const control = new MacPowerControl({
      powerSaveBlocker: blocker,
      execCommand: execMock,
      platform: 'darwin',
      getMacName: () => 'Studio MacBook Pro',
      now: () => nowMs,
    });

    const initial = await control.getSystemStatus();
    expect(initial.ok).toBe(true);
    if (!initial.ok) throw new Error('expected ok');
    expect(execMock).toHaveBeenCalledWith(PMSET_PATH, ['-g', 'batt'], PMSET_TIMEOUT_MS);
    expect(initial.macName).toBe('Studio MacBook Pro');
    expect(initial.battery.percent).toBe(75);
    expect(initial.battery.charging).toBe(true);
    expect(initial.keepAwake).toEqual({
      active: false,
      expiresAt: null,
      remainingSec: 0,
      durationMinutes: null,
    });

    // Enable default 2h keep-awake
    const enabled = await control.setKeepAwake({ enabled: true });
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) throw new Error('expected ok');
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith('prevent-display-sleep');
    expect(activeIds.size).toBe(1);
    expect(enabled.keepAwake).toEqual({
      active: true,
      expiresAt: nowMs + 120 * 60_000,
      remainingSec: 7200,
      durationMinutes: 120,
    });

    // Re-enabling with a new duration reuses the active blocker ID instead of leaking a second one
    const extended = await control.setKeepAwake({ enabled: true, durationMinutes: 30 });
    expect(extended.ok).toBe(true);
    if (!extended.ok) throw new Error('expected ok');
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(activeIds.size).toBe(1);
    expect(extended.keepAwake.durationMinutes).toBe(30);
    expect(extended.keepAwake.remainingSec).toBe(1800);

    // Timer auto-expires and releases the powerSaveBlocker
    nowMs += 30 * 60_000;
    vi.advanceTimersByTime(30 * 60_000);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(activeIds.size).toBe(0);

    const afterExpiry = await control.getSystemStatus();
    expect(afterExpiry.ok).toBe(true);
    if (!afterExpiry.ok) throw new Error('expected ok');
    expect(afterExpiry.keepAwake.active).toBe(false);
    expect(afterExpiry.keepAwake.remainingSec).toBe(0);

    // Enabling again then disabling manually releases blocker cleanly
    await control.setKeepAwake({ enabled: true, durationMinutes: 60 });
    expect(startSpy).toHaveBeenCalledTimes(2);
    expect(activeIds.size).toBe(1);

    const disabled = await control.setKeepAwake({ enabled: false });
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) throw new Error('expected ok');
    expect(disabled.keepAwake.active).toBe(false);
    expect(activeIds.size).toBe(0);

    control.dispose();
  });

  it('wakes display via /usr/bin/caffeinate -u -t 2 and fails closed on errors or non-darwin', async () => {
    const execMock = vi.fn<ExecCommandFn>(async () => ({ stdout: '', stderr: '' }));
    const control = new MacPowerControl({
      execCommand: execMock,
      platform: 'darwin',
    });

    const wakeOk = await control.wakeDisplay();
    expect(wakeOk).toEqual({ ok: true });
    expect(execMock).toHaveBeenCalledWith(
      CAFFEINATE_PATH,
      ['-u', '-t', '2'],
      CAFFEINATE_WAKE_TIMEOUT_MS,
    );

    execMock.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    const wakeErr = await control.wakeDisplay();
    expect(wakeErr.ok).toBe(false);
    if (wakeErr.ok) throw new Error('expected failure');
    expect(wakeErr.message).toContain('ETIMEDOUT');

    const linuxControl = new MacPowerControl({
      execCommand: execMock,
      platform: 'linux',
    });
    const linuxWake = await linuxControl.wakeDisplay();
    expect(linuxWake.ok).toBe(false);
    const linuxStatus = await linuxControl.getSystemStatus();
    expect(linuxStatus.ok).toBe(true);
    if (linuxStatus.ok) {
      expect(linuxStatus.battery.powerSource).toBe('unknown');
    }
  });

  it('fails closed when powerSaveBlocker is missing, throws, or input is invalid, and cleans up on dispose', async () => {
    const noBlocker = new MacPowerControl({
      powerSaveBlocker: null,
      platform: 'darwin',
      execCommand: async () => ({ stdout: '', stderr: '' }),
    });
    const missingRes = await noBlocker.setKeepAwake({ enabled: true });
    expect(missingRes.ok).toBe(false);

    const { blocker, activeIds } = createMockPowerSaveBlocker();
    const control = new MacPowerControl({
      powerSaveBlocker: blocker,
      platform: 'darwin',
      execCommand: async () => {
        throw new Error('pmset unavailable');
      },
    });

    // pmset error degrades battery to unknown without throwing
    const status = await control.getSystemStatus();
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.battery.powerSource).toBe('unknown');
    }

    // Invalid durationMinutes fails closed
    const invalidRes = await control.setKeepAwake({ enabled: true, durationMinutes: 0 });
    expect(invalidRes.ok).toBe(false);

    // Active blocker is stopped immediately on dispose()
    const started = await control.setKeepAwake({ enabled: true, durationMinutes: 120 });
    expect(started.ok).toBe(true);
    expect(activeIds.size).toBe(1);

    control.dispose();
    expect(activeIds.size).toBe(0);
    expect((await control.getSystemStatus()).ok).toBe(false);
  });

  it('reports live macOS Accessibility trust state dynamically on each getSystemStatus call', async () => {
    let trusted = false;
    const control = new MacPowerControl({
      platform: 'darwin',
      execCommand: async () => ({ stdout: '', stderr: '' }),
      checkAccessibility: () => trusted,
    });

    const before = await control.getSystemStatus();
    expect(before.ok).toBe(true);
    if (before.ok) {
      expect(before.accessibilityGranted).toBe(false);
    }

    trusted = true;
    const after = await control.getSystemStatus();
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.accessibilityGranted).toBe(true);
    }
  });
});
