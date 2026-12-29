import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  MacActiveApp,
  MacWindowAppItem,
  MacWindowFocusInput,
  MacWindowFocusResult,
  MacWindowLayout,
  MacWindowsListResult,
} from '../../shared/types';

const execFileAsync = promisify(execFile);

export const MAC_WINDOW_JXA_TIMEOUT_MS = 2000;
export const MAC_ACTIVE_APP_TIMEOUT_MS = 1500;
const OSASCRIPT_PATH = '/usr/bin/osascript';
const LSAPPINFO_PATH = '/usr/bin/lsappinfo';
const MAX_WINDOWS_PER_APP = 6;
const LSAPPINFO_ASN_RE = /^ASN:0x[0-9a-fA-F]+(?:-0x[0-9a-fA-F]+)?:?$/;

const RawFrontmostAppSchema = z.object({
  pid: z.number().int().positive(),
  bundleId: z.string().default(''),
  appName: z.string().default(''),
});

const RawRunningAppSchema = z.object({
  pid: z.number().int().positive(),
  bundleId: z.string(),
  appName: z.string(),
  isActive: z.boolean(),
  isHidden: z.boolean(),
});

const RawRunningAppsListSchema = z.array(RawRunningAppSchema);

const RawWindowTitlesMapSchema = z.record(z.string(), z.array(z.string()));

const RawFocusAppResponseSchema = z.object({
  focused: z.boolean(),
  pid: z.number().int().positive().optional(),
  bundleId: z.string().optional(),
  appName: z.string().optional(),
});

const RawLayoutResponseSchema = z.object({
  layoutApplied: z.boolean(),
  accessibilityRequired: z.boolean().default(false),
});

/**
 * Permission-free JXA script listing all regular GUI macOS apps (`activationPolicy === 0`)
 * via NSWorkspace. Static constant: zero user interpolation.
 */
export const LIST_APPS_JXA_SCRIPT = `
ObjC.import('AppKit');
function run() {
  var ws = $.NSWorkspace.sharedWorkspace;
  var apps = ws.runningApplications;
  var count = apps.count;
  var out = [];
  for (var i = 0; i < count; i++) {
    var a = apps.objectAtIndex(i);
    if (Number(a.activationPolicy) !== 0) continue;
    var pid = Number(a.processIdentifier);
    if (!pid || pid <= 0) continue;
    var bundleId = a.bundleIdentifier ? String(ObjC.unwrap(a.bundleIdentifier)) : '';
    var appName = a.localizedName ? String(ObjC.unwrap(a.localizedName)) : bundleId;
    out.push({
      pid: pid,
      bundleId: bundleId,
      appName: appName,
      isActive: Boolean(a.active),
      isHidden: Boolean(a.hidden)
    });
  }
  return JSON.stringify(out);
}
`.trim();

/**
 * Accessibility-gated JXA script fetching open window titles grouped by PID via System Events.
 * Executed ONLY when macOS Accessibility permission is granted.
 */
export const LIST_WINDOW_TITLES_JXA_SCRIPT = `
function run() {
  var se = Application('System Events');
  var procs = se.applicationProcesses.whose({ backgroundOnly: false })();
  var byPid = {};
  for (var i = 0; i < procs.length; i++) {
    var proc = procs[i];
    try {
      var pid = Number(proc.unixId());
      if (!pid || pid <= 0) continue;
      var wins = proc.windows();
      var titles = [];
      var limit = Math.min(wins.length, ${MAX_WINDOWS_PER_APP});
      for (var j = 0; j < limit; j++) {
        try {
          var name = String(wins[j].name() || '').trim();
          if (name.length > 0) {
            titles.push(name);
          }
        } catch (e) {}
      }
      if (titles.length > 0) {
        byPid[String(pid)] = titles;
      }
    } catch (e) {}
  }
  return JSON.stringify(byPid);
}
`.trim();

/**
 * Permission-free JXA script activating/unhiding a target GUI app by PID, bundleId, or appName.
 * Arguments are passed strictly via argv: [pidStr, bundleId, appName].
 */
export const FOCUS_APP_JXA_SCRIPT = `
ObjC.import('AppKit');
function run(argv) {
  var wantPid = Number(argv[0] || 0);
  var wantBundle = String(argv[1] || '').trim();
  var wantName = String(argv[2] || '').trim().toLowerCase();
  var ws = $.NSWorkspace.sharedWorkspace;
  var apps = ws.runningApplications;
  var count = apps.count;
  var target = null;

  for (var i = 0; i < count; i++) {
    var a = apps.objectAtIndex(i);
    if (Number(a.activationPolicy) !== 0) continue;
    var pid = Number(a.processIdentifier);
    var bundleId = a.bundleIdentifier ? String(ObjC.unwrap(a.bundleIdentifier)) : '';
    var appName = a.localizedName ? String(ObjC.unwrap(a.localizedName)) : '';
    if (wantPid > 0 && pid === wantPid) {
      target = a;
      break;
    }
    if (!target && wantBundle.length > 0 && bundleId === wantBundle) {
      target = a;
    }
    if (!target && wantName.length > 0 && appName.toLowerCase() === wantName) {
      target = a;
    }
  }

  if (!target) {
    return JSON.stringify({ focused: false });
  }

  if (Boolean(target.hidden)) {
    target.unhide();
  }
  // NSApplicationActivateAllWindows (1) | NSApplicationActivateIgnoringOtherApps (2) = 3
  var ok = Boolean(target.activateWithOptions(3));
  return JSON.stringify({
    focused: ok,
    pid: Number(target.processIdentifier),
    bundleId: target.bundleIdentifier ? String(ObjC.unwrap(target.bundleIdentifier)) : '',
    appName: target.localizedName ? String(ObjC.unwrap(target.localizedName)) : ''
  });
}
`.trim();

/**
 * Accessibility-gated JXA script raising a specific window (if windowTitle provided) and
 * optionally applying 'mobile-compact' or 'maximize' geometry via System Events.
 * Arguments are passed strictly via argv: [pidStr, windowTitle, layout].
 */
export const APPLY_WINDOW_LAYOUT_JXA_SCRIPT = `
ObjC.import('AppKit');
function run(argv) {
  var wantPid = Number(argv[0] || 0);
  var wantTitle = String(argv[1] || '').trim();
  var layout = String(argv[2] || 'none').trim();
  if (!wantPid || wantPid <= 0) {
    return JSON.stringify({ layoutApplied: false, accessibilityRequired: false });
  }
  try {
    var se = Application('System Events');
    var matched = se.applicationProcesses.whose({ unixId: wantPid })();
    if (!matched || matched.length === 0) {
      return JSON.stringify({ layoutApplied: false, accessibilityRequired: false });
    }
    var proc = matched[0];
    var wins = proc.windows();
    if (!wins || wins.length === 0) {
      return JSON.stringify({ layoutApplied: false, accessibilityRequired: false });
    }
    var win = wins[0];
    if (wantTitle.length > 0) {
      for (var i = 0; i < wins.length; i++) {
        try {
          if (String(wins[i].name() || '').trim() === wantTitle) {
            win = wins[i];
            break;
          }
        } catch (e) {}
      }
      try {
        win.actions.byName('AXRaise').perform();
      } catch (e) {}
    }

    if (layout === 'none') {
      return JSON.stringify({ layoutApplied: false, accessibilityRequired: false });
    }

    var screens = $.NSScreen.screens;
    var primary = screens && screens.count > 0 ? screens.objectAtIndex(0) : $.NSScreen.mainScreen;
    var activeScreen = $.NSScreen.mainScreen || primary;
    if (!primary || !activeScreen) {
      return JSON.stringify({ layoutApplied: false, accessibilityRequired: false });
    }
    var primaryHeight = Number(primary.frame.size.height);
    var vf = activeScreen.visibleFrame;
    var visX = Number(vf.origin.x);
    var visY = Number(vf.origin.y);
    var visW = Number(vf.size.width);
    var visH = Number(vf.size.height);
    var topY = primaryHeight - (visY + visH);

    var targetX = Math.round(visX);
    var targetY = Math.round(topY);
    var targetW = Math.round(visW);
    var targetH = Math.round(visH);

    if (layout === 'mobile-compact') {
      targetW = Math.round(Math.min(Math.max(visW * 0.62, 720), 1100, visW));
      targetH = Math.round(Math.min(Math.max(visH * 0.78, 560), 900, visH));
      targetX = Math.round(visX + (visW - targetW) / 2);
      targetY = Math.round(topY + (visH - targetH) / 2);
    }

    win.position = [targetX, targetY];
    win.size = [targetW, targetH];
    return JSON.stringify({ layoutApplied: true, accessibilityRequired: false });
  } catch (e) {
    var msg = String(e || '');
    var isAccessErr = msg.indexOf('-1719') >= 0 || msg.indexOf('-25211') >= 0 || msg.indexOf('assistive') >= 0;
    return JSON.stringify({ layoutApplied: false, accessibilityRequired: isAccessErr });
  }
}
`.trim();

/**
 * Permission-free JXA fallback querying only the current frontmost macOS GUI app.
 */
export const FRONTMOST_APP_JXA_SCRIPT = `
ObjC.import('AppKit');
function run() {
  var ws = $.NSWorkspace.sharedWorkspace;
  var a = ws.frontmostApplication;
  if (!a) return JSON.stringify(null);
  var pid = Number(a.processIdentifier) || 0;
  if (pid <= 0) return JSON.stringify(null);
  var bundleId = a.bundleIdentifier ? String(ObjC.unwrap(a.bundleIdentifier)) : '';
  var appName = a.localizedName ? String(ObjC.unwrap(a.localizedName)) : bundleId;
  return JSON.stringify({
    pid: pid,
    bundleId: bundleId,
    appName: appName
  });
}
`.trim();

/**
 * Parses `/usr/bin/lsappinfo info -only bundleid -only name -only pid <asn>` output.
 * Pure helper exported for direct unit testing.
 */
export function parseLsappinfoActiveApp(
  raw: string,
): { readonly pid: number; readonly bundleId: string; readonly appName: string } | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const pidMatch = /\bpid\s*=\s*(\d+)/.exec(trimmed);
  if (!pidMatch) {
    return null;
  }
  const pid = Number(pidMatch[1]);
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }

  const bundleMatch = /\bbundleID\s*=\s*"([^"]*)"/.exec(trimmed);
  const bundleId = bundleMatch?.[1]?.trim() ?? '';

  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? '';
  const nameMatch = /^\s*"((?:\\.|[^"\\])*)"\s+ASN:/.exec(firstLine);
  const unescapedName = nameMatch
    ? (nameMatch[1] ?? '').replace(/\\(["\\])/g, '$1').trim()
    : '';
  const appName = unescapedName.length > 0 ? unescapedName : bundleId;

  if (appName.length === 0 && bundleId.length === 0) {
    return null;
  }

  return { pid, bundleId, appName };
}

export type RunJxaFn = (script: string, args: readonly string[], timeoutMs: number) => Promise<string>;
export type RunLsappinfoFn = (args: readonly string[], timeoutMs: number) => Promise<string>;

export interface MacWindowControlOptions {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly checkAccessibility?: () => boolean;
  readonly runJxa?: RunJxaFn;
  readonly runLsappinfo?: RunLsappinfoFn;
  readonly now?: () => number;
}

async function defaultRunLsappinfo(args: readonly string[], timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(LSAPPINFO_PATH, [...args], {
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
  });
  return stdout.trim();
}

async function defaultRunJxa(
  script: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  const execArgs = ['-l', 'JavaScript', '-e', script];
  if (args.length > 0) {
    execArgs.push('--', ...args);
  }
  const { stdout } = await execFileAsync(OSASCRIPT_PATH, execArgs, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

function parseJsonSafe(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export interface MacWindowControlLike {
  listWindows(): Promise<MacWindowsListResult>;
  focusWindow(input: MacWindowFocusInput): Promise<MacWindowFocusResult>;
  getActiveApp?(): Promise<MacActiveApp | null>;
}

/**
 * macOS window listing, app activation, and layout control via NSWorkspace + System Events JXA.
 * - Lists all regular GUI apps (`activationPolicy === 0`) without requiring Accessibility permission.
 * - Queries window titles and applies window layouts ONLY when Accessibility is granted.
 * - Uses strict `execFile` argv arrays and 2s hard timeouts (zero shell interpolation).
 */
export class MacWindowControl implements MacWindowControlLike {
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly checkAccessibility: () => boolean;
  private readonly runJxa: RunJxaFn;
  private readonly runLsappinfo: RunLsappinfoFn;
  private readonly now: () => number;
  private cachedFrontAsn: string | null = null;
  private cachedFrontApp: {
    readonly pid: number;
    readonly bundleId: string;
    readonly appName: string;
  } | null = null;

  constructor(options?: MacWindowControlOptions) {
    this.platform = options?.platform ?? process.platform;
    this.timeoutMs = options?.timeoutMs ?? MAC_WINDOW_JXA_TIMEOUT_MS;
    this.checkAccessibility = options?.checkAccessibility ?? (() => false);
    this.runJxa = options?.runJxa ?? defaultRunJxa;
    this.runLsappinfo = options?.runLsappinfo ?? defaultRunLsappinfo;
    this.now = options?.now ?? (() => Date.now());
  }

  /**
   * Permission-free foreground app detection optimized for ~3-5ms steady-state polling:
   * 1. Queries `/usr/bin/lsappinfo front` and short-circuits via cached ASN when unchanged.
   * 2. On ASN transition, resolves `bundleID` / `name` / `pid` via `lsappinfo info`.
   * 3. Falls back cleanly to `FRONTMOST_APP_JXA_SCRIPT` if `lsappinfo` fails or returns unparseable output.
   */
  async getActiveApp(): Promise<MacActiveApp | null> {
    if (this.platform !== 'darwin') {
      return null;
    }

    const activeTimeout = Math.min(this.timeoutMs, MAC_ACTIVE_APP_TIMEOUT_MS);
    try {
      const asn = (await this.runLsappinfo(['front'], activeTimeout)).trim();
      if (LSAPPINFO_ASN_RE.test(asn)) {
        if (asn === this.cachedFrontAsn && this.cachedFrontApp !== null) {
          return {
            pid: this.cachedFrontApp.pid,
            bundleId: this.cachedFrontApp.bundleId,
            appName: this.cachedFrontApp.appName,
            windowTitle: '',
            updatedAt: this.now(),
          };
        }
        const rawInfo = await this.runLsappinfo(
          ['info', '-only', 'bundleid', '-only', 'name', '-only', 'pid', asn],
          activeTimeout,
        );
        const parsed = parseLsappinfoActiveApp(rawInfo);
        if (parsed !== null) {
          this.cachedFrontAsn = asn;
          this.cachedFrontApp = parsed;
          return {
            pid: parsed.pid,
            bundleId: parsed.bundleId,
            appName: parsed.appName,
            windowTitle: '',
            updatedAt: this.now(),
          };
        }
      }
    } catch {
      // Fall through to permission-free JXA NSWorkspace fallback
    }

    try {
      const rawJson = await this.runJxa(FRONTMOST_APP_JXA_SCRIPT, [], activeTimeout);
      const parsed = RawFrontmostAppSchema.safeParse(parseJsonSafe(rawJson));
      if (!parsed.success) {
        return null;
      }
      const { pid, bundleId, appName } = parsed.data;
      if (appName.length === 0 && bundleId.length === 0) {
        return null;
      }
      this.cachedFrontAsn = null;
      this.cachedFrontApp = null;
      return {
        pid,
        bundleId,
        appName: appName.length > 0 ? appName : bundleId,
        windowTitle: '',
        updatedAt: this.now(),
      };
    } catch {
      return null;
    }
  }

  async listWindows(): Promise<MacWindowsListResult> {
    if (this.platform !== 'darwin') {
      return { apps: [], accessibilityGranted: false };
    }

    let accessibilityGranted = false;
    try {
      accessibilityGranted = Boolean(this.checkAccessibility());
    } catch {
      accessibilityGranted = false;
    }

    let rawAppsJson: string;
    try {
      rawAppsJson = await this.runJxa(LIST_APPS_JXA_SCRIPT, [], this.timeoutMs);
    } catch {
      return { apps: [], accessibilityGranted };
    }

    const parsedApps = RawRunningAppsListSchema.safeParse(parseJsonSafe(rawAppsJson));
    if (!parsedApps.success) {
      return { apps: [], accessibilityGranted };
    }

    let titlesByPid: Record<string, string[]> = {};
    if (accessibilityGranted) {
      try {
        const rawTitlesJson = await this.runJxa(LIST_WINDOW_TITLES_JXA_SCRIPT, [], this.timeoutMs);
        const parsedTitles = RawWindowTitlesMapSchema.safeParse(parseJsonSafe(rawTitlesJson));
        if (parsedTitles.success) {
          titlesByPid = parsedTitles.data;
        } else {
          accessibilityGranted = false;
        }
      } catch {
        // System Events failed or timed out; honestly report accessibility unavailable
        accessibilityGranted = false;
      }
    }

    const sortedBaseApps = [...parsedApps.data].sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      if (a.isHidden !== b.isHidden) return a.isHidden ? 1 : -1;
      return a.appName.localeCompare(b.appName);
    });

    const items: MacWindowAppItem[] = [];
    for (const app of sortedBaseApps) {
      const titles = titlesByPid[String(app.pid)];
      if (titles && titles.length > 0) {
        for (let i = 0; i < titles.length; i += 1) {
          const title = titles[i] ?? '';
          items.push({
            pid: app.pid,
            bundleId: app.bundleId,
            appName: app.appName,
            windowTitle: title,
            isActive: app.isActive && i === 0,
            isHidden: app.isHidden,
          });
        }
      } else {
        items.push({
          pid: app.pid,
          bundleId: app.bundleId,
          appName: app.appName,
          windowTitle: '',
          isActive: app.isActive,
          isHidden: app.isHidden,
        });
      }
    }

    return {
      apps: items,
      accessibilityGranted,
    };
  }

  async focusWindow(input: MacWindowFocusInput): Promise<MacWindowFocusResult> {
    if (this.platform !== 'darwin') {
      return {
        ok: false,
        focused: false,
        layoutApplied: false,
        accessibilityRequired: false,
        message: '窗口速切仅支持 macOS',
      };
    }

    const layout: MacWindowLayout = input.layout ?? 'none';
    const wantWindowTitle = input.windowTitle?.trim() ?? '';

    let accessibilityGranted = false;
    try {
      accessibilityGranted = Boolean(this.checkAccessibility());
    } catch {
      accessibilityGranted = false;
    }

    // Step 1: Always attempt permission-free NSWorkspace activation first
    let focusResp: z.infer<typeof RawFocusAppResponseSchema> | null = null;
    try {
      const rawFocus = await this.runJxa(
        FOCUS_APP_JXA_SCRIPT,
        [String(input.pid ?? 0), input.bundleId ?? '', input.appName ?? ''],
        this.timeoutMs,
      );
      const parsed = RawFocusAppResponseSchema.safeParse(parseJsonSafe(rawFocus));
      if (parsed.success) {
        focusResp = parsed.data;
      }
    } catch (err: unknown) {
      return {
        ok: false,
        focused: false,
        layoutApplied: false,
        accessibilityRequired: false,
        message: err instanceof Error ? `切换窗口失败: ${err.message}` : '切换窗口失败',
      };
    }

    if (!focusResp || !focusResp.focused) {
      return {
        ok: false,
        focused: false,
        layoutApplied: false,
        accessibilityRequired: false,
        message: '未找到目标运行中应用或无法激活',
      };
    }

    // Step 2: Check whether Accessibility-gated window raise or layout was requested
    const needsAccessibility = layout !== 'none' || wantWindowTitle.length > 0;
    if (!needsAccessibility) {
      return {
        ok: true,
        focused: true,
        layoutApplied: false,
        accessibilityRequired: false,
      };
    }

    if (!accessibilityGranted) {
      // Focus succeeded via NSWorkspace, but layout/specific window raise requires Accessibility
      return {
        ok: true,
        focused: true,
        layoutApplied: false,
        accessibilityRequired: true,
      };
    }

    const resolvedPid = focusResp.pid ?? input.pid ?? 0;
    if (resolvedPid <= 0) {
      return {
        ok: true,
        focused: true,
        layoutApplied: false,
        accessibilityRequired: false,
      };
    }

    try {
      const rawLayout = await this.runJxa(
        APPLY_WINDOW_LAYOUT_JXA_SCRIPT,
        [String(resolvedPid), wantWindowTitle, layout],
        this.timeoutMs,
      );
      const parsedLayout = RawLayoutResponseSchema.safeParse(parseJsonSafe(rawLayout));
      if (parsedLayout.success) {
        return {
          ok: true,
          focused: true,
          layoutApplied: parsedLayout.data.layoutApplied,
          accessibilityRequired: parsedLayout.data.accessibilityRequired,
        };
      }
    } catch {
      return {
        ok: true,
        focused: true,
        layoutApplied: false,
        accessibilityRequired: layout !== 'none',
      };
    }

    return {
      ok: true,
      focused: true,
      layoutApplied: false,
      accessibilityRequired: false,
    };
  }
}
