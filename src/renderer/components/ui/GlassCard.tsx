import type { ReactElement, ReactNode } from 'react';
import { assertNever } from '../../lib/exhaustive';

export type GlassCardVariant = 'surface' | 'elevated' | 'glass' | 'recessed';
export type GlassCardPadding = 'none' | 'sm' | 'md' | 'lg';

export interface GlassCardProps {
  readonly variant?: GlassCardVariant;
  readonly padding?: GlassCardPadding;
  readonly header?: ReactNode;
  readonly footer?: ReactNode;
  readonly className?: string;
  readonly bodyClassName?: string;
  readonly children: ReactNode;
}

function variantClasses(variant: GlassCardVariant): string {
  switch (variant) {
    case 'surface':
      return 'bg-sf-surface backdrop-blur-xl border border-[var(--sf-border)] shadow-sf-card';
    case 'elevated':
      return 'bg-sf-elevated backdrop-blur-xl border border-[var(--sf-border)] shadow-sf-card';
    case 'glass':
      return 'sf-glass border border-[var(--sf-border-strong)] shadow-sf-glass';
    case 'recessed':
      return 'bg-sf-recessed border border-[var(--sf-border-subtle)]';
    default:
      return assertNever(variant, 'Unhandled GlassCardVariant');
  }
}

function paddingClasses(padding: GlassCardPadding): string {
  switch (padding) {
    case 'none':
      return '';
    case 'sm':
      return 'p-3';
    case 'md':
      return 'p-4';
    case 'lg':
      return 'p-5';
    default:
      return assertNever(padding, 'Unhandled GlassCardPadding');
  }
}

export function GlassCard({
  variant = 'surface',
  padding = 'md',
  header,
  footer,
  className = '',
  bodyClassName = '',
  children,
}: GlassCardProps): ReactElement {
  const pad = paddingClasses(padding);
  return (
    <section
      className={`rounded-2xl transition-all duration-200 ${variantClasses(variant)} ${
        header || footer ? '' : pad
      } ${className}`.trim()}
    >
      {header ? (
        <div className="shrink-0 border-b border-[var(--sf-border-subtle)] px-4 py-3">{header}</div>
      ) : null}
      {header || footer ? (
        <div className={`${pad} ${bodyClassName}`.trim()}>{children}</div>
      ) : (
        children
      )}
      {footer ? (
        <div className="shrink-0 border-t border-[var(--sf-border-subtle)] px-4 py-3">{footer}</div>
      ) : null}
    </section>
  );
}
