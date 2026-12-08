import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react';
import { assertNever } from '../../lib/exhaustive';
import { CosmicIcon, type CosmicGlyph } from './CosmicIcon';
import { SpacefoldOrb } from './SpacefoldOrb';

export type SpacefoldButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type SpacefoldButtonSize = 'xs' | 'sm' | 'md';

export interface SpacefoldButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  readonly variant?: SpacefoldButtonVariant;
  readonly size?: SpacefoldButtonSize;
  readonly loading?: boolean;
  readonly icon?: CosmicGlyph;
  readonly children?: ReactNode;
}

function variantClasses(variant: SpacefoldButtonVariant, loading: boolean): string {
  const inactiveDisabled = loading ? 'opacity-90' : 'disabled:opacity-45';
  switch (variant) {
    case 'primary':
      return 'sf-btn-primary active:scale-[0.985]';
    case 'secondary':
      return `bg-sf-elevated text-sf-text border border-[var(--sf-border)] hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft active:scale-[0.985] ${inactiveDisabled}`;
    case 'ghost':
      return `bg-transparent text-sf-muted border border-transparent hover:text-sf-text hover:bg-sf-accent-soft ${inactiveDisabled}`;
    case 'danger':
      return `bg-[var(--sf-crimson-soft)] text-sf-crimson border border-sf-crimson/20 hover:bg-sf-crimson hover:text-white active:scale-[0.985] ${inactiveDisabled}`;
    default:
      return assertNever(variant, 'Unhandled SpacefoldButtonVariant');
  }
}

function sizeClasses(size: SpacefoldButtonSize, iconOnly: boolean): string {
  switch (size) {
    case 'xs':
      return iconOnly ? 'h-7 w-7 text-xs rounded-lg' : 'h-7 px-2.5 text-xs rounded-lg gap-1.5';
    case 'sm':
      return iconOnly ? 'h-8 w-8 text-xs rounded-xl' : 'h-8 px-3 text-xs rounded-xl gap-1.5';
    case 'md':
      return iconOnly ? 'h-9 w-9 text-sm rounded-xl' : 'h-9 px-3.5 text-[13px] rounded-xl gap-2';
    default:
      return assertNever(size, 'Unhandled SpacefoldButtonSize');
  }
}

function iconSizeFor(size: SpacefoldButtonSize): number {
  switch (size) {
    case 'xs':
      return 14;
    case 'sm':
      return 15;
    case 'md':
      return 16;
    default:
      return assertNever(size, 'Unhandled SpacefoldButtonSize');
  }
}

function orbSizeFor(size: SpacefoldButtonSize): number {
  switch (size) {
    case 'xs':
      return 15;
    case 'sm':
      return 17;
    case 'md':
      return 19;
    default:
      return assertNever(size, 'Unhandled SpacefoldButtonSize');
  }
}

export function SpacefoldButton({
  variant = 'secondary',
  size = 'sm',
  loading = false,
  icon,
  disabled,
  className = '',
  type = 'button',
  children,
  ...rest
}: SpacefoldButtonProps): ReactElement {
  const iconOnly = children === undefined || children === null;
  const isDisabled = Boolean(disabled) || loading;

  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      className={`inline-flex items-center justify-center font-medium transition-all duration-150 select-none sf-no-drag disabled:pointer-events-none ${variantClasses(
        variant,
        loading,
      )} ${sizeClasses(size, iconOnly)} ${className}`.trim()}
      {...rest}
    >
      {loading ? (
        <SpacefoldOrb
          size={orbSizeFor(size)}
          inverted={variant === 'primary'}
          tone={variant === 'danger' ? 'crimson' : undefined}
        />
      ) : icon ? (
        <CosmicIcon glyph={icon} size={iconSizeFor(size)} className="shrink-0" />
      ) : null}
      {children !== undefined && children !== null ? <span className="truncate">{children}</span> : null}
    </button>
  );
}
