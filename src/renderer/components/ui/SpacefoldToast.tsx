import type { ReactElement } from 'react';
import { assertNever } from '../../lib/exhaustive';
import { CosmicIcon } from './CosmicIcon';
import type { StatusTone } from './StatusPill';

export interface ToastAction {
  readonly label: string;
  readonly onClick: () => void | Promise<void>;
}

export interface ToastNotifyOptions {
  readonly action?: ToastAction;
  readonly durationMs?: number;
}

export interface ToastItem {
  readonly id: string;
  readonly message: string;
  readonly tone: StatusTone;
  readonly action?: ToastAction;
}

export interface SpacefoldToastProps {
  readonly toasts: readonly ToastItem[];
  readonly onDismiss: (id: string) => void;
  readonly onPauseToast?: (id: string) => void;
  readonly onResumeToast?: (id: string) => void;
}

function dotColor(tone: StatusTone): string {
  switch (tone) {
    case 'neutral':
      return 'bg-sf-accent';
    case 'emerald':
      return 'bg-sf-emerald';
    case 'amber':
      return 'bg-sf-amber';
    case 'crimson':
      return 'bg-sf-crimson';
    default:
      return assertNever(tone, 'Unhandled StatusTone');
  }
}

export function SpacefoldToast({
  toasts,
  onDismiss,
  onPauseToast,
  onResumeToast,
}: SpacefoldToastProps): ReactElement {
  return (
    <div
      aria-live="polite"
      data-testid="spacefold-toast-region"
      className="pointer-events-none fixed bottom-5 right-5 z-50 flex flex-col items-end gap-2"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role="status"
          onMouseEnter={() => onPauseToast?.(toast.id)}
          onMouseLeave={() => onResumeToast?.(toast.id)}
          className="pointer-events-auto sf-glass flex max-w-md items-center gap-2.5 rounded-2xl border border-[var(--sf-border-strong)] px-3.5 py-2 text-xs text-sf-text shadow-sf-glass"
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor(toast.tone)}`} />
          <span className="leading-snug">{toast.message}</span>
          {toast.action ? (
            <button
              type="button"
              onClick={() => {
                const actionFn = toast.action?.onClick;
                onDismiss(toast.id);
                if (actionFn) {
                  void Promise.resolve(actionFn()).catch(() => undefined);
                }
              }}
              className="shrink-0 rounded-full border border-[var(--sf-border-strong)] bg-sf-accent-soft px-2 py-0.5 text-[11px] font-medium text-sf-text transition hover:bg-sf-elevated"
            >
              {toast.action.label}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => onDismiss(toast.id)}
            aria-label="关闭提示"
            className="ml-0.5 shrink-0 rounded-full p-0.5 text-sf-muted transition hover:text-sf-text"
          >
            <CosmicIcon glyph="closeX" size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
