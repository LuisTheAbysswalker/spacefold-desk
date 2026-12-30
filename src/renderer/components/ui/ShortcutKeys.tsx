import type { ReactElement } from 'react';
import { formatShortcutLabel } from '../../lib/shortcuts';

export type ShortcutGlyphKind = 'cmd' | 'shift' | 'alt' | 'ctrl' | 'enter';

export type ShortcutToken =
  | { readonly type: 'glyph'; readonly kind: ShortcutGlyphKind; readonly symbol: string }
  | { readonly type: 'text'; readonly value: string };

const SYMBOL_TO_KIND: Readonly<Record<string, ShortcutGlyphKind>> = {
  '⌘': 'cmd',
  '⇧': 'shift',
  '⌥': 'alt',
  '⌃': 'ctrl',
  '↵': 'enter',
};

/**
 * Splits either an Electron accelerator (`CommandOrControl+Shift+S`) or an already-formatted
 * shortcut string (`⌘⇧S`, `⌘1`, `⌘↵`) into ordered modifier-glyph & key-label tokens.
 */
export function parseShortcutTokens(
  shortcut: string,
  options?: { readonly formatted?: boolean },
): ShortcutToken[] {
  const formatted = options?.formatted
    ? shortcut
    : /[+\s]/.test(shortcut) || /^(?:cmd|ctrl|alt|opt|shift|super|meta|command)/i.test(shortcut)
      ? formatShortcutLabel(shortcut)
      : shortcut;

  const tokens: ShortcutToken[] = [];
  let textBuffer = '';

  const flushText = (): void => {
    if (textBuffer.length > 0) {
      tokens.push({ type: 'text', value: textBuffer });
      textBuffer = '';
    }
  };

  for (const ch of Array.from(formatted)) {
    const kind = SYMBOL_TO_KIND[ch];
    if (kind) {
      flushText();
      tokens.push({ type: 'glyph', kind, symbol: ch });
    } else {
      textBuffer += ch;
    }
  }
  flushText();
  return tokens;
}

function ShortcutGlyphSvg({ kind }: { readonly kind: ShortcutGlyphKind }): ReactElement {
  return (
    <svg
      aria-hidden="true"
      data-shortcut-glyph={kind}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-[1.08em] w-[1.08em] shrink-0"
    >
      {kind === 'shift' ? (
        <path d="M8 2.5L13.5 8.25H10.5V13.25H5.5V8.25H2.5L8 2.5Z" />
      ) : kind === 'cmd' ? (
        <path d="M5.75 5.75V4.25a1.5 1.5 0 1 0-1.5 1.5h7.5a1.5 1.5 0 1 0-1.5-1.5v7.5a1.5 1.5 0 1 0 1.5-1.5h-7.5a1.5 1.5 0 1 0 1.5 1.5V5.75Z" />
      ) : kind === 'alt' ? (
        <path d="M2.5 4.25H5.75L10.25 11.75H13.5M9.75 4.25H13.5" />
      ) : kind === 'ctrl' ? (
        <path d="M3.25 10.25L8 4.75L12.75 10.25" />
      ) : (
        <path d="M12.75 3.75V8.5a1.5 1.5 0 0 1-1.5 1.5H3.5M6.25 7.25L3.5 10L6.25 12.75" />
      )}
    </svg>
  );
}

export interface ShortcutKeysProps {
  /** Electron accelerator (`CommandOrControl+Shift+S`) or pre-formatted label (`⌘⇧S`, `⌘1`). */
  readonly shortcut: string;
  /** Set true if `shortcut` is already a formatted display string and should not run through `formatShortcutLabel`. */
  readonly formatted?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

/**
 * Renders keyboard shortcuts with a unified, optically aligned 16x16 vector glyph family
 * (`⌘`, `⇧`, `⌥`, `⌃`, `↵`) so Shift and Command share identical stroke weight, cap height,
 * and baseline across every font family (while preserving screen-reader & copyable Unicode text).
 */
export function ShortcutKeys({
  shortcut,
  formatted = false,
  className = '',
  testId,
}: ShortcutKeysProps): ReactElement {
  const tokens = parseShortcutTokens(shortcut, { formatted });
  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center gap-[2.5px] font-sans font-medium leading-none tracking-[0.01em] align-middle ${className}`.trim()}
    >
      {tokens.map((token, index) =>
        token.type === 'glyph' ? (
          <span
            key={`${token.kind}-${index}`}
            className="inline-flex items-center justify-center leading-none"
          >
            <span className="sr-only">{token.symbol}</span>
            <ShortcutGlyphSvg kind={token.kind} />
          </span>
        ) : (
          <span key={`t-${index}`} className="leading-none">
            {token.value}
          </span>
        ),
      )}
    </span>
  );
}
