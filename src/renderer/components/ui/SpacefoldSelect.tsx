import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';

export interface SpacefoldSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
  readonly swatch?: { readonly bg: string; readonly fg?: string };
  readonly previewStyle?: CSSProperties;
  readonly disabled?: boolean;
}

export interface SpacefoldSelectProps<T extends string = string> {
  readonly id?: string;
  readonly ariaLabel?: string;
  readonly value: T;
  readonly options: readonly SpacefoldSelectOption<T>[];
  readonly onChange: (value: T) => void;
  readonly disabled?: boolean;
  readonly variant?: 'pill' | 'field';
  readonly size?: 'sm' | 'md';
  readonly align?: 'left' | 'right';
  readonly className?: string;
  readonly menuMinWidth?: number;
}

interface PopoverCoords {
  readonly top: number;
  readonly left: number;
  readonly minWidth: number;
  readonly openUpward: boolean;
}

function CheckMarkSvg(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 12 12"
      fill="none"
      className="h-3 w-3 shrink-0 text-sf-accent"
    >
      <path
        d="M2.5 6.25L5 8.75L9.5 3.5"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function DualColorSwatch({
  bg,
  fg,
}: {
  readonly bg: string;
  readonly fg?: string;
}): ReactElement {
  return (
    <span
      aria-hidden="true"
      className="relative inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-[4px] border border-[var(--sf-border-strong)]"
      style={{ backgroundColor: bg }}
    >
      {fg ? (
        <span
          className="h-1.5 w-1.5 rounded-full"
          style={{ backgroundColor: fg }}
        />
      ) : null}
    </span>
  );
}

/**
 * Fully themed Spacefold dropdown select rendered via Portal.
 * Replaces jarring OS-native `<select>` popups across Dark & Light themes while supporting
 * full keyboard navigation, viewport clamping, font previews, and color swatches.
 */
export function SpacefoldSelect<T extends string = string>({
  id,
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  variant = 'pill',
  size = 'md',
  align = 'right',
  className = '',
  menuMinWidth = 176,
}: SpacefoldSelectProps<T>): ReactElement {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  const selectedIndex = useMemo(
    () => options.findIndex((item) => item.value === value),
    [options, value],
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : options[0];

  const updatePosition = useCallback((): void => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const estimatedHeight = Math.min(280, options.length * 34 + 12);
    const spaceBelow = vh - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;

    const minWidth = Math.max(menuMinWidth, Math.round(rect.width));
    let left = align === 'right' ? rect.right - minWidth : rect.left;
    left = Math.max(8, Math.min(vw - minWidth - 8, left));

    const top = openUpward
      ? Math.max(8, rect.top - 6)
      : Math.min(vh - 48, rect.bottom + 6);

    setCoords({ top, left, minWidth, openUpward });
  }, [align, menuMinWidth, options.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    setHighlightedIndex(selectedIndex >= 0 ? selectedIndex : 0);

    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (
        (triggerRef.current && target && triggerRef.current.contains(target)) ||
        (menuRef.current && target && menuRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    const handleRelayout = (): void => {
      updatePosition();
    };

    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleRelayout);
    window.addEventListener('scroll', handleRelayout, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleRelayout);
      window.removeEventListener('scroll', handleRelayout, true);
    };
  }, [open, selectedIndex, updatePosition]);

  const selectOption = useCallback(
    (option: SpacefoldSelectOption<T>): void => {
      if (option.disabled) return;
      setOpen(false);
      if (option.value !== value) {
        onChange(option.value);
      }
      triggerRef.current?.focus();
    },
    [onChange, value],
  );

  const moveHighlight = (delta: 1 | -1): void => {
    if (options.length === 0) return;
    let next = highlightedIndex < 0 ? Math.max(0, selectedIndex) : highlightedIndex;
    for (let step = 0; step < options.length; step++) {
      next = (next + delta + options.length) % options.length;
      if (!options[next]?.disabled) {
        setHighlightedIndex(next);
        return;
      }
    }
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        moveHighlight(1);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        moveHighlight(-1);
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else if (highlightedIndex >= 0) {
        const opt = options[highlightedIndex];
        if (opt) selectOption(opt);
      }
    }
  };

  const triggerVariantClass =
    variant === 'pill'
      ? `inline-flex items-center justify-between gap-2 rounded-full border border-[var(--sf-border)] bg-sf-elevated ${
          size === 'sm' ? 'py-1 pl-3 pr-2.5 text-[11px]' : 'py-1.5 pl-3.5 pr-2.5 text-xs'
        } font-medium text-sf-text hover:border-[var(--sf-border-strong)]`
      : `sf-input inline-flex w-full items-center justify-between gap-2 ${
          size === 'sm' ? 'rounded-lg px-2 py-1 text-[11px]' : 'rounded-xl px-3 py-2 text-xs'
        } text-left`;

  const menuEl =
    open && coords && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel}
            style={{
              position: 'fixed',
              top: coords.top,
              left: coords.left,
              minWidth: coords.minWidth,
              transform: coords.openUpward ? 'translateY(-100%)' : undefined,
              zIndex: 80,
            }}
            className="sf-popover max-h-72 overflow-y-auto rounded-xl border border-[var(--sf-border-strong)] p-1 shadow-sf-glass"
          >
            {options.map((option, idx) => {
              const isSelected = option.value === value;
              const isHighlighted = idx === highlightedIndex;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={option.disabled}
                  onMouseEnter={() => setHighlightedIndex(idx)}
                  onMouseDown={(e) => {
                    // Prevent trigger blur flicker before selection commits
                    e.preventDefault();
                  }}
                  onClick={() => selectOption(option)}
                  className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                    isHighlighted
                      ? 'bg-sf-accent-soft text-sf-text'
                      : isSelected
                        ? 'text-sf-text'
                        : 'text-sf-text/85 hover:bg-sf-accent-soft hover:text-sf-text'
                  } disabled:cursor-not-allowed disabled:opacity-40`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {option.swatch ? (
                      <DualColorSwatch bg={option.swatch.bg} fg={option.swatch.fg} />
                    ) : null}
                    <span className="truncate font-medium" style={option.previewStyle}>
                      {option.label}
                    </span>
                  </span>
                  {isSelected ? <CheckMarkSvg /> : <span className="h-3 w-3 shrink-0" />}
                </button>
              );
            })}
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
        className={`transition-colors focus:border-[var(--sf-border-strong)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 ${triggerVariantClass} ${className}`.trim()}
      >
        <span className="flex min-w-0 items-center gap-2">
          {selectedOption?.swatch ? (
            <DualColorSwatch bg={selectedOption.swatch.bg} fg={selectedOption.swatch.fg} />
          ) : null}
          <span className="truncate" style={selectedOption?.previewStyle}>
            {selectedOption?.label ?? value}
          </span>
        </span>
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          fill="none"
          className={`h-3 w-3 shrink-0 text-sf-muted transition-transform duration-150 ${
            open ? 'rotate-180 text-sf-text' : ''
          }`}
        >
          <path
            d="M3 4.5L6 7.5L9 4.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {menuEl}
    </>
  );
}
