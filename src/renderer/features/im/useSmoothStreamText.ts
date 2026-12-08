import { useEffect, useRef, useState } from 'react';

function isInstantSmoothBypass(): boolean {
  if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') {
    return true;
  }
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
    return true;
  }
  if (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return true;
  }
  return false;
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
  const fenceCount = (text.match(/```/g) ?? []).length;
  if (fenceCount % 2 === 1) {
    return text;
  }
  const lastNewline = text.lastIndexOf('\n');
  const tail = lastNewline === -1 ? text : text.slice(lastNewline + 1);

  const inlineTickCount = (tail.match(/`/g) ?? []).length;
  if (inlineTickCount % 2 === 1) {
    return `${text}\``;
  }

  const boldCount = (tail.match(/\*\*/g) ?? []).length;
  if (boldCount % 2 === 1 && !tail.endsWith('**')) {
    return `${text}**`;
  }

  return text;
}

/**
 * 60fps adaptive typewriter smoother for live SSE streaming text.
 * Turns bursty 40ms–400ms CLI stdout chunks into continuous, jitter-free text reveal
 * while keeping lag under ~150ms on fast bursts and zero overhead when inactive.
 */
export function useSmoothStreamText(targetText: string, active: boolean): string {
  const bypass = !active || isInstantSmoothBypass();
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
      const full = targetRef.current;
      const cur = displayedLenRef.current;
      const backlog = full.length - cur;
      if (backlog <= 0) {
        return;
      }

      const dt = lastFrameTsRef.current > 0 ? Math.min(48, Math.max(8, now - lastFrameTsRef.current)) : 16.67;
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
