import { useSyncExternalStore } from 'react';

type Listener = () => void;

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
