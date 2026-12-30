import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';

export interface SpacefoldTimeInputProps {
  readonly ariaLabel: string;
  readonly value: string;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly onChange: (value: string) => void;
  readonly onCommit: (value: string) => void;
}

const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES = ['00', '15', '30', '45'] as const;
const QUICK_PRESETS = ['22:00', '23:00', '00:00', '08:00', '08:30', '09:00'] as const;

const HH_MM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseTimeParts(value: string): { readonly hour: string; readonly minute: string } {
  const match = HH_MM_RE.exec(value.trim());
  if (!match) {
    return { hour: '22', minute: '00' };
  }
  return { hour: match[1] ?? '22', minute: match[2] ?? '00' };
}

interface PopoverPosition {
  readonly top: number;
  readonly left: number;
  readonly openUpward: boolean;
}

/**
 * Fully themed `HH:MM` time input + frosted Portal time picker popover.
 * Replaces Chromium's unstyled native `<input type="time">` shadow-DOM picker.
 */
export function SpacefoldTimeInput({
  ariaLabel,
  value,
  disabled = false,
  placeholder = 'HH:MM',
  onChange,
  onCommit,
}: SpacefoldTimeInputProps): ReactElement {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverPosition | null>(null);

  const parts = parseTimeParts(value);

  const updatePosition = useCallback((): void => {
    const anchor = wrapperRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const popoverW = 248;
    const popoverH = 224;
    const spaceBelow = vh - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUpward = spaceBelow < popoverH && spaceAbove > spaceBelow;
    const left = Math.max(8, Math.min(vw - popoverW - 8, rect.right - popoverW));
    const top = openUpward
      ? Math.max(8, rect.top - 6)
      : Math.min(vh - 60, rect.bottom + 6);
    setCoords({ top, left, openUpward });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (
        (wrapperRef.current && target && wrapperRef.current.contains(target)) ||
        (popoverRef.current && target && popoverRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  const applySelectedTime = (next: string, closeAfter = false): void => {
    onChange(next);
    onCommit(next);
    if (closeAfter) {
      setOpen(false);
    }
  };

  const popoverEl =
    open && coords && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={`${ariaLabel}选择器`}
            style={{
              position: 'fixed',
              top: coords.top,
              left: coords.left,
              width: 248,
              transform: coords.openUpward ? 'translateY(-100%)' : undefined,
              zIndex: 80,
            }}
            className="sf-popover space-y-2.5 rounded-xl border border-[var(--sf-border-strong)] p-3 shadow-sf-glass"
          >
            {/* Quick presets */}
            <div className="flex flex-wrap gap-1">
              {QUICK_PRESETS.map((preset) => {
                const active = value.trim() === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => applySelectedTime(preset, true)}
                    className={`rounded-md px-2 py-0.5 font-mono text-[10.5px] sf-tabular transition-colors ${
                      active
                        ? 'bg-sf-accent text-sf-on-accent font-semibold'
                        : 'bg-sf-recessed text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text'
                    }`}
                  >
                    {preset}
                  </button>
                );
              })}
            </div>

            {/* Hours grid */}
            <div className="space-y-1">
              <p className="text-[10px] font-medium text-sf-muted">小时</p>
              <div className="grid grid-cols-6 gap-1">
                {HOURS.map((hour) => {
                  const selected = value.trim().length > 0 && parts.hour === hour;
                  return (
                    <button
                      key={hour}
                      type="button"
                      onClick={() => applySelectedTime(`${hour}:${parts.minute}`)}
                      className={`rounded-md py-1 font-mono text-[10.5px] sf-tabular transition-colors ${
                        selected
                          ? 'bg-sf-accent text-sf-on-accent font-semibold'
                          : 'bg-sf-recessed text-sf-text/85 hover:bg-sf-accent-soft hover:text-sf-text'
                      }`}
                    >
                      {hour}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Minutes row */}
            <div className="flex items-center justify-between gap-2 border-t border-[var(--sf-border-subtle)] pt-2">
              <div className="flex items-center gap-1">
                <span className="mr-1 text-[10px] font-medium text-sf-muted">分钟</span>
                {MINUTES.map((minute) => {
                  const selected = value.trim().length > 0 && parts.minute === minute;
                  return (
                    <button
                      key={minute}
                      type="button"
                      onClick={() => applySelectedTime(`${parts.hour}:${minute}`, true)}
                      className={`rounded-md px-2 py-0.5 font-mono text-[10.5px] sf-tabular transition-colors ${
                        selected
                          ? 'bg-sf-accent text-sf-on-accent font-semibold'
                          : 'bg-sf-recessed text-sf-text/85 hover:bg-sf-accent-soft hover:text-sf-text'
                      }`}
                    >
                      :{minute}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded-md px-1.5 py-0.5 text-[10.5px] text-sf-muted hover:bg-sf-recessed hover:text-sf-text"
              >
                完成
              </button>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <div
        ref={wrapperRef}
        className={`inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2 transition-colors focus-within:border-[var(--sf-border-strong)] ${
          disabled ? 'opacity-50' : ''
        }`}
      >
        <input
          type="text"
          inputMode="numeric"
          aria-label={ariaLabel}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          maxLength={5}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => onChange(e.target.value)}
          onBlur={(e) => onCommit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.currentTarget.blur();
            }
          }}
          className="w-[42px] bg-transparent font-mono text-[11px] text-sf-text placeholder:text-sf-muted/50 sf-tabular focus:outline-none disabled:cursor-not-allowed"
        />
        <button
          type="button"
          aria-label={`选择${ariaLabel}`}
          aria-expanded={open}
          disabled={disabled}
          onClick={() => {
            if (!disabled) setOpen((prev) => !prev);
          }}
          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-sf-muted transition-colors hover:text-sf-text disabled:cursor-not-allowed"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-3 w-3"
          >
            <circle cx="8" cy="8" r="5.5" />
            <path d="M8 5.2V8.2L10.2 9.5" />
          </svg>
        </button>
      </div>
      {popoverEl}
    </>
  );
}
