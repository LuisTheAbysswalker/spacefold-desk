import { describe, expect, it } from 'vitest';
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  DEFAULT_DARK_BG_COLOR,
  DEFAULT_DARK_FG_COLOR,
  DEFAULT_UI_ZOOM_FACTOR,
  buildAppearanceOverrideCss,
  clampUiZoomFactor,
  deriveDarkCssVars,
  findMatchingDarkPreset,
  hexToNormalizedRgb,
  isDefaultAppearance,
  normalizeHexColor,
  resolveAppearancePatch,
} from './appearance';

describe('shared appearance presets & color derivation', () => {
  it('normalizes valid 6-digit hex strings and rejects invalid inputs', () => {
    expect(normalizeHexColor('#24273a')).toBe('#24273A');
    expect(normalizeHexColor('cad3f5')).toBe('#CAD3F5');
    expect(normalizeHexColor('  #0e1017 ')).toBe('#0E1017');
    expect(normalizeHexColor('#fff')).toBeNull();
    expect(normalizeHexColor('not-a-color')).toBeNull();
    expect(normalizeHexColor('#ZZZZZZ')).toBeNull();
  });

  it('resolves named presets and automatically detects custom vs preset colors', () => {
    const nord = resolveAppearancePatch(DEFAULT_APPEARANCE_PREFERENCES, {
      darkPreset: 'nord',
    });
    expect(nord.darkPreset).toBe('nord');
    expect(nord.darkBgColor).toBe('#2E3440');
    expect(nord.darkFgColor).toBe('#ECEFF4');

    const custom = resolveAppearancePatch(nord, {
      darkBgColor: '#1f2335',
    });
    expect(custom.darkPreset).toBe('custom');
    expect(custom.darkBgColor).toBe('#1F2335');
    expect(custom.darkFgColor).toBe('#ECEFF4');

    const backToCatppuccin = resolveAppearancePatch(custom, {
      darkBgColor: '#24273a',
      darkFgColor: '#f0f4ff',
    });
    expect(backToCatppuccin.darkPreset).toBe('catppuccin');
    expect(findMatchingDarkPreset('#1a1b26', '#e6ecff')).toBe('tokyo-night');
  });

  it('clamps uiZoomFactor safely and detects default appearance state', () => {
    expect(clampUiZoomFactor(0.5)).toBe(0.9);
    expect(clampUiZoomFactor(1.8)).toBe(1.3);
    expect(clampUiZoomFactor(Number.NaN)).toBe(DEFAULT_UI_ZOOM_FACTOR);

    expect(
      isDefaultAppearance({
        ...DEFAULT_APPEARANCE_PREFERENCES,
        theme: 'dark',
        sshFontSize: 13,
      }),
    ).toBe(true);
    expect(
      isDefaultAppearance({
        ...DEFAULT_APPEARANCE_PREFERENCES,
        uiFontFamily: 'mono',
      }),
    ).toBe(false);
  });

  it('emits scoped .dark overrides only when dark colors are customized, keeping Light mode isolated', () => {
    const defaultCss = buildAppearanceOverrideCss({
      darkBgColor: DEFAULT_DARK_BG_COLOR,
      darkFgColor: DEFAULT_DARK_FG_COLOR,
      uiFontFamily: 'system',
    });
    expect(defaultCss).toContain(':root {');
    expect(defaultCss).toContain('--sf-font-sans:');
    expect(defaultCss).not.toContain('.dark {');

    const customCss = buildAppearanceOverrideCss({
      darkBgColor: '#1A1B26',
      darkFgColor: '#E6ECFF',
      uiFontFamily: 'rounded',
    });
    expect(customCss).toContain('SF Pro Rounded');
    expect(customCss).toContain('.dark {');
    expect(customCss).toContain('--sf-bg: #1A1B26;');
    expect(customCss).toContain('--sf-text: #E6ECFF;');
    expect(customCss).toContain('--sf-bg-rgb: 26 27 38;');
  });

  it('lifts surfaces smoothly on ultra-dark (#000000) backgrounds and converts normalized RGB', () => {
    const pureBlackVars = deriveDarkCssVars('#000000', '#FFFFFF');
    expect(pureBlackVars['--sf-bg']).toBe('#000000');
    expect(pureBlackVars['--sf-surface']).not.toBe('rgba(0, 0, 0, 0.9)');
    expect(pureBlackVars['--sf-elevated']).not.toBe('rgba(0, 0, 0, 0.92)');
    expect(pureBlackVars['--sf-on-accent']).toBe('#000000');

    const [r, g, b] = hexToNormalizedRgb('#24273A');
    expect(r).toBeCloseTo(36 / 255, 4);
    expect(g).toBeCloseTo(39 / 255, 4);
    expect(b).toBeCloseTo(58 / 255, 4);
  });
});
