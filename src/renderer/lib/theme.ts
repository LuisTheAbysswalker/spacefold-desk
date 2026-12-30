import { useSyncExternalStore } from 'react';
import {
  DEFAULT_DARK_BG_COLOR,
  DEFAULT_DARK_FG_COLOR,
  buildAppearanceOverrideCss,
  normalizeHexColor,
  type AppearancePreferences,
} from '../../shared/appearance';

type Listener = () => void;

export const APPEARANCE_STORAGE_KEY = 'spacefold-desk:appearance';
export const APPEARANCE_STYLE_ID = 'sf-appearance-overrides';

export interface DarkAppearanceColors {
  readonly darkBgColor: string;
  readonly darkFgColor: string;
}

function readIsDark(): boolean {
  if (typeof document === 'undefined') {
    return true;
  }
  return document.documentElement.classList.contains('dark');
}

function readReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// ---------------------------------------------------------------------------
// Shared module-level Dark Theme observer (single MutationObserver app-wide)
// ---------------------------------------------------------------------------

const darkListeners = new Set<Listener>();
let darkObserver: MutationObserver | null = null;

function notifyDarkListeners(): void {
  for (const listener of Array.from(darkListeners)) {
    listener();
  }
}

function subscribeDarkTheme(listener: Listener): () => void {
  darkListeners.add(listener);
  if (
    darkListeners.size === 1 &&
    typeof document !== 'undefined' &&
    typeof MutationObserver !== 'undefined'
  ) {
    darkObserver = new MutationObserver(notifyDarkListeners);
    darkObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
  }
  return () => {
    darkListeners.delete(listener);
    if (darkListeners.size === 0 && darkObserver !== null) {
      darkObserver.disconnect();
      darkObserver = null;
    }
  };
}

function getDarkThemeSnapshot(): boolean {
  return readIsDark();
}

function getDarkThemeServerSnapshot(): boolean {
  return true;
}

// ---------------------------------------------------------------------------
// Shared module-level Reduced Motion observer (single MediaQueryList app-wide)
// ---------------------------------------------------------------------------

const reducedMotionListeners = new Set<Listener>();
let reducedMotionMedia: MediaQueryList | null = null;

function notifyReducedMotionListeners(): void {
  for (const listener of Array.from(reducedMotionListeners)) {
    listener();
  }
}

function subscribeReducedMotion(listener: Listener): () => void {
  reducedMotionListeners.add(listener);
  if (
    reducedMotionListeners.size === 1 &&
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotionMedia = media;
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', notifyReducedMotionListeners);
    }
  }
  return () => {
    reducedMotionListeners.delete(listener);
    if (reducedMotionListeners.size === 0 && reducedMotionMedia !== null) {
      if (typeof reducedMotionMedia.removeEventListener === 'function') {
        reducedMotionMedia.removeEventListener('change', notifyReducedMotionListeners);
      }
      reducedMotionMedia = null;
    }
  };
}

function getReducedMotionSnapshot(): boolean {
  return reducedMotionMedia !== null ? reducedMotionMedia.matches : readReducedMotion();
}

function getReducedMotionServerSnapshot(): boolean {
  return false;
}

// ---------------------------------------------------------------------------
// Shared Runtime Appearance Store (dynamic dark colors + UI font)
// ---------------------------------------------------------------------------

const DEFAULT_DARK_COLORS: DarkAppearanceColors = {
  darkBgColor: DEFAULT_DARK_BG_COLOR,
  darkFgColor: DEFAULT_DARK_FG_COLOR,
};

let currentDarkColors: DarkAppearanceColors = DEFAULT_DARK_COLORS;
const appearanceListeners = new Set<Listener>();

function notifyAppearanceListeners(): void {
  for (const listener of Array.from(appearanceListeners)) {
    listener();
  }
}

function subscribeAppearanceColors(listener: Listener): () => void {
  appearanceListeners.add(listener);
  return () => {
    appearanceListeners.delete(listener);
  };
}

function getDarkAppearanceSnapshot(): DarkAppearanceColors {
  return currentDarkColors;
}

function getDarkAppearanceServerSnapshot(): DarkAppearanceColors {
  return DEFAULT_DARK_COLORS;
}

/**
 * Applies custom UI font and dark-mode color overrides cleanly to the document:
 * - Injects/updates `<style id="sf-appearance-overrides">` scoped strictly to `:root` (font) and `.dark` (colors)
 * - Mirrors the compiled override CSS to `localStorage` for zero-flash pre-hydration on next launch
 * - Notifies reactive subscribers (WebGL2 ambient shader & Xterm terminal) when dark colors change
 */
export function applyAppearanceToDocument(
  appearance: Pick<AppearancePreferences, 'darkBgColor' | 'darkFgColor' | 'uiFontFamily'>,
): void {
  const darkBgColor = normalizeHexColor(appearance.darkBgColor) ?? DEFAULT_DARK_BG_COLOR;
  const darkFgColor = normalizeHexColor(appearance.darkFgColor) ?? DEFAULT_DARK_FG_COLOR;
  const css = buildAppearanceOverrideCss({
    darkBgColor,
    darkFgColor,
    uiFontFamily: appearance.uiFontFamily,
  });

  if (typeof document !== 'undefined') {
    let styleEl = document.getElementById(APPEARANCE_STYLE_ID) as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = APPEARANCE_STYLE_ID;
      (document.head ?? document.documentElement).appendChild(styleEl);
    }
    if (styleEl.textContent !== css) {
      styleEl.textContent = css;
    }
  }

  if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
    try {
      window.localStorage.setItem(
        APPEARANCE_STORAGE_KEY,
        JSON.stringify({ darkBgColor, darkFgColor, css }),
      );
    } catch {
      // Ignore storage quota or sandbox errors
    }
  }

  if (
    currentDarkColors.darkBgColor !== darkBgColor ||
    currentDarkColors.darkFgColor !== darkFgColor
  ) {
    currentDarkColors = { darkBgColor, darkFgColor };
    notifyAppearanceListeners();
  }
}

/**
 * Tracks whether `document.documentElement` currently carries `.dark`.
 * Shares a single module-level MutationObserver across all mounted subscribers.
 */
export function useIsDarkTheme(): boolean {
  return useSyncExternalStore(
    subscribeDarkTheme,
    getDarkThemeSnapshot,
    getDarkThemeServerSnapshot,
  );
}

/**
 * Tracks OS-level `prefers-reduced-motion: reduce`.
 * Shares a single module-level MediaQueryList listener across all mounted subscribers.
 */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot,
  );
}

/**
 * Tracks the currently active custom Dark background & foreground hex colors.
 */
export function useDarkAppearanceColors(): DarkAppearanceColors {
  return useSyncExternalStore(
    subscribeAppearanceColors,
    getDarkAppearanceSnapshot,
    getDarkAppearanceServerSnapshot,
  );
}
