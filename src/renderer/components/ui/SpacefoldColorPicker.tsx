import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';
import { normalizeHexColor, parseHexRgb, rgbToHex } from '../../../shared/appearance';

export interface SpacefoldColorPickerProps {
  readonly value: string;
  readonly pickerAriaLabel: string;
  readonly inputAriaLabel: string;
  readonly swatches: readonly string[];
  readonly disabled?: boolean;
  readonly onPreview: (hex: string) => void;
  readonly onCommit: (hex: string) => void;
}

interface HsvColor {
  readonly h: number; // 0..360
  readonly s: number; // 0..1
  readonly v: number; // 0..1
}

function hexToHsv(hex: string): HsvColor {
  const { r, g, b } = parseHexRgb(hex);
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  if (delta > 0.00001) {
    if (max === rn) {
      h = 60 * (((gn - bn) / delta) % 6);
    } else if (max === gn) {
      h = 60 * ((bn - rn) / delta + 2);
    } else {
      h = 60 * ((rn - gn) / delta + 4);
    }
  }
  if (h < 0) h += 360;

  const s = max <= 0.00001 ? 0 : delta / max;
  return { h, s, v: max };
}

function hsvToHex(hsv: HsvColor): string {
  const h = ((hsv.h % 360) + 360) % 360;
  const s = Math.max(0, Math.min(1, hsv.s));
  const v = Math.max(0, Math.min(1, hsv.v));
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;

  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) {
    r1 = c;
    g1 = x;
  } else if (h < 120) {
    r1 = x;
    g1 = c;
  } else if (h < 180) {
    g1 = c;
    b1 = x;
  } else if (h < 240) {
    g1 = x;
    b1 = c;
  } else if (h < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }

  return rgbToHex({
    r: (r1 + m) * 255,
    g: (g1 + m) * 255,
    b: (b1 + m) * 255,
  });
}

function stripLeadingHash(hex: string): string {
  return hex.trim().replace(/^#+/, '').toUpperCase();
}

const COLOR_IPC_THROTTLE_MS = 120;

interface PopoverPosition {
  readonly top: number;
  readonly left: number;
  readonly openUpward: boolean;
}

/**
 * Custom Spacefold-themed Color Pill + Floating HSV Spectrum Popover.
 * Eliminates macOS native `NSColorPanel` chrome mismatch while supporting silky 60fps
 * live preview, throttled persistence, quick swatches, and direct `#RRGGBB` editing.
 */
export function SpacefoldColorPicker({
  value,
  pickerAriaLabel,
  inputAriaLabel,
  swatches,
  disabled = false,
  onPreview,
  onCommit,
}: SpacefoldColorPickerProps): ReactElement {
  const pillRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const svAreaRef = useRef<HTMLDivElement | null>(null);
  const hueTrackRef = useRef<HTMLDivElement | null>(null);
  const svDraggingRef = useRef<boolean>(false);
  const hueDraggingRef = useRef<boolean>(false);

  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverPosition | null>(null);
  const [draft, setDraft] = useState<string>(() => stripLeadingHash(value));
  const [hsv, setHsv] = useState<HsvColor>(() => hexToHsv(value));
  const hsvRef = useRef<HsvColor>(hsv);
  hsvRef.current = hsv;

  const lastCommitMsRef = useRef<number>(0);
  const lastSubmittedHexRef = useRef<string>(value.toUpperCase());
  const trailingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingHexRef = useRef<string | null>(null);

  useEffect(() => {
    const normalizedProp = value.toUpperCase();
    setDraft(stripLeadingHash(normalizedProp));
    if (normalizedProp !== lastSubmittedHexRef.current) {
      if (trailingTimerRef.current !== null) {
        clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = null;
      }
      pendingHexRef.current = null;
      lastSubmittedHexRef.current = normalizedProp;
      setHsv(hexToHsv(normalizedProp));
    }
  }, [value]);

  useEffect(() => {
    return () => {
      if (trailingTimerRef.current !== null) {
        clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = null;
      }
    };
  }, []);

  const scheduleThrottledCommit = useCallback(
    (hex: string): void => {
      const now = Date.now();
      const elapsed = now - lastCommitMsRef.current;
      if (elapsed >= COLOR_IPC_THROTTLE_MS) {
        if (trailingTimerRef.current !== null) {
          clearTimeout(trailingTimerRef.current);
          trailingTimerRef.current = null;
        }
        pendingHexRef.current = null;
        lastCommitMsRef.current = now;
        lastSubmittedHexRef.current = hex;
        onCommit(hex);
        return;
      }
      pendingHexRef.current = hex;
      if (trailingTimerRef.current === null) {
        trailingTimerRef.current = setTimeout(() => {
          trailingTimerRef.current = null;
          const next = pendingHexRef.current;
          pendingHexRef.current = null;
          if (next) {
            lastCommitMsRef.current = Date.now();
            lastSubmittedHexRef.current = next;
            onCommit(next);
          }
        }, COLOR_IPC_THROTTLE_MS - elapsed);
      }
    },
    [onCommit],
  );

  const flushPendingCommit = useCallback((): void => {
    if (trailingTimerRef.current !== null) {
      clearTimeout(trailingTimerRef.current);
      trailingTimerRef.current = null;
    }
    const next = pendingHexRef.current;
    pendingHexRef.current = null;
    if (next) {
      lastCommitMsRef.current = Date.now();
      lastSubmittedHexRef.current = next;
      onCommit(next);
    }
  }, [onCommit]);

  const applyInteractiveHsv = useCallback(
    (nextHsv: HsvColor): void => {
      setHsv(nextHsv);
      const hex = hsvToHex(nextHsv);
      setDraft(stripLeadingHash(hex));
      onPreview(hex);
      scheduleThrottledCommit(hex);
    },
    [onPreview, scheduleThrottledCommit],
  );

  const updatePosition = useCallback((): void => {
    const anchor = pillRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const popoverW = 240;
    const popoverH = 248;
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
    setHsv(hexToHsv(value));
    updatePosition();
  }, [open, updatePosition, value]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (
        (pillRef.current && target && pillRef.current.contains(target)) ||
        (popoverRef.current && target && popoverRef.current.contains(target))
      ) {
        return;
      }
      flushPendingCommit();
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        flushPendingCommit();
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
  }, [open, flushPendingCommit, updatePosition]);

  const updateSvFromClient = (clientX: number, clientY: number): void => {
    const area = svAreaRef.current;
    if (!area) return;
    const rect = area.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const s = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const v = Math.max(0, Math.min(1, 1 - (clientY - rect.top) / rect.height));
    applyInteractiveHsv({ h: hsvRef.current.h, s, v });
  };

  const updateHueFromClient = (clientX: number): void => {
    const track = hueTrackRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    applyInteractiveHsv({ h: ratio * 360, s: hsvRef.current.s, v: hsvRef.current.v });
  };

  const handleSvPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault();
    svDraggingRef.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    updateSvFromClient(e.clientX, e.clientY);
  };

  const handleSvPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!svDraggingRef.current) return;
    updateSvFromClient(e.clientX, e.clientY);
  };

  const handleSvPointerEnd = (): void => {
    if (!svDraggingRef.current) return;
    svDraggingRef.current = false;
    flushPendingCommit();
  };

  const handleHuePointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault();
    hueDraggingRef.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    updateHueFromClient(e.clientX);
  };

  const handleHuePointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!hueDraggingRef.current) return;
    updateHueFromClient(e.clientX);
  };

  const handleHuePointerEnd = (): void => {
    if (!hueDraggingRef.current) return;
    hueDraggingRef.current = false;
    flushPendingCommit();
  };

  const handleTextChange = (rawValue: string): void => {
    const cleaned = rawValue
      .replace(/^#+/, '')
      .replace(/[^0-9A-Fa-f]/g, '')
      .slice(0, 6)
      .toUpperCase();
    setDraft(cleaned);
    if (cleaned.length === 6) {
      const normalized = `#${cleaned}`;
      lastSubmittedHexRef.current = normalized;
      setHsv(hexToHsv(normalized));
      onPreview(normalized);
      onCommit(normalized);
    }
  };

  const handleTextBlurOrEnter = (): void => {
    flushPendingCommit();
    const normalized = normalizeHexColor(draft);
    if (normalized) {
      setDraft(stripLeadingHash(normalized));
      setHsv(hexToHsv(normalized));
      if (normalized !== value.toUpperCase()) {
        lastSubmittedHexRef.current = normalized;
        onCommit(normalized);
      }
    } else {
      setDraft(stripLeadingHash(value));
    }
  };

  const handlePickSwatch = (swatchHex: string): void => {
    const normalized = normalizeHexColor(swatchHex);
    if (!normalized) return;
    if (trailingTimerRef.current !== null) {
      clearTimeout(trailingTimerRef.current);
      trailingTimerRef.current = null;
    }
    pendingHexRef.current = null;
    lastSubmittedHexRef.current = normalized;
    setDraft(stripLeadingHash(normalized));
    setHsv(hexToHsv(normalized));
    onPreview(normalized);
    onCommit(normalized);
  };

  const displayHex = normalizeHexColor(draft) ?? value;
  const pureHueCss = `hsl(${Math.round(hsv.h)}deg 100% 50%)`;

  const popoverEl =
    open && coords && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={pickerAriaLabel}
            style={{
              position: 'fixed',
              top: coords.top,
              left: coords.left,
              width: 240,
              transform: coords.openUpward ? 'translateY(-100%)' : undefined,
              zIndex: 80,
            }}
            className="sf-popover space-y-2.5 rounded-xl border border-[var(--sf-border-strong)] p-3 shadow-sf-glass"
          >
            {/* 2D Saturation / Brightness Canvas */}
            <div
              ref={svAreaRef}
              onPointerDown={handleSvPointerDown}
              onPointerMove={handleSvPointerMove}
              onPointerUp={handleSvPointerEnd}
              onPointerCancel={handleSvPointerEnd}
              style={{
                backgroundColor: pureHueCss,
                backgroundImage:
                  'linear-gradient(to top, #000000, transparent), linear-gradient(to right, #FFFFFF, transparent)',
              }}
              className="relative h-32 w-full cursor-crosshair select-none touch-none overflow-hidden rounded-lg border border-[var(--sf-border)]"
            >
              <span
                aria-hidden="true"
                style={{
                  left: `${hsv.s * 100}%`,
                  top: `${(1 - hsv.v) * 100}%`,
                  backgroundColor: displayHex,
                }}
                className="pointer-events-none absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_1px_4px_rgba(0,0,0,0.65)]"
              />
            </div>

            {/* Hue Spectrum Slider */}
            <div
              ref={hueTrackRef}
              onPointerDown={handleHuePointerDown}
              onPointerMove={handleHuePointerMove}
              onPointerUp={handleHuePointerEnd}
              onPointerCancel={handleHuePointerEnd}
              style={{
                background:
                  'linear-gradient(to right, #FF3B30 0%, #FFCC00 17%, #34C759 33%, #32ADE6 50%, #007AFF 67%, #AF52DE 83%, #FF3B30 100%)',
              }}
              className="relative h-3 w-full cursor-ew-resize select-none touch-none rounded-full border border-[var(--sf-border)]"
            >
              <span
                aria-hidden="true"
                style={{
                  left: `${(hsv.h / 360) * 100}%`,
                  backgroundColor: pureHueCss,
                }}
                className="pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_1px_3px_rgba(0,0,0,0.6)]"
              />
            </div>

            {/* Curated Quick Swatches */}
            <div className="grid grid-cols-8 gap-1.5 pt-0.5">
              {swatches.map((hex) => {
                const isActive = hex.toUpperCase() === displayHex.toUpperCase();
                return (
                  <button
                    key={hex}
                    type="button"
                    aria-label={`选择色板 ${hex}`}
                    title={hex}
                    onClick={() => handlePickSwatch(hex)}
                    style={{ backgroundColor: hex }}
                    className={`h-5 w-5 rounded-[5px] border transition-transform hover:scale-110 ${
                      isActive
                        ? 'border-sf-accent ring-1 ring-sf-accent'
                        : 'border-[var(--sf-border-strong)]'
                    }`}
                  />
                );
              })}
            </div>

            {/* Footer Readout */}
            <div className="flex items-center justify-between border-t border-[var(--sf-border-subtle)] pt-2">
              <div className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className="h-3.5 w-3.5 rounded-[4px] border border-[var(--sf-border-strong)]"
                  style={{ backgroundColor: displayHex }}
                />
                <span className="font-mono text-[11px] font-medium text-sf-text sf-tabular">
                  {displayHex}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  flushPendingCommit();
                  setOpen(false);
                }}
                className="rounded-md px-2 py-0.5 text-[11px] font-medium text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text"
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
        ref={pillRef}
        className="inline-flex items-center gap-2 rounded-full border border-[var(--sf-border)] bg-sf-elevated py-1 pl-2.5 pr-3 transition-colors focus-within:border-[var(--sf-border-strong)]"
      >
        <button
          type="button"
          aria-label={pickerAriaLabel}
          aria-expanded={open}
          disabled={disabled}
          onClick={() => {
            if (!disabled) setOpen((prev) => !prev);
          }}
          className="relative flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[5px] border border-[var(--sf-border-strong)] shadow-inner transition-transform hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50"
          style={{ backgroundColor: displayHex }}
        />
        <div className="inline-flex items-center font-mono text-xs text-sf-text">
          <span aria-hidden="true" className="select-none text-sf-muted">
            #
          </span>
          <input
            type="text"
            aria-label={inputAriaLabel}
            value={draft}
            disabled={disabled}
            spellCheck={false}
            autoComplete="off"
            maxLength={7}
            onChange={(e) => handleTextChange(e.target.value)}
            onBlur={handleTextBlurOrEnter}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                setDraft(stripLeadingHash(value));
                e.currentTarget.blur();
              }
            }}
            className="w-[58px] bg-transparent font-mono text-xs font-medium uppercase tracking-wide text-sf-text focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
          />
        </div>
      </div>
      {popoverEl}
    </>
  );
}
