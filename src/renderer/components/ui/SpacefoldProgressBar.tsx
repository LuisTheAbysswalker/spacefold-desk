import type { CSSProperties, ReactElement } from 'react';
import { assertNever } from '../../lib/exhaustive';
import type { StatusTone } from './StatusPill';

export interface SpacefoldProgressBarProps {
  readonly active?: boolean;
  readonly value?: number;
  readonly tone?: StatusTone;
  readonly className?: string;
}

function determinateBarStyle(tone: StatusTone): CSSProperties {
  switch (tone) {
    case 'neutral':
      return { background: 'var(--sf-progress-fill)' };
    case 'emerald':
      return {
        background:
          'linear-gradient(90deg, var(--sf-emerald) 0%, rgba(var(--sf-emerald-rgb) / 0.92) 72%, rgba(255, 255, 255, 0.85) 100%)',
      };
    case 'amber':
      return {
        background:
          'linear-gradient(90deg, var(--sf-amber) 0%, rgba(var(--sf-amber-rgb) / 0.92) 72%, rgba(255, 255, 255, 0.85) 100%)',
      };
    case 'crimson':
      return {
        background:
          'linear-gradient(90deg, var(--sf-crimson) 0%, rgba(var(--sf-crimson-rgb) / 0.92) 72%, rgba(255, 255, 255, 0.85) 100%)',
      };
    default:
      return assertNever(tone, 'Unhandled StatusTone');
  }
}

function indeterminateBeamToneClass(tone: StatusTone): string {
  switch (tone) {
    case 'neutral':
      return '';
    case 'emerald':
      return 'sf-progress-beam-emerald';
    case 'amber':
      return 'sf-progress-beam-amber';
    case 'crimson':
      return 'sf-progress-beam-crimson';
    default:
      return assertNever(tone, 'Unhandled StatusTone');
  }
}

/**
 * 3px starlight warp-beam progress indicator aligned 1:1 with mobile `SpacefoldProgressBar`:
 * - Indeterminate: 42% smooth easeInOutSine starlight comet sweeping across track in 1.45s
 * - Determinate (0..1): 3-stop starlight gradient with a glowing leading photon head spark
 */
export function SpacefoldProgressBar({
  active = false,
  value,
  tone = 'neutral',
  className = '',
}: SpacefoldProgressBarProps): ReactElement | null {
  const isDeterminate = value !== undefined;
  if (!active && !isDeterminate) {
    return null;
  }

  const clampedPct = isDeterminate
    ? Math.max(0, Math.min(100, Math.round(value * 100)))
    : undefined;

  return (
    <div
      role="progressbar"
      aria-label="正在同步"
      aria-busy={active || undefined}
      aria-valuemin={isDeterminate ? 0 : undefined}
      aria-valuemax={isDeterminate ? 100 : undefined}
      aria-valuenow={clampedPct}
      className={`pointer-events-none h-[3px] w-full overflow-hidden rounded-full bg-[var(--sf-progress-track)] ${className}`.trim()}
    >
      {isDeterminate ? (
        <div
          className="relative h-full rounded-full transition-[width] duration-200"
          style={{ width: `${clampedPct}%`, ...determinateBarStyle(tone) }}
        >
          {clampedPct !== undefined && clampedPct > 1 && clampedPct < 100 ? (
            <span
              aria-hidden="true"
              className="absolute right-0 top-1/2 h-[6px] w-[6px] -translate-y-1/2 translate-x-1/2 rounded-full"
              style={{
                backgroundColor: 'var(--sf-progress-spark)',
                boxShadow: '0 0 6px var(--sf-progress-spark)',
              }}
            />
          ) : null}
        </div>
      ) : (
        <div
          className={`sf-progress-beam h-full w-[42%] rounded-full ${indeterminateBeamToneClass(tone)}`.trim()}
        />
      )}
    </div>
  );
}
