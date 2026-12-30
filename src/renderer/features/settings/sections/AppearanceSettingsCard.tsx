import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  DARK_THEME_PRESETS,
  DEFAULT_APPEARANCE_PREFERENCES,
  DEFAULT_SSH_FONT_SIZE,
  UI_FONT_FAMILIES,
  UI_ZOOM_OPTIONS,
  isDefaultAppearance,
  normalizeHexColor,
  type DarkThemePreset,
  type ThemeMode,
  type UiAppearancePatch,
  type UiFontFamily,
} from '../../../../shared/appearance';
import { applyAppearanceToDocument } from '../../../lib/theme';

export interface AppearanceSettingsCardProps {
  readonly theme: ThemeMode;
  readonly darkPreset: DarkThemePreset;
  readonly darkBgColor: string;
  readonly darkFgColor: string;
  readonly uiFontFamily: UiFontFamily;
  readonly uiZoomFactor: number;
  readonly sshFontSize: number;
  readonly onChangeTheme: (theme: ThemeMode) => Promise<void>;
  readonly onUpdateAppearance?: (patch: UiAppearancePatch) => Promise<void>;
  readonly onChangeSshFontSize?: (size: number) => Promise<void>;
}

const THEME_MODE_ITEMS: readonly {
  readonly id: ThemeMode;
  readonly label: string;
  readonly ariaLabel: string;
}[] = [
  { id: 'dark', label: '深色', ariaLabel: '深空暗夜' },
  { id: 'light', label: '浅色', ariaLabel: '星昼浅色' },
  { id: 'system', label: '跟随系统', ariaLabel: '跟随系统' },
];

const COLOR_IPC_THROTTLE_MS = 120;

function stripLeadingHash(hex: string): string {
  return hex.trim().replace(/^#+/, '').toUpperCase();
}

function SelectChevron(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 12 12"
      fill="none"
      className="pointer-events-none absolute right-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-sf-muted"
    >
      <path
        d="M3 4.5L6 7.5L9 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface ColorPillControlProps {
  readonly value: string;
  readonly pickerAriaLabel: string;
  readonly inputAriaLabel: string;
  readonly disabled: boolean;
  readonly onPreview: (hex: string) => void;
  readonly onCommit: (hex: string) => void;
}

function ColorPillControl({
  value,
  pickerAriaLabel,
  inputAriaLabel,
  disabled,
  onPreview,
  onCommit,
}: ColorPillControlProps): ReactElement {
  const [draft, setDraft] = useState<string>(() => stripLeadingHash(value));
  const lastCommitMsRef = useRef<number>(0);
  const lastSubmittedHexRef = useRef<string>(value.toUpperCase());
  const trailingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingHexRef = useRef<string | null>(null);

  useEffect(() => {
    const normalizedProp = value.toUpperCase();
    setDraft(stripLeadingHash(normalizedProp));
    // External change (e.g. switching preset or clicking Reset) cancels any pending throttled drag write
    if (normalizedProp !== lastSubmittedHexRef.current) {
      if (trailingTimerRef.current !== null) {
        clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = null;
      }
      pendingHexRef.current = null;
      lastSubmittedHexRef.current = normalizedProp;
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

  const handlePickerChange = (rawValue: string): void => {
    const normalized = normalizeHexColor(rawValue);
    if (!normalized) {
      return;
    }
    setDraft(stripLeadingHash(normalized));
    onPreview(normalized);
    scheduleThrottledCommit(normalized);
  };

  const handleTextChange = (rawValue: string): void => {
    const cleaned = rawValue.replace(/^#+/, '').replace(/[^0-9A-Fa-f]/g, '').slice(0, 6).toUpperCase();
    setDraft(cleaned);
    if (cleaned.length === 6) {
      const normalized = `#${cleaned}`;
      lastSubmittedHexRef.current = normalized;
      onPreview(normalized);
      onCommit(normalized);
    }
  };

  const handleTextBlurOrEnter = (): void => {
    flushPendingCommit();
    const normalized = normalizeHexColor(draft);
    if (normalized) {
      setDraft(stripLeadingHash(normalized));
      if (normalized !== value.toUpperCase()) {
        lastSubmittedHexRef.current = normalized;
        onCommit(normalized);
      }
    } else {
      setDraft(stripLeadingHash(value));
    }
  };

  return (
    <div className="inline-flex items-center gap-2 rounded-full border border-[var(--sf-border)] bg-sf-elevated py-1 pl-2.5 pr-3 transition-colors focus-within:border-[var(--sf-border-strong)]">
      <label className="relative flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center">
        <span
          aria-hidden="true"
          className="h-4 w-4 rounded-[5px] border border-[var(--sf-border-strong)] shadow-inner"
          style={{ backgroundColor: value }}
        />
        <input
          type="color"
          aria-label={pickerAriaLabel}
          value={value}
          disabled={disabled}
          onChange={(e) => handlePickerChange(e.target.value)}
          onBlur={flushPendingCommit}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
        />
      </label>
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
  );
}

export function AppearanceSettingsCard({
  theme,
  darkPreset,
  darkBgColor,
  darkFgColor,
  uiFontFamily,
  uiZoomFactor,
  sshFontSize,
  onChangeTheme,
  onUpdateAppearance,
  onChangeSshFontSize,
}: AppearanceSettingsCardProps): ReactElement {
  const isDefault = isDefaultAppearance({
    theme,
    darkPreset,
    darkBgColor,
    darkFgColor,
    uiFontFamily,
    uiZoomFactor,
    sshFontSize,
  });

  const handleResetDefaults = (): void => {
    if (theme !== 'dark') {
      void onChangeTheme('dark');
    }
    if (onUpdateAppearance) {
      void onUpdateAppearance({
        darkPreset: DEFAULT_APPEARANCE_PREFERENCES.darkPreset,
        darkBgColor: DEFAULT_APPEARANCE_PREFERENCES.darkBgColor,
        darkFgColor: DEFAULT_APPEARANCE_PREFERENCES.darkFgColor,
        uiFontFamily: DEFAULT_APPEARANCE_PREFERENCES.uiFontFamily,
        uiZoomFactor: DEFAULT_APPEARANCE_PREFERENCES.uiZoomFactor,
      });
    }
    if (onChangeSshFontSize && sshFontSize !== DEFAULT_SSH_FONT_SIZE) {
      void onChangeSshFontSize(DEFAULT_SSH_FONT_SIZE);
    }
  };

  const appearanceDisabled = !onUpdateAppearance;

  return (
    <section aria-label="外观与排版" className="space-y-4">
      {/* Group 1: Appearance & Dark Palette (Codex / macOS grouped rows) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-xs font-semibold tracking-tight text-sf-text">外观与配色</h2>
          {!isDefault ? (
            <button
              type="button"
              onClick={handleResetDefaults}
              className="rounded-md px-2 py-0.5 text-[11px] font-medium text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text"
            >
              恢复默认
            </button>
          ) : null}
        </div>

        <div className="overflow-hidden rounded-xl border border-[var(--sf-border)] bg-sf-surface shadow-sf-card divide-y divide-[var(--sf-border-subtle)]">
          {/* Row: Theme Mode */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="text-xs font-medium text-sf-text">外观模式</span>
            <div
              role="radiogroup"
              aria-label="外观主题选择"
              className="inline-flex items-center rounded-full border border-[var(--sf-border)] bg-sf-recessed p-0.5"
            >
              {THEME_MODE_ITEMS.map((item) => {
                const selected = theme === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={item.ariaLabel}
                    onClick={() => void onChangeTheme(item.id)}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-all duration-150 ${
                      selected
                        ? 'bg-sf-elevated text-sf-text shadow-sm'
                        : 'text-sf-muted hover:text-sf-text'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Row: Dark Theme Preset */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="flex items-center gap-2">
              <label htmlFor="sf-dark-preset-select" className="text-xs font-medium text-sf-text">
                深色预设
              </label>
              {theme === 'light' ? (
                <span className="rounded-full bg-sf-recessed px-2 py-0.5 text-[10px] text-sf-muted">
                  深色生效
                </span>
              ) : null}
            </div>
            <div className="relative">
              <select
                id="sf-dark-preset-select"
                aria-label="深色主题预设"
                value={darkPreset}
                disabled={appearanceDisabled}
                onChange={(e) => {
                  const nextPreset = e.target.value as DarkThemePreset;
                  void onUpdateAppearance?.({ darkPreset: nextPreset });
                }}
                className="appearance-none cursor-pointer rounded-full border border-[var(--sf-border)] bg-sf-elevated py-1.5 pl-3.5 pr-8 text-xs font-medium text-sf-text transition-colors hover:border-[var(--sf-border-strong)] focus:border-[var(--sf-border-strong)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
              >
                {DARK_THEME_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
                <option value="custom">自定义</option>
              </select>
              <SelectChevron />
            </div>
          </div>

          {/* Row: Dark Background Color */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="text-xs font-medium text-sf-text">背景</span>
            <ColorPillControl
              value={darkBgColor}
              pickerAriaLabel="选择背景颜色"
              inputAriaLabel="背景色十六进制值"
              disabled={appearanceDisabled}
              onPreview={(hex) =>
                applyAppearanceToDocument({
                  darkBgColor: hex,
                  darkFgColor,
                  uiFontFamily,
                })
              }
              onCommit={(hex) => void onUpdateAppearance?.({ darkBgColor: hex })}
            />
          </div>

          {/* Row: Dark Foreground Color */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="text-xs font-medium text-sf-text">前景</span>
            <ColorPillControl
              value={darkFgColor}
              pickerAriaLabel="选择前景颜色"
              inputAriaLabel="前景色十六进制值"
              disabled={appearanceDisabled}
              onPreview={(hex) =>
                applyAppearanceToDocument({
                  darkBgColor,
                  darkFgColor: hex,
                  uiFontFamily,
                })
              }
              onCommit={(hex) => void onUpdateAppearance?.({ darkFgColor: hex })}
            />
          </div>
        </div>
      </div>

      {/* Group 2: Typography & Scale */}
      <div className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-xs font-semibold tracking-tight text-sf-text">字体与排版</h2>
        </div>

        <div className="overflow-hidden rounded-xl border border-[var(--sf-border)] bg-sf-surface shadow-sf-card divide-y divide-[var(--sf-border-subtle)]">
          {/* Row: UI Font Family */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <label htmlFor="sf-ui-font-select" className="text-xs font-medium text-sf-text">
              界面字体
            </label>
            <div className="relative">
              <select
                id="sf-ui-font-select"
                aria-label="界面字体选择"
                value={uiFontFamily}
                disabled={appearanceDisabled}
                onChange={(e) => {
                  const nextFont = e.target.value as UiFontFamily;
                  void onUpdateAppearance?.({ uiFontFamily: nextFont });
                }}
                className="appearance-none cursor-pointer rounded-full border border-[var(--sf-border)] bg-sf-elevated py-1.5 pl-3.5 pr-8 text-xs font-medium text-sf-text transition-colors hover:border-[var(--sf-border-strong)] focus:border-[var(--sf-border-strong)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
              >
                {UI_FONT_FAMILIES.map((font) => (
                  <option key={font.id} value={font.id}>
                    {font.label}
                  </option>
                ))}
              </select>
              <SelectChevron />
            </div>
          </div>

          {/* Row: UI Font Size / Zoom Scale */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="text-xs font-medium text-sf-text">界面字号</span>
            <div
              role="radiogroup"
              aria-label="界面字号缩放"
              className="inline-flex items-center rounded-full border border-[var(--sf-border)] bg-sf-recessed p-0.5"
            >
              {UI_ZOOM_OPTIONS.map((option) => {
                const selected = Math.abs(uiZoomFactor - option.value) < 0.005;
                return (
                  <button
                    key={option.label}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={appearanceDisabled}
                    onClick={() => void onUpdateAppearance?.({ uiZoomFactor: option.value })}
                    className={`rounded-full px-2.5 py-1 font-mono text-[11px] font-medium sf-tabular transition-all duration-150 disabled:cursor-not-allowed disabled:opacity-50 ${
                      selected
                        ? 'bg-sf-elevated text-sf-text shadow-sm'
                        : 'text-sf-muted hover:text-sf-text'
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Row: Terminal Font Size */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="text-xs font-medium text-sf-text">终端字号</span>
            <div className="inline-flex items-center rounded-full border border-[var(--sf-border)] bg-sf-elevated p-0.5">
              <button
                type="button"
                disabled={!onChangeSshFontSize || sshFontSize <= 10}
                aria-label="减小默认终端字号"
                onClick={() => void onChangeSshFontSize?.(Math.max(10, sshFontSize - 1))}
                className="flex h-6 w-7 items-center justify-center rounded-full text-xs font-semibold text-sf-text transition-colors hover:bg-sf-recessed disabled:cursor-not-allowed disabled:opacity-40"
              >
                −
              </button>
              <span className="min-w-[46px] text-center font-mono text-xs font-medium text-sf-text sf-tabular">
                {sshFontSize}px
              </span>
              <button
                type="button"
                disabled={!onChangeSshFontSize || sshFontSize >= 24}
                aria-label="增大默认终端字号"
                onClick={() => void onChangeSshFontSize?.(Math.min(24, sshFontSize + 1))}
                className="flex h-6 w-7 items-center justify-center rounded-full text-xs font-semibold text-sf-text transition-colors hover:bg-sf-recessed disabled:cursor-not-allowed disabled:opacity-40"
              >
                +
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
