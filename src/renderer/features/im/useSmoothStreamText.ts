import { useEffect, useRef, useState } from 'react';

const INLINE_CODE_SPAN_RE = /`[^`]*`/g;

function countOccurrences(haystack: string, needle: string): number {
  if (!haystack || !needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

function isStaticInstantBypass(): boolean {
  if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') {
    return true;
  }
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
    return true;
  }
  return false;
}

// Module-level cached prefers-reduced-motion media query listener (avoids 60x/sec matchMedia calls)
let reducedMotionInitialized = false;
let cachedReducedMotion = false;
const reducedMotionListeners = new Set<() => void>();

function getCachedReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  if (!reducedMotionInitialized) {
    reducedMotionInitialized = true;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    cachedReducedMotion = mq.matches;
    const onChange = (event: MediaQueryListEvent): void => {
      cachedReducedMotion = event.matches;
      for (const listener of reducedMotionListeners) {
        listener();
      }
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(onChange);
    }
  }
  return cachedReducedMotion;
}

// Module-level cached document.hidden listener (pauses 60fps rAF when window/tab is hidden)
let visibilityInitialized = false;
let cachedDocHidden = false;
const visibilityListeners = new Set<() => void>();

function getCachedDocHidden(): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  if (!visibilityInitialized) {
    visibilityInitialized = true;
    cachedDocHidden = Boolean(document.hidden);
    const onVisibilityChange = (): void => {
      cachedDocHidden = Boolean(document.hidden);
      for (const listener of visibilityListeners) {
        listener();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  return cachedDocHidden;
}

/**
 * Advances `index` safely past any UTF-16 high surrogate so emojis / astral CJK
 * characters are never sliced mid-codepoint, and nudges 1 char past a split
 * `**` marker so bold formatting doesn't flicker while typing.
 */
function snapSafeEndIndex(text: string, rawIndex: number): number {
  let idx = Math.min(text.length, Math.max(0, rawIndex));
  if (idx > 0 && idx < text.length) {
    const prevCode = text.charCodeAt(idx - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      idx = Math.min(text.length, idx + 1);
    }
  }
  if (idx > 0 && idx < text.length && text[idx - 1] === '*' && text[idx] === '*') {
    idx = Math.min(text.length, idx + 1);
  }
  return idx;
}

/**
 * Balances unclosed inline `**bold` or `` `code `` markers on the trailing line
 * during active streaming so incomplete Markdown doesn't flash raw tokens and jump.
 */
export function stabilizeStreamingMarkdown(text: string): string {
  if (!text) return text;
  // Never alter content inside an unclosed fenced code block
  if (countOccurrences(text, '```') % 2 === 1) {
    return text;
  }
  const lastNewline = text.lastIndexOf('\n');
  let tail = lastNewline === -1 ? text : text.slice(lastNewline + 1);
  let out = text;

  if (countOccurrences(tail, '`') % 2 === 1) {
    out = `${out}\``;
    tail = `${tail}\``;
  }

  // Count bold markers outside inline code spans so `` `**foo `` doesn't emit stray `**`
  const tailWithoutCode = tail.replace(INLINE_CODE_SPAN_RE, '');
  if (
    countOccurrences(tailWithoutCode, '**') % 2 === 1 &&
    !tailWithoutCode.trimEnd().endsWith('**')
  ) {
    out = `${out}**`;
  }

  return out;
}

/**
 * 60fps adaptive typewriter smoother for live SSE streaming text.
 * Turns bursty 40ms–400ms CLI stdout chunks into continuous, jitter-free text reveal
 * while keeping lag under ~150ms on fast bursts and zero overhead when inactive,
 * when the view is hidden (`!isViewActive`), or when `document.hidden` is true.
 */
export function useSmoothStreamText(
  targetText: string,
  active: boolean,
  isViewActive: boolean = true,
): string {
  const staticBypass = isStaticInstantBypass();
  const [reducedMotion, setReducedMotion] = useState<boolean>(() =>
    staticBypass ? false : getCachedReducedMotion(),
  );
  const [docHidden, setDocHidden] = useState<boolean>(() =>
    staticBypass ? false : getCachedDocHidden(),
  );

  // Only attach shared module-level listeners while actively streaming in a visible view
  useEffect(() => {
    if (!active || !isViewActive || staticBypass) {
      return undefined;
    }
    const syncReduced = (): void => setReducedMotion(getCachedReducedMotion());
    const syncHidden = (): void => setDocHidden(getCachedDocHidden());
    syncReduced();
    syncHidden();
    reducedMotionListeners.add(syncReduced);
    visibilityListeners.add(syncHidden);
    return () => {
      reducedMotionListeners.delete(syncReduced);
      visibilityListeners.delete(syncHidden);
    };
  }, [active, isViewActive, staticBypass]);

  const bypass = !active || !isViewActive || staticBypass || reducedMotion || docHidden;
  const [displayedLen, setDisplayedLen] = useState<number>(() =>
    bypass ? targetText.length : 0,
  );

  const targetRef = useRef(targetText);
  targetRef.current = targetText;
  const displayedLenRef = useRef(displayedLen);
  displayedLenRef.current = displayedLen;
  const rafIdRef = useRef<number | null>(null);
  const lastFrameTsRef = useRef<number>(0);

  useEffect(() => {
    if (bypass) {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      displayedLenRef.current = targetText.length;
      setDisplayedLen(targetText.length);
      return;
    }

    // If text reset/shrank (e.g. switched from placeholder or new message), align immediately
    if (targetText.length < displayedLenRef.current) {
      displayedLenRef.current = targetText.length;
      setDisplayedLen(targetText.length);
      return;
    }

    if (displayedLenRef.current >= targetText.length) {
      return;
    }

    if (rafIdRef.current !== null) {
      return;
    }

    lastFrameTsRef.current = 0;

    const tick = (now: number): void => {
      rafIdRef.current = null;
      if (getCachedDocHidden()) {
        return;
      }
      const full = targetRef.current;
      const cur = displayedLenRef.current;
      const backlog = full.length - cur;
      if (backlog <= 0) {
        return;
      }

      const dt =
        lastFrameTsRef.current > 0
          ? Math.min(48, Math.max(8, now - lastFrameTsRef.current))
          : 16.67;
      lastFrameTsRef.current = now;
      const frameScale = dt / 16.67;

      let step: number;
      if (backlog <= 24) {
        step = Math.max(1, Math.round(1.7 * frameScale));
      } else if (backlog <= 120) {
        step = Math.max(2, Math.ceil(backlog * 0.15 * frameScale));
      } else {
        step = Math.max(5, Math.ceil(backlog * 0.25 * frameScale));
      }

      const nextLen = snapSafeEndIndex(full, cur + step);
      displayedLenRef.current = nextLen;
      setDisplayedLen(nextLen);

      if (nextLen < full.length) {
        rafIdRef.current = requestAnimationFrame(tick);
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, [bypass, targetText]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  if (bypass) {
    return targetText;
  }
  const safeLen = Math.min(displayedLen, targetText.length);
  return safeLen >= targetText.length ? targetText : targetText.slice(0, safeLen);
}
