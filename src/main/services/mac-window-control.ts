import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  MacActiveApp,
  MacDisplayInfo,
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
const ACTIVE_APP_DISPLAY_REFRESH_MS = 3500;
const LSAPPINFO_ASN_RE = /^ASN:0x[0-9a-fA-F]+(?:-0x[0-9a-fA-F]+)?:?$/;

const RawDisplayInfoSchema = z.object({
  index: z.number().int().nonnegative(),
  displayId: z.number().int().nonnegative().optional(),
  isPrimary: z.boolean(),
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
  scale: z.number().positive().default(1),
});

const RawFrontmostAppSchema = z.object({
  pid: z.number().int().positive(),
  bundleId: z.string().default(''),
  appName: z.string().default(''),
  displayIndex: z.number().int().nonnegative().optional(),
  displayId: z.number().int().nonnegative().optional(),
  displayOriginX: z.number().optional(),
  displayOriginY: z.number().optional(),
  displayCount: z.number().int().positive().optional(),
});

const RawAppDisplayLocationSchema = z.object({
  displayIndex: z.number().int().nonnegative().optional(),
  displayId: z.number().int().nonnegative().optional(),
  displayOriginX: z.number().optional(),
  displayOriginY: z.number().optional(),
  displayCount: z.number().int().positive().optional(),
});

const RawRunningAppSchema = z.object({
  pid: z.number().int().positive(),
  bundleId: z.string(),
  appName: z.string(),
  isActive: z.boolean(),
  isHidden: z.boolean(),
  displayIndex: z.number().int().nonnegative().optional(),
  displayOriginX: z.number().optional(),
  displayOriginY: z.number().optional(),
});

const RawRunningAppsListSchema = z.array(RawRunningAppSchema);

const RawRunningAppsEnvelopeSchema = z.object({
  apps: RawRunningAppsListSchema,
  displays: z.array(RawDisplayInfoSchema).optional(),
});

const RawWindowTitleEntrySchema = z.union([
  z.string(),
  z.object({
    title: z.string(),
    displayIndex: z.number().int().nonnegative().optional(),
    displayOriginX: z.number().optional(),
    displayOriginY: z.number().optional(),
  }),
]);

const RawWindowTitlesMapSchema = z.record(z.string(), z.array(RawWindowTitleEntrySchema));

const RawFocusAppResponseSchema = z.object({
  focused: z.boolean(),
  pid: z.number().int().positive().optional(),
  bundleId: z.string().optional(),
  appName: z.string().optional(),
  displayIndex: z.number().int().nonnegative().optional(),
  displayId: z.number().int().nonnegative().optional(),
  displayOriginX: z.number().optional(),
  displayOriginY: z.number().optional(),
});

const RawLayoutResponseSchema = z.object({
  layoutApplied: z.boolean(),
  movedToDisplay: z.boolean().optional(),
  accessibilityRequired: z.boolean().default(false),
  displayIndex: z.number().int().nonnegative().optional(),
  displayOriginX: z.number().optional(),
  displayOriginY: z.number().optional(),
});

/**
 * Shared JXA snippet collecting macOS active displays in CoreGraphics top-left coordinates
 * (matching RustDesk's `CGDisplayBounds` origin and `NSScreen.screens` order) plus a
 * window-rect-to-display matcher using largest intersection area with center-distance fallback.
 */
const JXA_DISPLAY_HELPERS = `
function collectDisplays() {
  var screens = $.NSScreen.screens;
  if (!screens || Number(screens.count) <= 0) return [];
  var primary = screens.objectAtIndex(0);
  var primaryH = Number(primary.frame.size.height);
  var out = [];
  var count = Number(screens.count);
  for (var i = 0; i < count; i++) {
    var s = screens.objectAtIndex(i);
    var f = s.frame;
    var vf = s.visibleFrame;
    var desc = s.deviceDescription;
    var numObj = desc ? desc.objectForKey($('NSScreenNumber')) : null;
    var displayId = numObj ? Number(ObjC.unwrap(numObj)) : 0;
    var cgX = Number(f.origin.x);
    var cgY = primaryH - (Number(f.origin.y) + Number(f.size.height));
    var cgW = Number(f.size.width);
    var cgH = Number(f.size.height);
    var visX = Number(vf.origin.x);
    var visY = primaryH - (Number(vf.origin.y) + Number(vf.size.height));
    var visW = Number(vf.size.width);
    var visH = Number(vf.size.height);
    out.push({
      index: i,
      displayId: displayId > 0 ? displayId : undefined,
      isPrimary: i === 0,
      x: Math.round(cgX),
      y: Math.round(cgY),
      width: Math.round(cgW),
      height: Math.round(cgH),
      scale: Number(s.backingScaleFactor) || 1,
      visX: Math.round(visX),
      visY: Math.round(visY),
      visW: Math.round(visW),
      visH: Math.round(visH)
    });
  }
  return out;
}

function matchDisplayForRect(displays, rx, ry, rw, rh) {
  if (!displays || displays.length === 0) return null;
  var best = null;
  var bestArea = 0;
  for (var i = 0; i < displays.length; i++) {
    var d = displays[i];
    var ix1 = Math.max(rx, d.x);
    var iy1 = Math.max(ry, d.y);
    var ix2 = Math.min(rx + rw, d.x + d.width);
    var iy2 = Math.min(ry + rh, d.y + d.height);
    var area = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
    if (area > bestArea) {
      bestArea = area;
      best = d;
    }
  }
  if (best) return best;
  var cx = rx + rw / 2;
  var cy = ry + rh / 2;
  var nearest = displays[0];
  var bestDist = Infinity;
  for (var j = 0; j < displays.length; j++) {
    var dj = displays[j];
    var dcx = dj.x + dj.width / 2;
    var dcy = dj.y + dj.height / 2;
    var dist = (cx - dcx) * (cx - dcx) + (cy - dcy) * (cy - dcy);
    if (dist < bestDist) {
      bestDist = dist;
      nearest = dj;
    }
  }
  return nearest;
}

function findPrimaryWindowDisplaysByPid(displays) {
  var map = {};
  if (!displays || displays.length === 0) return map;
  try {
    var cfArr = $.CGWindowListCopyWindowInfo(1 | 16, 0);
    var nsArr = ObjC.castRefToObject(cfArr);
    var count = nsArr ? Number(nsArr.count) : 0;
    for (var i = 0; i < count; i++) {
      var d = ObjC.deepUnwrap(nsArr.objectAtIndex(i));
      if (!d) continue;
      if (Number(d.kCGWindowLayer) !== 0) continue;
      if (d.kCGWindowAlpha !== undefined && Number(d.kCGWindowAlpha) <= 0) continue;
      var pid = Number(d.kCGWindowOwnerPID) || 0;
      if (pid <= 0 || map[String(pid)]) continue;
      var b = d.kCGWindowBounds;
      if (!b || !b.Width || !b.Height || Number(b.Width) < 50 || Number(b.Height) < 50) continue;
      var matched = matchDisplayForRect(
        displays,
        Number(b.X) || 0,
        Number(b.Y) || 0,
        Number(b.Width),
        Number(b.Height)
      );
      if (matched) {
        map[String(pid)] = matched;
      }
    }
  } catch (e) {}
  return map;
}
`.trim();

/**
 * Permission-free JXA script listing all regular GUI macOS apps (`activationPolicy === 0`)
 * via NSWorkspace, enriched with active display geometry and each app's frontmost window
 * display via CoreGraphics (`CGWindowListCopyWindowInfo`). Static constant: zero interpolation.
 */
export const LIST_APPS_JXA_SCRIPT = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
${JXA_DISPLAY_HELPERS}
function run() {
  var displays = collectDisplays();
  var displayByPid = findPrimaryWindowDisplaysByPid(displays);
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
    var loc = displayByPid[String(pid)] || null;
    var entry = {
      pid: pid,
      bundleId: bundleId,
      appName: appName,
      isActive: Boolean(a.active),
      isHidden: Boolean(a.hidden)
    };
    if (loc) {
      entry.displayIndex = loc.index;
      entry.displayOriginX = loc.x;
      entry.displayOriginY = loc.y;
    }
    out.push(entry);
  }
  var cleanDisplays = [];
  for (var j = 0; j < displays.length; j++) {
    var dj = displays[j];
    cleanDisplays.push({
      index: dj.index,
      displayId: dj.displayId,
      isPrimary: dj.isPrimary,
      x: dj.x,
      y: dj.y,
      width: dj.width,
      height: dj.height,
      scale: dj.scale
    });
  }
  return JSON.stringify({ apps: out, displays: cleanDisplays });
}
`.trim();

/**
 * Accessibility-gated JXA script fetching open window titles AND per-window display placement
 * grouped by PID via System Events. Executed ONLY when macOS Accessibility permission is granted.
 */
export const LIST_WINDOW_TITLES_JXA_SCRIPT = `
ObjC.import('AppKit');
${JXA_DISPLAY_HELPERS}
function run() {
  var displays = collectDisplays();
  var se = Application('System Events');
  var procs = se.applicationProcesses.whose({ backgroundOnly: false })();
  var byPid = {};
  for (var i = 0; i < procs.length; i++) {
    var proc = procs[i];
    try {
      var pid = Number(proc.unixId());
      if (!pid || pid <= 0) continue;
      var wins = proc.windows();
      var entries = [];
      var limit = Math.min(wins.length, ${MAX_WINDOWS_PER_APP});
      for (var j = 0; j < limit; j++) {
        try {
          var w = wins[j];
          var name = String(w.name() || '').trim();
          if (name.length === 0) continue;
          var item = { title: name };
          try {
            var pos = w.position();
            var sz = w.size();
            if (pos && sz && pos.length >= 2 && sz.length >= 2 && Number(sz[0]) > 0 && Number(sz[1]) > 0) {
              var matched = matchDisplayForRect(
                displays,
                Number(pos[0]),
                Number(pos[1]),
                Number(sz[0]),
                Number(sz[1])
              );
              if (matched) {
                item.displayIndex = matched.index;
                item.displayOriginX = matched.x;
                item.displayOriginY = matched.y;
              }
            }
          } catch (e) {}
          entries.push(item);
        } catch (e) {}
      }
      if (entries.length > 0) {
        byPid[String(pid)] = entries;
      }
    } catch (e) {}
  }
  return JSON.stringify(byPid);
}
`.trim();

/**
 * Permission-free JXA script resolving which macOS display hosts a given PID's topmost
 * on-screen window (via `CGWindowListCopyWindowInfo` + `NSScreen.screens`).
 * Arguments are passed strictly via argv: [pidStr].
 */
export const LOCATE_APP_DISPLAY_JXA_SCRIPT = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
${JXA_DISPLAY_HELPERS}
function run(argv) {
  var wantPid = Number(argv[0] || 0);
  var displays = collectDisplays();
  var out = { displayCount: displays.length || 1 };
  if (wantPid > 0 && displays.length > 0) {
    var byPid = findPrimaryWindowDisplaysByPid(displays);
    var loc = byPid[String(wantPid)] || null;
    if (loc) {
      out.displayIndex = loc.index;
      if (loc.displayId) out.displayId = loc.displayId;
      out.displayOriginX = loc.x;
      out.displayOriginY = loc.y;
    }
  }
  return JSON.stringify(out);
}
`.trim();

/**
 * Permission-free JXA script activating/unhiding a target GUI app by PID, bundleId, or appName,
 * and reporting the display where its topmost window resides.
 * Arguments are passed strictly via argv: [pidStr, bundleId, appName].
 */
export const FOCUS_APP_JXA_SCRIPT = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
${JXA_DISPLAY_HELPERS}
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
  var resolvedPid = Number(target.processIdentifier);
  var resp = {
    focused: ok,
    pid: resolvedPid,
    bundleId: target.bundleIdentifier ? String(ObjC.unwrap(target.bundleIdentifier)) : '',
    appName: target.localizedName ? String(ObjC.unwrap(target.localizedName)) : ''
  };
  if (ok && resolvedPid > 0) {
    var displays = collectDisplays();
    var byPid = findPrimaryWindowDisplaysByPid(displays);
    var loc = byPid[String(resolvedPid)] || null;
    if (loc) {
      resp.displayIndex = loc.index;
      if (loc.displayId) resp.displayId = loc.displayId;
      resp.displayOriginX = loc.x;
      resp.displayOriginY = loc.y;
    }
  }
  return JSON.stringify(resp);
}
`.trim();

/**
 * Accessibility-gated JXA script raising a specific window (if windowTitle provided),
 * optionally moving it to a requested display (`targetDisplayIndex`), and/or applying
 * 'mobile-compact' or 'maximize' geometry via System Events.
 * Arguments are passed strictly via argv: [pidStr, windowTitle, layout, targetDisplayIndexStr?].
 */
export const APPLY_WINDOW_LAYOUT_JXA_SCRIPT = `
ObjC.import('AppKit');
${JXA_DISPLAY_HELPERS}
function run(argv) {
  var wantPid = Number(argv[0] || 0);
  var wantTitle = String(argv[1] || '').trim();
  var layout = String(argv[2] || 'none').trim();
  var targetDispRaw = argv.length > 3 ? String(argv[3] || '').trim() : '';
  var hasTargetDisplay = targetDispRaw.length > 0 && /^\\d+$/.test(targetDispRaw);
  var wantTargetDispIdx = hasTargetDisplay ? Number(targetDispRaw) : -1;
  if (!wantPid || wantPid <= 0) {
    return JSON.stringify({ layoutApplied: false, movedToDisplay: false, accessibilityRequired: false });
  }
  try {
    var se = Application('System Events');
    var matched = se.applicationProcesses.whose({ unixId: wantPid })();
    if (!matched || matched.length === 0) {
      return JSON.stringify({ layoutApplied: false, movedToDisplay: false, accessibilityRequired: false });
    }
    var proc = matched[0];
    var wins = proc.windows();
    if (!wins || wins.length === 0) {
      return JSON.stringify({ layoutApplied: false, movedToDisplay: false, accessibilityRequired: false });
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

    var displays = collectDisplays();
    var currentPos = null;
    var currentSize = null;
    try {
      currentPos = win.position();
      currentSize = win.size();
    } catch (e) {}

    var currentDisplay = null;
    if (currentPos && currentSize && currentPos.length >= 2 && currentSize.length >= 2) {
      currentDisplay = matchDisplayForRect(
        displays,
        Number(currentPos[0]),
        Number(currentPos[1]),
        Math.max(1, Number(currentSize[0])),
        Math.max(1, Number(currentSize[1]))
      );
    }

    if (layout === 'none' && !hasTargetDisplay) {
      var noOpResp = { layoutApplied: false, movedToDisplay: false, accessibilityRequired: false };
      if (currentDisplay) {
        noOpResp.displayIndex = currentDisplay.index;
        noOpResp.displayOriginX = currentDisplay.x;
        noOpResp.displayOriginY = currentDisplay.y;
      }
      return JSON.stringify(noOpResp);
    }

    var chosen = null;
    if (hasTargetDisplay) {
      if (wantTargetDispIdx >= 0 && wantTargetDispIdx < displays.length) {
        chosen = displays[wantTargetDispIdx];
      } else {
        return JSON.stringify({ layoutApplied: false, movedToDisplay: false, accessibilityRequired: false });
      }
    } else {
      chosen = currentDisplay || (displays.length > 0 ? displays[0] : null);
    }
    if (!chosen) {
      return JSON.stringify({ layoutApplied: false, movedToDisplay: false, accessibilityRequired: false });
    }

    var visX = chosen.visX;
    var visY = chosen.visY;
    var visW = chosen.visW;
    var visH = chosen.visH;

    var curW = currentSize && currentSize.length >= 2 ? Math.max(200, Number(currentSize[0])) : Math.round(visW * 0.8);
    var curH = currentSize && currentSize.length >= 2 ? Math.max(160, Number(currentSize[1])) : Math.round(visH * 0.8);

    var targetW = Math.round(visW);
    var targetH = Math.round(visH);
    var targetX = Math.round(visX);
    var targetY = Math.round(visY);

    if (layout === 'mobile-compact') {
      targetW = Math.round(Math.min(Math.max(visW * 0.62, 720), 1100, visW));
      targetH = Math.round(Math.min(Math.max(visH * 0.78, 560), 900, visH));
      targetX = Math.round(visX + (visW - targetW) / 2);
      targetY = Math.round(visY + (visH - targetH) / 2);
    } else if (layout === 'none' && hasTargetDisplay) {
      targetW = Math.round(Math.min(curW, visW));
      targetH = Math.round(Math.min(curH, visH));
      targetX = Math.round(visX + Math.max(0, (visW - targetW) / 2));
      targetY = Math.round(visY + Math.max(0, (visH - targetH) / 2));
    }

    if (targetW < curW || targetH < curH) {
      win.size = [targetW, targetH];
    }
    win.position = [targetX, targetY];
    win.size = [targetW, targetH];
    return JSON.stringify({
      layoutApplied: layout !== 'none',
      movedToDisplay: hasTargetDisplay,
      accessibilityRequired: false,
      displayIndex: chosen.index,
      displayOriginX: chosen.x,
      displayOriginY: chosen.y
    });
  } catch (e) {
    var msg = String(e || '');
    var isAccessErr = msg.indexOf('-1719') >= 0 || msg.indexOf('-25211') >= 0 || msg.indexOf('assistive') >= 0;
    return JSON.stringify({ layoutApplied: false, movedToDisplay: false, accessibilityRequired: isAccessErr });
  }
}
`.trim();

/**
 * Permission-free JXA fallback querying the current frontmost macOS GUI app + display location.
 */
export const FRONTMOST_APP_JXA_SCRIPT = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
${JXA_DISPLAY_HELPERS}
function run() {
  var ws = $.NSWorkspace.sharedWorkspace;
  var a = ws.frontmostApplication;
  if (!a) return JSON.stringify(null);
  var pid = Number(a.processIdentifier) || 0;
  if (pid <= 0) return JSON.stringify(null);
  var bundleId = a.bundleIdentifier ? String(ObjC.unwrap(a.bundleIdentifier)) : '';
  var appName = a.localizedName ? String(ObjC.unwrap(a.localizedName)) : bundleId;
  var displays = collectDisplays();
  var byPid = findPrimaryWindowDisplaysByPid(displays);
  var loc = byPid[String(pid)] || null;
  var out = {
    pid: pid,
    bundleId: bundleId,
    appName: appName,
    displayCount: displays.length || 1
  };
  if (loc) {
    out.displayIndex = loc.index;
    if (loc.displayId) out.displayId = loc.displayId;
    out.displayOriginX = loc.x;
    out.displayOriginY = loc.y;
  }
  return JSON.stringify(out);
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
  invalidateActiveAppCache?(): void;
}

interface CachedAppDisplayMeta {
  readonly displayIndex?: number;
  readonly displayId?: number;
  readonly displayOriginX?: number;
  readonly displayOriginY?: number;
  readonly displayCount?: number;
  readonly fetchedAt: number;
}

/**
 * macOS window listing, app activation, and layout control via NSWorkspace + CoreGraphics + System Events JXA.
 * - Lists all regular GUI apps (`activationPolicy === 0`) and their display placement without requiring Accessibility permission.
 * - Queries window titles and applies window layouts / cross-display moves ONLY when Accessibility is granted.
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
  private cachedFrontDisplay: CachedAppDisplayMeta | null = null;
  private cachedFrontDisplayCheckedAt = 0;

  constructor(options?: MacWindowControlOptions) {
    this.platform = options?.platform ?? process.platform;
    this.timeoutMs = options?.timeoutMs ?? MAC_WINDOW_JXA_TIMEOUT_MS;
    this.checkAccessibility = options?.checkAccessibility ?? (() => false);
    this.runJxa = options?.runJxa ?? defaultRunJxa;
    this.runLsappinfo = options?.runLsappinfo ?? defaultRunLsappinfo;
    this.now = options?.now ?? (() => Date.now());
  }

  invalidateActiveAppCache(): void {
    this.cachedFrontDisplay = null;
    this.cachedFrontDisplayCheckedAt = 0;
  }

  private async locateAppDisplay(
    pid: number,
    timeoutMs: number,
    checkedAt: number,
  ): Promise<CachedAppDisplayMeta | null> {
    if (pid <= 0) return null;
    try {
      const raw = await this.runJxa(LOCATE_APP_DISPLAY_JXA_SCRIPT, [String(pid)], timeoutMs);
      const parsed = RawAppDisplayLocationSchema.safeParse(parseJsonSafe(raw));
      if (!parsed.success) return null;
      return {
        ...(parsed.data.displayIndex !== undefined ? { displayIndex: parsed.data.displayIndex } : {}),
        ...(parsed.data.displayId !== undefined ? { displayId: parsed.data.displayId } : {}),
        ...(parsed.data.displayOriginX !== undefined
          ? { displayOriginX: parsed.data.displayOriginX }
          : {}),
        ...(parsed.data.displayOriginY !== undefined
          ? { displayOriginY: parsed.data.displayOriginY }
          : {}),
        ...(parsed.data.displayCount !== undefined ? { displayCount: parsed.data.displayCount } : {}),
        fetchedAt: checkedAt,
      };
    } catch {
      return null;
    }
  }

  private buildActiveAppWithDisplay(
    base: { readonly pid: number; readonly bundleId: string; readonly appName: string },
    displayMeta: CachedAppDisplayMeta | null,
    updatedAt: number,
  ): MacActiveApp {
    return {
      pid: base.pid,
      bundleId: base.bundleId,
      appName: base.appName,
      windowTitle: '',
      updatedAt,
      ...(displayMeta?.displayIndex !== undefined ? { displayIndex: displayMeta.displayIndex } : {}),
      ...(displayMeta?.displayId !== undefined ? { displayId: displayMeta.displayId } : {}),
      ...(displayMeta?.displayOriginX !== undefined
        ? { displayOriginX: displayMeta.displayOriginX }
        : {}),
      ...(displayMeta?.displayOriginY !== undefined
        ? { displayOriginY: displayMeta.displayOriginY }
        : {}),
      ...(displayMeta?.displayCount !== undefined ? { displayCount: displayMeta.displayCount } : {}),
    };
  }

  /**
   * Permission-free foreground app detection optimized for ~3-5ms steady-state polling:
   * 1. Queries `/usr/bin/lsappinfo front` and short-circuits via cached ASN when unchanged.
   * 2. On ASN transition (or periodic multi-display refresh), resolves `bundleID`/`name`/`pid`
   *    plus active window display coordinates via permission-free CoreGraphics JXA.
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
          const nowMs = this.now();
          const shouldRefreshMultiDisplay =
            this.cachedFrontDisplayCheckedAt === 0 ||
            ((this.cachedFrontDisplay?.displayCount ?? 1) > 1 &&
              nowMs - this.cachedFrontDisplayCheckedAt >= ACTIVE_APP_DISPLAY_REFRESH_MS);
          if (shouldRefreshMultiDisplay) {
            this.cachedFrontDisplayCheckedAt = nowMs;
            const loc = await this.locateAppDisplay(
              this.cachedFrontApp.pid,
              activeTimeout,
              nowMs,
            );
            if (loc !== null) {
              this.cachedFrontDisplay = loc;
            }
          }
          return this.buildActiveAppWithDisplay(
            this.cachedFrontApp,
            this.cachedFrontDisplay,
            nowMs,
          );
        }
        const rawInfo = await this.runLsappinfo(
          ['info', '-only', 'bundleid', '-only', 'name', '-only', 'pid', asn],
          activeTimeout,
        );
        const parsed = parseLsappinfoActiveApp(rawInfo);
        if (parsed !== null) {
          const nowMs = this.now();
          this.cachedFrontAsn = asn;
          this.cachedFrontApp = parsed;
          this.cachedFrontDisplayCheckedAt = nowMs;
          const loc = await this.locateAppDisplay(parsed.pid, activeTimeout, nowMs);
          this.cachedFrontDisplay = loc;
          return this.buildActiveAppWithDisplay(parsed, loc, nowMs);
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
      this.cachedFrontDisplay = null;
      return {
        pid,
        bundleId,
        appName: appName.length > 0 ? appName : bundleId,
        windowTitle: '',
        updatedAt: this.now(),
        ...(parsed.data.displayIndex !== undefined ? { displayIndex: parsed.data.displayIndex } : {}),
        ...(parsed.data.displayId !== undefined ? { displayId: parsed.data.displayId } : {}),
        ...(parsed.data.displayOriginX !== undefined
          ? { displayOriginX: parsed.data.displayOriginX }
          : {}),
        ...(parsed.data.displayOriginY !== undefined
          ? { displayOriginY: parsed.data.displayOriginY }
          : {}),
        ...(parsed.data.displayCount !== undefined ? { displayCount: parsed.data.displayCount } : {}),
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

    const parsedJson = parseJsonSafe(rawAppsJson);
    let rawApps: z.infer<typeof RawRunningAppsListSchema>;
    let displays: MacDisplayInfo[] | undefined;
    const envelopeParsed = RawRunningAppsEnvelopeSchema.safeParse(parsedJson);
    if (envelopeParsed.success) {
      rawApps = envelopeParsed.data.apps;
      displays = envelopeParsed.data.displays;
    } else {
      const legacyParsed = RawRunningAppsListSchema.safeParse(parsedJson);
      if (!legacyParsed.success) {
        return { apps: [], accessibilityGranted };
      }
      rawApps = legacyParsed.data;
    }

    let titlesByPid: Record<string, Array<z.infer<typeof RawWindowTitleEntrySchema>>> = {};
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

    const sortedBaseApps = [...rawApps].sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      if (a.isHidden !== b.isHidden) return a.isHidden ? 1 : -1;
      return a.appName.localeCompare(b.appName);
    });

    const items: MacWindowAppItem[] = [];
    for (const app of sortedBaseApps) {
      const entries = titlesByPid[String(app.pid)];
      if (entries && entries.length > 0) {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (!entry) continue;
          const title = typeof entry === 'string' ? entry : entry.title;
          const displayIndex =
            typeof entry === 'string'
              ? app.displayIndex
              : (entry.displayIndex ?? app.displayIndex);
          const displayOriginX =
            typeof entry === 'string'
              ? app.displayOriginX
              : (entry.displayOriginX ?? app.displayOriginX);
          const displayOriginY =
            typeof entry === 'string'
              ? app.displayOriginY
              : (entry.displayOriginY ?? app.displayOriginY);
          items.push({
            pid: app.pid,
            bundleId: app.bundleId,
            appName: app.appName,
            windowTitle: title,
            isActive: app.isActive && i === 0,
            isHidden: app.isHidden,
            ...(displayIndex !== undefined ? { displayIndex } : {}),
            ...(displayOriginX !== undefined ? { displayOriginX } : {}),
            ...(displayOriginY !== undefined ? { displayOriginY } : {}),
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
          ...(app.displayIndex !== undefined ? { displayIndex: app.displayIndex } : {}),
          ...(app.displayOriginX !== undefined ? { displayOriginX: app.displayOriginX } : {}),
          ...(app.displayOriginY !== undefined ? { displayOriginY: app.displayOriginY } : {}),
        });
      }
    }

    return {
      apps: items,
      ...(displays !== undefined ? { displays } : {}),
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
    const hasTargetDisplay =
      typeof input.targetDisplayIndex === 'number' &&
      Number.isInteger(input.targetDisplayIndex) &&
      input.targetDisplayIndex >= 0;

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

    this.invalidateActiveAppCache();

    const baseDisplayFields = {
      ...(focusResp.displayIndex !== undefined ? { displayIndex: focusResp.displayIndex } : {}),
      ...(focusResp.displayOriginX !== undefined
        ? { displayOriginX: focusResp.displayOriginX }
        : {}),
      ...(focusResp.displayOriginY !== undefined
        ? { displayOriginY: focusResp.displayOriginY }
        : {}),
    };

    // Step 2: Check whether Accessibility-gated window raise, display move, or layout was requested
    const needsAccessibility = layout !== 'none' || wantWindowTitle.length > 0 || hasTargetDisplay;
    if (!needsAccessibility) {
      return {
        ok: true,
        focused: true,
        layoutApplied: false,
        accessibilityRequired: false,
        ...baseDisplayFields,
      };
    }

    if (!accessibilityGranted) {
      // Focus succeeded via NSWorkspace, but layout/move/specific window raise requires Accessibility
      return {
        ok: true,
        focused: true,
        layoutApplied: false,
        ...(hasTargetDisplay ? { movedToDisplay: false } : {}),
        accessibilityRequired: true,
        ...baseDisplayFields,
      };
    }

    const resolvedPid = focusResp.pid ?? input.pid ?? 0;
    if (resolvedPid <= 0) {
      return {
        ok: true,
        focused: true,
        layoutApplied: false,
        accessibilityRequired: false,
        ...baseDisplayFields,
      };
    }

    try {
      const layoutArgs = hasTargetDisplay
        ? [String(resolvedPid), wantWindowTitle, layout, String(input.targetDisplayIndex)]
        : [String(resolvedPid), wantWindowTitle, layout];
      const rawLayout = await this.runJxa(
        APPLY_WINDOW_LAYOUT_JXA_SCRIPT,
        layoutArgs,
        this.timeoutMs,
      );
      const parsedLayout = RawLayoutResponseSchema.safeParse(parseJsonSafe(rawLayout));
      if (parsedLayout.success) {
        const finalDisplayFields = {
          ...(parsedLayout.data.displayIndex !== undefined
            ? { displayIndex: parsedLayout.data.displayIndex }
            : focusResp.displayIndex !== undefined
              ? { displayIndex: focusResp.displayIndex }
              : {}),
          ...(parsedLayout.data.displayOriginX !== undefined
            ? { displayOriginX: parsedLayout.data.displayOriginX }
            : focusResp.displayOriginX !== undefined
              ? { displayOriginX: focusResp.displayOriginX }
              : {}),
          ...(parsedLayout.data.displayOriginY !== undefined
            ? { displayOriginY: parsedLayout.data.displayOriginY }
            : focusResp.displayOriginY !== undefined
              ? { displayOriginY: focusResp.displayOriginY }
              : {}),
        };
        return {
          ok: true,
          focused: true,
          layoutApplied: parsedLayout.data.layoutApplied,
          ...(hasTargetDisplay
            ? { movedToDisplay: parsedLayout.data.movedToDisplay ?? false }
            : {}),
          accessibilityRequired: parsedLayout.data.accessibilityRequired,
          ...finalDisplayFields,
        };
      }
    } catch {
      return {
        ok: true,
        focused: true,
        layoutApplied: false,
        ...(hasTargetDisplay ? { movedToDisplay: false } : {}),
        accessibilityRequired: layout !== 'none' || hasTargetDisplay,
        ...baseDisplayFields,
      };
    }

    return {
      ok: true,
      focused: true,
      layoutApplied: false,
      accessibilityRequired: false,
      ...baseDisplayFields,
    };
  }
}
