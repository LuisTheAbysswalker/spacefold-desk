import type { ReactElement, ReactNode } from 'react';
import { assertNever } from '../../lib/exhaustive';
import { CosmicIcon, type CosmicGlyph } from './CosmicIcon';
import { GlassCard } from './GlassCard';
import { SpacefoldOrb } from './SpacefoldOrb';
import { SpacefoldProgressBar } from './SpacefoldProgressBar';

export type EmptyErrorKind = 'loading' | 'empty' | 'clear' | 'error' | 'action';
export type EmptyErrorVariant = 'card' | 'bare';
export type EmptyErrorSize = 'sm' | 'md';

export interface EmptyErrorStateProps {
  readonly kind: EmptyErrorKind;
  readonly title: string;
  readonly description?: string;
  readonly glyph?: CosmicGlyph;
  readonly actions?: ReactNode;
  readonly variant?: EmptyErrorVariant;
  readonly size?: EmptyErrorSize;
  readonly className?: string;
}

function defaultGlyphFor(kind: EmptyErrorKind): CosmicGlyph {
  switch (kind) {
    case 'loading':
      return 'orbitalSync';
    case 'empty':
      return 'wormholeLink';
    case 'clear':
      return 'checkMark';
    case 'error':
      return 'warning';
    case 'action':
      return 'daemonShield';
    default:
      return assertNever(kind, 'Unhandled EmptyErrorKind');
  }
}

function iconContainerTone(kind: EmptyErrorKind): string {
  switch (kind) {
    case 'loading':
      return 'bg-sf-recessed text-sf-text border-[var(--sf-border)]';
    case 'empty':
      return 'bg-sf-recessed text-sf-muted border-[var(--sf-border)]';
    case 'clear':
      return 'bg-[var(--sf-emerald-soft)] text-sf-emerald border-sf-emerald/25';
    case 'error':
      return 'bg-[var(--sf-crimson-soft)] text-sf-crimson border-sf-crimson/25';
    case 'action':
      return 'bg-[var(--sf-amber-soft)] text-sf-amber border-sf-amber/25';
    default:
      return assertNever(kind, 'Unhandled EmptyErrorKind');
  }
}

export function EmptyErrorState({
  kind,
  title,
  description,
  glyph,
  actions,
  variant = 'card',
  size = 'md',
  className = '',
}: EmptyErrorStateProps): ReactElement {
  const resolvedGlyph = glyph ?? defaultGlyphFor(kind);
  const compact = size === 'sm';

  const content = (
    <>
      {kind === 'loading' ? (
        <div className={`${compact ? 'mb-3' : 'mb-4'} flex items-center justify-center`}>
          <SpacefoldOrb size={compact ? 36 : 48} armed />
        </div>
      ) : (
        <div
          className={`${compact ? 'mb-3 p-1.5' : 'mb-4 p-2'} inline-flex items-center justify-center rounded-full border border-[var(--sf-border-subtle)]`}
        >
          <div
            className={`flex items-center justify-center rounded-full border ${
              compact ? 'h-9 w-9' : 'h-11 w-11'
            } ${iconContainerTone(kind)}`}
          >
            {kind === 'clear' && resolvedGlyph === 'checkMark' ? (
              <svg
                width={compact ? 16 : 20}
                height={compact ? 16 : 20}
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
              >
                <polyline
                  points="5.5,12.5 10.2,17.2 18.8,7.6"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <CosmicIcon glyph={resolvedGlyph} size={compact ? 16 : 20} />
            )}
          </div>
        </div>
      )}
      <h3
        className={`${
          compact ? 'text-xs' : 'text-[15px]'
        } font-semibold tracking-tight text-sf-text`}
      >
        {title}
      </h3>
      {description ? (
        <p
          className={`${
            compact ? 'mt-1 max-w-[240px] text-[11px]' : 'mt-1.5 max-w-sm text-xs'
          } leading-relaxed text-sf-muted whitespace-pre-line`}
        >
          {description}
        </p>
      ) : null}
      {kind === 'loading' ? (
        <SpacefoldProgressBar
          active
          className={`${compact ? 'mt-3 max-w-[128px]' : 'mt-4 max-w-[164px]'}`}
        />
      ) : null}
      {actions ? (
        <div
          className={`${
            compact ? 'mt-3.5 gap-2' : 'mt-5 gap-2'
          } flex flex-wrap items-center justify-center`}
        >
          {actions}
        </div>
      ) : null}
    </>
  );

  if (variant === 'bare') {
    return (
      <div
        className={`flex flex-col items-center justify-center text-center ${
          compact ? 'py-8 px-4' : 'py-10 px-6'
        } ${className}`.trim()}
      >
        {content}
      </div>
    );
  }

  return (
    <GlassCard
      variant="surface"
      padding="lg"
      className={`flex flex-col items-center justify-center text-center ${
        compact ? 'py-7 px-5' : 'py-9 px-6'
      } ${className}`.trim()}
    >
      {content}
    </GlassCard>
  );
}
