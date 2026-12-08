import { useCallback, useEffect, useRef, useState } from 'react';
import type { StatusTone, ToastItem, ToastNotifyOptions } from '../components/ui';
import { createClientId } from '../lib/bridge';

export interface UseToastStackOptions {
  readonly maxVisible?: number;
  readonly durationMs?: number;
}

export type PushToastFn = (
  message: string,
  tone?: StatusTone,
  options?: ToastNotifyOptions,
) => void;

export interface UseToastStackResult {
  readonly toasts: readonly ToastItem[];
  readonly notify: PushToastFn;
  readonly pushToast: PushToastFn;
  readonly dismissToast: (id: string) => void;
  readonly pauseToast: (id: string) => void;
  readonly resumeToast: (id: string) => void;
}

interface ToastTimerEntry {
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number | null;
}

const DEFAULT_MAX_VISIBLE = 4;
const DEFAULT_DURATION_MS = 3600;
const CRIMSON_DURATION_MS = 8000;
const MIN_RESUME_MS = 250;

export function useToastStack(options: UseToastStackOptions = {}): UseToastStackResult {
  const maxVisible = Math.max(1, options.maxVisible ?? DEFAULT_MAX_VISIBLE);
  const durationMs = Math.max(500, options.durationMs ?? DEFAULT_DURATION_MS);

  const [toasts, setToasts] = useState<readonly ToastItem[]>([]);
  const timersRef = useRef<Map<string, ToastTimerEntry>>(new Map());

  const clearEntry = useCallback((id: string): void => {
    const entry = timersRef.current.get(id);
    if (entry?.timer !== null && entry?.timer !== undefined) {
      clearTimeout(entry.timer);
    }
    timersRef.current.delete(id);
  }, []);

  const dismissToast = useCallback(
    (id: string): void => {
      clearEntry(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    },
    [clearEntry],
  );

  const scheduleDismiss = useCallback((id: string, delayMs: number): void => {
    const timer = setTimeout(() => {
      timersRef.current.delete(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, delayMs);
    timersRef.current.set(id, {
      timer,
      remainingMs: delayMs,
      startedAt: Date.now(),
    });
  }, []);

  const pauseToast = useCallback((id: string): void => {
    const entry = timersRef.current.get(id);
    if (!entry || entry.timer === null) {
      return;
    }
    clearTimeout(entry.timer);
    const elapsed = entry.startedAt !== null ? Math.max(0, Date.now() - entry.startedAt) : 0;
    entry.timer = null;
    entry.remainingMs = Math.max(MIN_RESUME_MS, entry.remainingMs - elapsed);
    entry.startedAt = null;
  }, []);

  const resumeToast = useCallback(
    (id: string): void => {
      const entry = timersRef.current.get(id);
      if (!entry || entry.timer !== null) {
        return;
      }
      scheduleDismiss(id, Math.max(MIN_RESUME_MS, entry.remainingMs));
    },
    [scheduleDismiss],
  );

  const pushToast = useCallback<PushToastFn>(
    (message: string, tone: StatusTone = 'neutral', toastOptions?: ToastNotifyOptions): void => {
      const id = createClientId('toast');
      const keepCount = maxVisible - 1;
      const defaultForTone = tone === 'crimson' ? CRIMSON_DURATION_MS : durationMs;
      const effectiveDuration = Math.max(500, toastOptions?.durationMs ?? defaultForTone);

      setToasts((prev) => [
        ...(keepCount > 0 ? prev.slice(-keepCount) : []),
        {
          id,
          message,
          tone,
          action: toastOptions?.action,
        },
      ]);
      scheduleDismiss(id, effectiveDuration);
    },
    [durationMs, maxVisible, scheduleDismiss],
  );

  // Clean up timers for any toasts evicted due to maxVisible cap
  useEffect(() => {
    const activeIds = new Set(toasts.map((item) => item.id));
    for (const [id, entry] of timersRef.current.entries()) {
      if (!activeIds.has(id)) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
        }
        timersRef.current.delete(id);
      }
    }
  }, [toasts]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const entry of timers.values()) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
        }
      }
      timers.clear();
    };
  }, []);

  return {
    toasts,
    notify: pushToast,
    pushToast,
    dismissToast,
    pauseToast,
    resumeToast,
  };
}
