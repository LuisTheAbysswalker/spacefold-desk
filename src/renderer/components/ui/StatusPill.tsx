import type { ReactElement, ReactNode } from 'react';
import { assertNever } from '../../lib/exhaustive';
import { SpacefoldOrb } from './SpacefoldOrb';

export type StatusTone = 'neutral' | 'emerald' | 'amber' | 'crimson';
export type StatusPillSize = 'sm' | 'md';
export type StatusIndicator = 'dot' | 'pulse' | 'orb' | 'none';

export interface StatusPillProps {
  readonly tone?: StatusTone;
  readonly size?: StatusPillSize;
  readonly indicator?: StatusIndicator;
  readonly className?: string;
  readonly onClick?: () => void;
  readonly title?: string;
  readonly children: ReactNode;
}

function toneStyles(tone: StatusTone): { container: string; dot: string } {
  switch (tone) {
    case 'neutral':
      return {
        container: 'bg-sf-recessed text-sf-muted border-[var(--sf-border)]',
        dot: 'bg-sf-muted',
      };
    case 'emerald':
      return {
        container: 'bg-[var(--sf-emerald-soft)] text-sf-emerald border-sf-emerald/15',
        dot: 'bg-sf-emerald',
      };
    case 'amber':
      return {
        container: 'bg-[var(--sf-amber-soft)] text-sf-amber border-sf-amber/15',
        dot: 'bg-sf-amber',
      };
    case 'crimson':
      return {
        container: 'bg-[var(--sf-crimson-soft)] text-sf-crimson border-sf-crimson/15',
        dot: 'bg-sf-crimson',
      };
    default:
      return assertNever(tone, 'Unhandled StatusTone');
  }
}

function sizeStyles(size: StatusPillSize): string {
  switch (size) {
    case 'sm':
      return 'px-2.5 py-1 text-[11px] gap-1.5';
    case 'md':
      return 'px-3 py-1 text-xs gap-1.5';
    default:
      return assertNever(size, 'Unhandled StatusPillSize');
  }
}

export function StatusPill({
  tone = 'neutral',
  size = 'sm',
  indicator = 'dot',
  className = '',
  onClick,
  title,
  children,
}: StatusPillProps): ReactElement {
  const styles = toneStyles(tone);
  const baseClass = `inline-flex items-center rounded-full border font-medium leading-none sf-tabular whitespace-nowrap ${styles.container} ${sizeStyles(
    size,
  )} ${onClick ? 'cursor-pointer hover:brightness-110 transition-all duration-150' : ''} ${className}`.trim();

  const indicatorNode = (() => {
    switch (indicator) {
      case 'none':
        return null;
      case 'orb':
        return <SpacefoldOrb size={15} tone={tone} />;
      case 'dot':
      case 'pulse':
        return (
          <span className="relative flex h-1.5 w-1.5 shrink-0">
            {indicator === 'pulse' ? (
              <span
                className={`absolute inline-flex h-full w-full animate-ping motion-reduce:animate-none rounded-full opacity-60 ${styles.dot}`}
              />
            ) : null}
            <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${styles.dot}`} />
          </span>
        );
      default:
        return assertNever(indicator, 'Unhandled StatusIndicator');
    }
  })();

  if (onClick) {
    return (
      <button type="button" onClick={onClick} title={title} className={baseClass}>
        {indicatorNode}
        <span>{children}</span>
      </button>
    );
  }

  return (
    <span title={title} className={baseClass}>
      {indicatorNode}
      <span>{children}</span>
    </span>
  );
}
