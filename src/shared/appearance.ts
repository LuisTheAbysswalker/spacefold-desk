import { z } from 'zod';

// ---------------------------------------------------------------------------
// Theme, Palette & Typography Schemas (shared between Main, Preload & Renderer)
// ---------------------------------------------------------------------------

export const ThemeModeSchema = z.enum(['dark', 'light', 'system']);
export type ThemeMode = z.infer<typeof ThemeModeSchema>;

export const DarkThemePresetSchema = z.enum([
  'catppuccin',
  'catppuccin-mocha',
  'tokyo-night',
  'nord',
  'obsidian',
  'custom',
]);
export type DarkThemePreset = z.infer<typeof DarkThemePresetSchema>;

export const UiFontFamilySchema = z.enum(['system', 'pingfang', 'rounded', 'mono']);
export type UiFontFamily = z.infer<typeof UiFontFamilySchema>;

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

export const HexColorSchema = z
  .string()
  .trim()
  .regex(HEX_COLOR_RE, '请输入 6 位十六进制颜色，例如 #24273A')
  .transform((value) => value.toUpperCase());

export const MIN_UI_ZOOM_FACTOR = 0.9;
export const MAX_UI_ZOOM_FACTOR = 1.3;
export const DEFAULT_UI_ZOOM_FACTOR = 1.08;
export const DEFAULT_SSH_FONT_SIZE = 13;

export const UiZoomFactorSchema = z
  .number()
  .finite()
  .min(MIN_UI_ZOOM_FACTOR)
  .max(MAX_UI_ZOOM_FACTOR)
  .transform((value) => Math.round(value * 100) / 100);

export const DEFAULT_DARK_PRESET: DarkThemePreset = 'catppuccin';
export const DEFAULT_DARK_BG_COLOR = '#24273A';
export const DEFAULT_DARK_FG_COLOR = '#F0F4FF';
export const DEFAULT_UI_FONT_FAMILY: UiFontFamily = 'system';

export interface AppearancePreferences {
  readonly darkPreset: DarkThemePreset;
  readonly darkBgColor: string;
  readonly darkFgColor: string;
  readonly uiFontFamily: UiFontFamily;
  readonly uiZoomFactor: number;
}

export const DEFAULT_APPEARANCE_PREFERENCES: AppearancePreferences = {
  darkPreset: DEFAULT_DARK_PRESET,
  darkBgColor: DEFAULT_DARK_BG_COLOR,
  darkFgColor: DEFAULT_DARK_FG_COLOR,
  uiFontFamily: DEFAULT_UI_FONT_FAMILY,
  uiZoomFactor: DEFAULT_UI_ZOOM_FACTOR,
};

export const UiAppearancePatchSchema = z.object({
  darkPreset: DarkThemePresetSchema.optional(),
  darkBgColor: HexColorSchema.optional(),
  darkFgColor: HexColorSchema.optional(),
  uiFontFamily: UiFontFamilySchema.optional(),
  uiZoomFactor: UiZoomFactorSchema.optional(),
});
export type UiAppearancePatch = z.infer<typeof UiAppearancePatchSchema>;

export interface DarkThemePresetSpec {
  readonly id: Exclude<DarkThemePreset, 'custom'>;
  readonly label: string;
  readonly bg: string;
  readonly fg: string;
}

export const DARK_THEME_PRESETS: readonly DarkThemePresetSpec[] = [
  { id: 'catppuccin', label: 'Catppuccin', bg: '#24273A', fg: '#F0F4FF' },
  { id: 'catppuccin-mocha', label: 'Catppuccin Mocha', bg: '#1E1E2E', fg: '#E8EEFF' },
  { id: 'tokyo-night', label: 'Tokyo Night', bg: '#1A1B26', fg: '#E6ECFF' },
  { id: 'nord', label: 'Nord', bg: '#2E3440', fg: '#ECEFF4' },
  { id: 'obsidian', label: '深空黑曜', bg: '#0E1017', fg: '#F4F4F7' },
] as const;

export interface UiFontFamilySpec {
  readonly id: UiFontFamily;
  readonly label: string;
  readonly cssStack: string;
}

export const UI_FONT_FAMILIES: readonly UiFontFamilySpec[] = [
  {
    id: 'system',
    label: '系统默认 (SF Pro)',
    cssStack:
      "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Hiragino Sans GB', 'PingFang SC', sans-serif",
  },
  {
    id: 'pingfang',
    label: '苹方简体 (PingFang SC)',
    cssStack:
      "'PingFang SC', 'Hiragino Sans GB', -apple-system, BlinkMacSystemFont, sans-serif",
  },
  {
    id: 'rounded',
    label: '圆润无衬线 (SF Pro Rounded)',
    cssStack:
      "'SF Pro Rounded', ui-rounded, -apple-system, 'PingFang SC', sans-serif",
  },
  {
    id: 'mono',
    label: '极客等宽 (SF Mono)',
    cssStack:
      "'SF Mono', ui-monospace, Menlo, Monaco, 'PingFang SC', monospace",
  },
] as const;

export interface UiZoomOptionSpec {
  readonly value: number;
  readonly label: string;
}

export const UI_ZOOM_OPTIONS: readonly UiZoomOptionSpec[] = [
  { value: 0.95, label: '95%' },
  { value: 1.0, label: '100%' },
  { value: 1.08, label: '108%' },
  { value: 1.15, label: '115%' },
  { value: 1.25, label: '125%' },
] as const;

// ---------------------------------------------------------------------------
// Pure Color Math & Preset Resolution
// ---------------------------------------------------------------------------

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/**
 * Normalizes a 6-digit hex color (with or without leading `#`) into `#RRGGBB` uppercase.
 * Returns `null` if invalid.
 */
export function normalizeHexColor(raw: string): string | null {
  const trimmed = raw.trim();
  const prefixed = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  if (!HEX_COLOR_RE.test(prefixed)) {
    return null;
  }
  return prefixed.toUpperCase();
}

export function parseHexRgb(hex: string, fallbackHex = DEFAULT_DARK_BG_COLOR): RgbColor {
  const valid = normalizeHexColor(hex) ?? fallbackHex;
  const numeric = Number.parseInt(valid.slice(1), 16);
  return {
    r: (numeric >> 16) & 0xff,
    g: (numeric >> 8) & 0xff,
    b: numeric & 0xff,
  };
}

export function rgbToHex(rgb: RgbColor): string {
  const clampByte = (v: number): number => Math.max(0, Math.min(255, Math.round(v)));
  const r = clampByte(rgb.r).toString(16).padStart(2, '0');
  const g = clampByte(rgb.g).toString(16).padStart(2, '0');
  const b = clampByte(rgb.b).toString(16).padStart(2, '0');
  return `#${r}${g}${b}`.toUpperCase();
}

export function hexToNormalizedRgb(
  hex: string,
  fallbackHex = DEFAULT_DARK_BG_COLOR,
): readonly [number, number, number] {
  const { r, g, b } = parseHexRgb(hex, fallbackHex);
  return [r / 255, g / 255, b / 255];
}

export function mixRgb(a: RgbColor, b: RgbColor, t: number): RgbColor {
  const k = Math.max(0, Math.min(1, t));
  return {
    r: Math.round(a.r + (b.r - a.r) * k),
    g: Math.round(a.g + (b.g - a.g) * k),
    b: Math.round(a.b + (b.b - a.b) * k),
  };
}

function formatRgba(rgb: RgbColor, alpha: number): string {
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${alpha})`;
}

function formatRgbTriplet(rgb: RgbColor): string {
  return `${rgb.r} ${rgb.g} ${rgb.b}`;
}

export function relativeLuminance(rgb: RgbColor): number {
  const linearize = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b);
}

export function getDarkPresetSpec(preset: DarkThemePreset): DarkThemePresetSpec | null {
  if (preset === 'custom') {
    return null;
  }
  return DARK_THEME_PRESETS.find((item) => item.id === preset) ?? null;
}

export function findMatchingDarkPreset(bgHex: string, fgHex: string): DarkThemePreset {
  const normBg = normalizeHexColor(bgHex);
  const normFg = normalizeHexColor(fgHex);
  if (!normBg || !normFg) {
    return 'custom';
  }
  const matched = DARK_THEME_PRESETS.find(
    (item) => item.bg === normBg && item.fg === normFg,
  );
  return matched ? matched.id : 'custom';
}

const DEFAULT_FONT_CSS_STACK =
  "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Hiragino Sans GB', 'PingFang SC', sans-serif";

export function getUiFontFamilyCss(fontFamily: UiFontFamily): string {
  return (
    UI_FONT_FAMILIES.find((item) => item.id === fontFamily)?.cssStack ??
    DEFAULT_FONT_CSS_STACK
  );
}

export function clampUiZoomFactor(zoom: number): number {
  if (!Number.isFinite(zoom)) {
    return DEFAULT_UI_ZOOM_FACTOR;
  }
  const clamped = Math.max(MIN_UI_ZOOM_FACTOR, Math.min(MAX_UI_ZOOM_FACTOR, zoom));
  return Math.round(clamped * 100) / 100;
}

/**
 * Pure state transition for applying a partial appearance patch.
 * - Selecting a named `darkPreset` (without explicit colors) snaps `darkBgColor`/`darkFgColor` to that preset.
 * - Supplying custom `darkBgColor`/`darkFgColor` automatically switches `darkPreset` to matching preset or `'custom'`.
 */
export function resolveAppearancePatch(
  current: AppearancePreferences,
  rawPatch: UiAppearancePatch,
): AppearancePreferences {
  const patch = UiAppearancePatchSchema.parse(rawPatch);

  let nextBg = current.darkBgColor;
  let nextFg = current.darkFgColor;
  let nextPreset = current.darkPreset;

  const explicitColorProvided =
    patch.darkBgColor !== undefined || patch.darkFgColor !== undefined;

  if (patch.darkPreset !== undefined && patch.darkPreset !== 'custom' && !explicitColorProvided) {
    const presetSpec = getDarkPresetSpec(patch.darkPreset);
    if (presetSpec) {
      nextBg = presetSpec.bg;
      nextFg = presetSpec.fg;
      nextPreset = presetSpec.id;
    }
  } else {
    if (patch.darkBgColor !== undefined) {
      nextBg = patch.darkBgColor;
    }
    if (patch.darkFgColor !== undefined) {
      nextFg = patch.darkFgColor;
    }
    if (explicitColorProvided) {
      nextPreset = findMatchingDarkPreset(nextBg, nextFg);
    } else if (patch.darkPreset === 'custom') {
      nextPreset = 'custom';
    }
  }

  return {
    darkPreset: nextPreset,
    darkBgColor: nextBg,
    darkFgColor: nextFg,
    uiFontFamily: patch.uiFontFamily ?? current.uiFontFamily,
    uiZoomFactor:
      patch.uiZoomFactor !== undefined
        ? clampUiZoomFactor(patch.uiZoomFactor)
        : current.uiZoomFactor,
  };
}

export function isDefaultAppearance(
  appearance: AppearancePreferences & {
    readonly theme?: ThemeMode;
    readonly sshFontSize?: number;
  },
): boolean {
  return (
    (appearance.theme === undefined || appearance.theme === 'dark') &&
    appearance.darkPreset === DEFAULT_DARK_PRESET &&
    appearance.darkBgColor.toUpperCase() === DEFAULT_DARK_BG_COLOR &&
    appearance.darkFgColor.toUpperCase() === DEFAULT_DARK_FG_COLOR &&
    appearance.uiFontFamily === DEFAULT_UI_FONT_FAMILY &&
    Math.abs(appearance.uiZoomFactor - DEFAULT_UI_ZOOM_FACTOR) < 0.001 &&
    (appearance.sshFontSize === undefined || appearance.sshFontSize === DEFAULT_SSH_FONT_SIZE)
  );
}

/**
 * Derives a complete, high-contrast set of `.dark` CSS custom properties from any `(bgHex, fgHex)`.
 * Adapts elevation automatically for ultra-deep backgrounds (e.g. `#000000` / `#0E1017`) so cards
 * and inputs never collapse into flat black.
 */
export function deriveDarkCssVars(
  bgHex: string,
  fgHex: string,
): Readonly<Record<string, string>> {
  const validBg = normalizeHexColor(bgHex) ?? DEFAULT_DARK_BG_COLOR;
  const validFg = normalizeHexColor(fgHex) ?? DEFAULT_DARK_FG_COLOR;
  const bg = parseHexRgb(validBg, DEFAULT_DARK_BG_COLOR);
  const fg = parseHexRgb(validFg, DEFAULT_DARK_FG_COLOR);
  const pureBlack: RgbColor = { r: 0, g: 0, b: 0 };

  const bgLum = relativeLuminance(bg);
  const isUltraDark = bgLum < 0.015;

  const surfaceRgb = isUltraDark ? mixRgb(bg, fg, 0.045) : mixRgb(bg, pureBlack, 0.05);
  const elevatedRgb = isUltraDark ? mixRgb(bg, fg, 0.095) : mixRgb(bg, fg, 0.075);
  const recessedRgb = isUltraDark ? mixRgb(bg, fg, 0.024) : mixRgb(bg, pureBlack, 0.30);
  const sidebarRgb = isUltraDark ? mixRgb(bg, fg, 0.026) : mixRgb(bg, pureBlack, 0.26);
  const topbarRgb = isUltraDark ? mixRgb(bg, fg, 0.032) : mixRgb(bg, pureBlack, 0.21);
  const sheetRgb = isUltraDark ? mixRgb(bg, fg, 0.055) : mixRgb(bg, pureBlack, 0.11);
  const userBubbleRgb = isUltraDark ? mixRgb(bg, fg, 0.11) : mixRgb(bg, fg, 0.09);
  const imInsetRgb = isUltraDark ? mixRgb(bg, fg, 0.032) : mixRgb(bg, pureBlack, 0.36);
  const imCodeRgb = isUltraDark ? mixRgb(bg, fg, 0.042) : mixRgb(bg, pureBlack, 0.42);

  const mutedRgb = mixRgb(fg, bg, 0.32);
  const fgLum = relativeLuminance(fg);
  const onAccentRgb: RgbColor =
    fgLum > 0.35 ? mixRgb(bg, pureBlack, 0.34) : { r: 255, g: 255, b: 255 };
  const onAccentHex = rgbToHex(onAccentRgb);
  const btnPrimaryBottomHex = rgbToHex(mixRgb(fg, bg, 0.12));

  return {
    '--sf-bg-rgb': formatRgbTriplet(bg),
    '--sf-bg': validBg,
    '--sf-surface': formatRgba(surfaceRgb, 0.90),
    '--sf-elevated': formatRgba(elevatedRgb, 0.92),
    '--sf-recessed': formatRgba(recessedRgb, 0.78),
    '--sf-sidebar': formatRgba(sidebarRgb, 0.92),
    '--sf-topbar': formatRgba(topbarRgb, 0.90),
    '--sf-hud-glass': formatRgba(sidebarRgb, 0.90),
    '--sf-hud-sheet': formatRgba(sheetRgb, 0.96),
    '--sf-popover': formatRgba(surfaceRgb, 0.98),
    '--sf-im-backdrop': formatRgba(topbarRgb, 0.92),
    '--sf-im-bubble-assistant': formatRgba(surfaceRgb, 0.97),
    '--sf-im-bubble-user': formatRgba(userBubbleRgb, 0.97),
    '--sf-im-inset': formatRgba(imInsetRgb, 0.72),
    '--sf-im-code-bg': formatRgba(imCodeRgb, 0.84),
    '--sf-border': formatRgba(fg, 0.115),
    '--sf-border-subtle': formatRgba(fg, 0.068),
    '--sf-border-strong': formatRgba(fg, 0.22),
    '--sf-accent-rgb': formatRgbTriplet(fg),
    '--sf-accent': validFg,
    '--sf-on-accent-rgb': formatRgbTriplet(onAccentRgb),
    '--sf-on-accent': onAccentHex,
    '--sf-accent-soft': formatRgba(fg, 0.13),
    '--sf-text-rgb': formatRgbTriplet(fg),
    '--sf-text': validFg,
    '--sf-muted-rgb': formatRgbTriplet(mutedRgb),
    '--sf-muted': rgbToHex(mutedRgb),
    '--sf-card-shadow': `inset 0 1px 0 ${formatRgba(fg, 0.065)}, 0 10px 28px rgba(0, 0, 0, 0.34)`,
    '--sf-glass-shadow': `inset 0 1px 0 ${formatRgba(fg, 0.085)}, 0 18px 44px rgba(0, 0, 0, 0.48)`,
    '--sf-btn-primary-bg': `linear-gradient(180deg, ${validFg} 0%, ${btnPrimaryBottomHex} 100%)`,
    '--sf-btn-primary-text': onAccentHex,
    '--sf-btn-primary-shadow': `0 2px 14px ${formatRgba(fg, 0.16)}, inset 0 1px 0 rgba(255, 255, 255, 0.72)`,
    '--sf-btn-primary-disabled-bg': formatRgba(fg, 0.08),
    '--sf-btn-primary-disabled-text': formatRgba(fg, 0.38),
    '--sf-btn-primary-disabled-border': formatRgba(fg, 0.08),
    '--sf-progress-track': formatRgba(fg, 0.08),
  };
}

/**
 * Generates a scoped stylesheet string for runtime appearance customization:
 * - `:root { --sf-font-sans: ... }` applies the chosen UI font across Light & Dark modes.
 * - `.dark { ... }` overrides dark palette tokens ONLY when customized away from the hand-tuned
 *   Catppuccin Macchiato defaults, guaranteeing Light mode stays 100% isolated.
 */
export function buildAppearanceOverrideCss(
  appearance: Pick<AppearancePreferences, 'darkBgColor' | 'darkFgColor' | 'uiFontFamily'>,
): string {
  const fontCss = getUiFontFamilyCss(appearance.uiFontFamily);
  const blocks: string[] = [`:root {\n  --sf-font-sans: ${fontCss};\n}`];

  const normBg = normalizeHexColor(appearance.darkBgColor) ?? DEFAULT_DARK_BG_COLOR;
  const normFg = normalizeHexColor(appearance.darkFgColor) ?? DEFAULT_DARK_FG_COLOR;

  if (normBg !== DEFAULT_DARK_BG_COLOR || normFg !== DEFAULT_DARK_FG_COLOR) {
    const vars = deriveDarkCssVars(normBg, normFg);
    const lines = Object.entries(vars).map(([key, value]) => `  ${key}: ${value};`);
    blocks.push(`.dark {\n${lines.join('\n')}\n}`);
  }

  return blocks.join('\n');
}
