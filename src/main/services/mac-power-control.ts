import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { promisify } from 'node:util';
import {
  DEFAULT_KEEP_AWAKE_MINUTES,
  MAX_KEEP_AWAKE_MINUTES,
  MacKeepAwakeInputSchema,
  type ActionResult,
  type MacBatteryPowerSource,
  type MacBatteryStatus,
  type MacKeepAwakeInput,
  type MacKeepAwakeState,
  type MacSystemStatusResult,
} from '../../shared/types';

const execFileAsync = promisify(execFile);

export const PMSET_PATH = '/usr/bin/pmset';
export const CAFFEINATE_PATH = '/usr/bin/caffeinate';
export const PMSET_TIMEOUT_MS = 2_000;
/**
 * `caffeinate -u -t 2` holds the user-activity assertion for 2s and exits at ~2.1s on macOS,
 * so the subprocess timeout must exceed 2s to avoid false-positive SIGTERM kills while still
 * bounding stuck invocations.
 */
export const CAFFEINATE_WAKE_TIMEOUT_MS = 4_000;

export interface PowerSaveBlockerLike {
  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface MacPowerControlLike {
  getSystemStatus(macName?: string): Promise<MacSystemStatusResult>;
  setKeepAwake(input: MacKeepAwakeInput, macName?: string): Promise<MacSystemStatusResult>;
  wakeDisplay(): Promise<ActionResult>;
  dispose(): void;
}

export type ExecCommandFn = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface MacPowerControlOptions {
  readonly powerSaveBlocker?: PowerSaveBlockerLike | null;
  readonly execCommand?: ExecCommandFn;
  readonly platform?: NodeJS.Platform;
  readonly getMacName?: () => string;
  readonly checkAccessibility?: () => boolean;
  readonly now?: () => number;
}

function defaultMacName(): string {
  const host = hostname().replace(/\.local$/i, '').trim();
  return host.length > 0 ? host : 'Spacefold Mac';
}

function createUnknownBatteryStatus(): MacBatteryStatus {
  return {
    hasBattery: false,
    percent: null,
    charging: false,
    pluggedIn: false,
    powerSource: 'unknown',
    remainingMinutes: null,
  };
}

/**
 * Parses `pmset -g batt` stdout into a structured MacBatteryStatus.
 * Handles laptops (charging / discharging / charged / AC attached; not charging / finishing charge),
 * desktop Macs without an internal battery (e.g. Mac Studio / Mac mini), and malformed outputs.
 */
export function parsePmsetBatteryOutput(raw: string): MacBatteryStatus {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return createUnknownBatteryStatus();
  }

  let powerSource: MacBatteryPowerSource = 'unknown';
  if (/drawing from ['"]?AC Power['"]?/i.test(raw)) {
    powerSource = 'ac';
  } else if (/drawing from ['"]?Battery Power['"]?/i.test(raw)) {
    powerSource = 'battery';
  }

  let pluggedIn = powerSource === 'ac';
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const batteryLine =
    lines.find((line) => /InternalBattery/i.test(line)) ??
    lines.find((line) => /\b\d{1,3}%/.test(line));

  if (!batteryLine) {
    return {
      hasBattery: false,
      percent: null,
      charging: false,
      pluggedIn,
      powerSource,
      remainingMinutes: null,
    };
  }

  const percentMatch = /(\d{1,3})%/.exec(batteryLine);
  if (!percentMatch?.[1]) {
    return {
      hasBattery: false,
      percent: null,
      charging: false,
      pluggedIn,
      powerSource,
      remainingMinutes: null,
    };
  }

  const parsedPercent = Number(percentMatch[1]);
  const percent = Number.isFinite(parsedPercent)
    ? Math.max(0, Math.min(100, Math.round(parsedPercent)))
    : null;

  const afterPercent = batteryLine.slice((percentMatch.index ?? 0) + percentMatch[0].length);
  const tokens = afterPercent
    .split(';')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);

  let charging = false;
  let isCharged = false;
  for (const token of tokens) {
    if (token === 'charging' || token.startsWith('finishing charge')) {
      charging = true;
      pluggedIn = true;
    } else if (token === 'charged') {
      charging = false;
      isCharged = true;
      pluggedIn = true;
    } else if (token === 'ac attached' || token.startsWith('ac attached')) {
      pluggedIn = true;
    } else if (token === 'discharging') {
      charging = false;
      pluggedIn = false;
    } else if (token === 'not charging' || token.startsWith('not charging')) {
      charging = false;
    }
  }

  if (powerSource === 'unknown') {
    powerSource = pluggedIn ? 'ac' : 'battery';
  }

  let remainingMinutes: number | null = null;
  const remainingMatch = /\b(\d+):([0-5]\d)\s+remaining\b/i.exec(afterPercent);
  if (remainingMatch?.[1] && remainingMatch[2]) {
    const hours = Number(remainingMatch[1]);
    const mins = Number(remainingMatch[2]);
    if (Number.isInteger(hours) && Number.isInteger(mins)) {
      const totalMinutes = hours * 60 + mins;
      // Ignore macOS's `charged; 0:00 remaining` placeholder
      if (!(isCharged && totalMinutes === 0)) {
        remainingMinutes = totalMinutes;
      }
    }
  }

  return {
    hasBattery: true,
    percent,
    charging,
    pluggedIn,
    powerSource,
    remainingMinutes,
  };
}

async function defaultExecCommand(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const result = await execFileAsync(file, [...args], {
    timeout: timeoutMs,
    maxBuffer: 64 * 1024,
  });
  return {
    stdout: typeof result.stdout === 'string' ? result.stdout : String(result.stdout),
    stderr: typeof result.stderr === 'string' ? result.stderr : String(result.stderr),
  };
}

/**
 * Manages Mac battery status (`pmset -g batt`), timed display keep-awake via Electron's
 * `powerSaveBlocker` (preventing orphan `caffeinate` child processes), and instant display
 * wake via `/usr/bin/caffeinate -u -t 2`.
 */
export class MacPowerControl implements MacPowerControlLike {
  private readonly powerSaveBlocker: PowerSaveBlockerLike | null;
  private readonly execCommand: ExecCommandFn;
  private readonly platform: NodeJS.Platform;
  private readonly getMacName: () => string;
  private readonly checkAccessibility: (() => boolean) | null;
  private readonly now: () => number;

  private blockerId: number | null = null;
  private expiresAt: number | null = null;
  private activeDurationMinutes: number | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options?: MacPowerControlOptions) {
    this.powerSaveBlocker = options?.powerSaveBlocker ?? null;
    this.execCommand = options?.execCommand ?? defaultExecCommand;
    this.platform = options?.platform ?? process.platform;
    this.getMacName = options?.getMacName ?? defaultMacName;
    this.checkAccessibility = options?.checkAccessibility ?? null;
    this.now = options?.now ?? (() => Date.now());
  }

  async readBatteryStatus(): Promise<MacBatteryStatus> {
    if (this.platform !== 'darwin') {
      return createUnknownBatteryStatus();
    }
    try {
      const { stdout } = await this.execCommand(PMSET_PATH, ['-g', 'batt'], PMSET_TIMEOUT_MS);
      return parsePmsetBatteryOutput(stdout);
    } catch {
      return createUnknownBatteryStatus();
    }
  }

  getKeepAwakeState(): MacKeepAwakeState {
    if (this.blockerId === null || this.expiresAt === null) {
      return {
        active: false,
        expiresAt: null,
        remainingSec: 0,
        durationMinutes: null,
      };
    }

    const nowMs = this.now();
    let isStarted = false;
    if (this.powerSaveBlocker) {
      try {
        isStarted = this.powerSaveBlocker.isStarted(this.blockerId);
      } catch {
        isStarted = false;
      }
    }

    if (!isStarted || nowMs >= this.expiresAt) {
      this.stopKeepAwakeInternal();
      return {
        active: false,
        expiresAt: null,
        remainingSec: 0,
        durationMinutes: null,
      };
    }

    const remainingSec = Math.max(0, Math.ceil((this.expiresAt - nowMs) / 1000));
    return {
      active: true,
      expiresAt: this.expiresAt,
      remainingSec,
      durationMinutes: this.activeDurationMinutes,
    };
  }

  private readAccessibilityGranted(): boolean | null {
    if (!this.checkAccessibility || this.platform !== 'darwin') {
      return null;
    }
    try {
      return Boolean(this.checkAccessibility());
    } catch {
      return false;
    }
  }

  async getSystemStatus(macNameOverride?: string): Promise<MacSystemStatusResult> {
    if (this.disposed) {
      return { ok: false, message: '电源控制服务已关闭' };
    }
    const battery = await this.readBatteryStatus();
    const keepAwake = this.getKeepAwakeState();
    const accessibilityGranted = this.readAccessibilityGranted();
    const resolvedName = macNameOverride?.trim();
    return {
      ok: true,
      macName: resolvedName && resolvedName.length > 0 ? resolvedName : this.getMacName(),
      battery,
      keepAwake,
      accessibilityGranted,
      updatedAt: this.now(),
    };
  }

  async setKeepAwake(
    input: MacKeepAwakeInput,
    macNameOverride?: string,
  ): Promise<MacSystemStatusResult> {
    if (this.disposed) {
      return { ok: false, message: '电源控制服务已关闭' };
    }
    const parsed = MacKeepAwakeInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? '防休眠参数无效',
      };
    }

    if (!parsed.data.enabled) {
      this.stopKeepAwakeInternal();
      return this.getSystemStatus(macNameOverride);
    }

    if (!this.powerSaveBlocker) {
      return {
        ok: false,
        message: '当前运行环境不支持系统防休眠接口',
      };
    }

    const durationMinutes = Math.max(
      1,
      Math.min(MAX_KEEP_AWAKE_MINUTES, parsed.data.durationMinutes ?? DEFAULT_KEEP_AWAKE_MINUTES),
    );
    const durationMs = durationMinutes * 60_000;

    // Reuse an active blocker ID when extending/resetting duration to avoid leaking IDs
    let activeId = this.blockerId;
    let alreadyRunning = false;
    if (activeId !== null) {
      try {
        alreadyRunning = this.powerSaveBlocker.isStarted(activeId);
      } catch {
        alreadyRunning = false;
      }
    }

    if (!alreadyRunning) {
      try {
        activeId = this.powerSaveBlocker.start('prevent-display-sleep');
      } catch {
        this.stopKeepAwakeInternal();
        return {
          ok: false,
          message: '启动系统防休眠失败',
        };
      }
    }

    this.clearExpiryTimer();
    this.blockerId = activeId;
    this.activeDurationMinutes = durationMinutes;
    this.expiresAt = this.now() + durationMs;

    this.expiryTimer = setTimeout(() => {
      this.stopKeepAwakeInternal();
    }, durationMs);
    this.expiryTimer.unref();

    return this.getSystemStatus(macNameOverride);
  }

  async wakeDisplay(): Promise<ActionResult> {
    if (this.disposed) {
      return { ok: false, message: '电源控制服务已关闭' };
    }
    if (this.platform !== 'darwin') {
      return { ok: false, message: '仅 macOS 支持唤醒屏幕' };
    }
    try {
      await this.execCommand(CAFFEINATE_PATH, ['-u', '-t', '2'], CAFFEINATE_WAKE_TIMEOUT_MS);
      return { ok: true };
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : '执行失败';
      return {
        ok: false,
        message: `唤醒 Mac 屏幕失败：${detail}`,
      };
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopKeepAwakeInternal();
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  private stopKeepAwakeInternal(): void {
    this.clearExpiryTimer();
    const idToStop = this.blockerId;
    this.blockerId = null;
    this.expiresAt = null;
    this.activeDurationMinutes = null;
    if (idToStop !== null && this.powerSaveBlocker) {
      try {
        if (this.powerSaveBlocker.isStarted(idToStop)) {
          this.powerSaveBlocker.stop(idToStop);
        }
      } catch {
        // Ignore teardown errors when Electron powerSaveBlocker is already closed
      }
    }
  }
}
