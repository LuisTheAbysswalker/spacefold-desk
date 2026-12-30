import { useMemo, type ReactElement } from 'react';
import {
  DARK_THEME_PRESETS,
  DEFAULT_APPEARANCE_PREFERENCES,
  DEFAULT_SSH_FONT_SIZE,
  UI_FONT_FAMILIES,
  UI_ZOOM_OPTIONS,
  isDefaultAppearance,
  type DarkThemePreset,
  type ThemeMode,
  type UiAppearancePatch,
  type UiFontFamily,
} from '../../../../shared/appearance';
import {
  SpacefoldColorPicker,
  SpacefoldSelect,
  type SpacefoldSelectOption,
} from '../../../components/ui';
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

const DARK_BG_SWATCHES: readonly string[] = [
  '#24273A',
  '#1E1E2E',
  '#1A1B26',
  '#2E3440',
  '#0E1017',
  '#1C1F26',
  '#282C34',
  '#1B222D',
];

const DARK_FG_SWATCHES: readonly string[] = [
  '#F0F4FF',
  '#CAD3F5',
  '#E8EEFF',
  '#E6ECFF',
  '#ECEFF4',
  '#F4F4F7',
  '#DCE4FA',
  '#F2E9DE',
];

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

  const presetOptions = useMemo<readonly SpacefoldSelectOption<DarkThemePreset>[]>(
    () => [
      ...DARK_THEME_PRESETS.map((preset) => ({
        value: preset.id as DarkThemePreset,
        label: preset.label,
        swatch: { bg: preset.bg, fg: preset.fg },
      })),
      {
        value: 'custom',
        label: '自定义',
        swatch: { bg: darkBgColor, fg: darkFgColor },
      },
    ],
    [darkBgColor, darkFgColor],
  );

  const fontOptions = useMemo<readonly SpacefoldSelectOption<UiFontFamily>[]>(
    () =>
      UI_FONT_FAMILIES.map((font) => ({
        value: font.id,
        label: font.label,
        previewStyle: { fontFamily: font.cssStack },
      })),
    [],
  );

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
            <SpacefoldSelect
              id="sf-dark-preset-select"
              ariaLabel="深色主题预设"
              value={darkPreset}
              options={presetOptions}
              disabled={appearanceDisabled}
              variant="pill"
              align="right"
              menuMinWidth={196}
              onChange={(nextPreset) => void onUpdateAppearance?.({ darkPreset: nextPreset })}
            />
          </div>

          {/* Row: Dark Background Color */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="text-xs font-medium text-sf-text">背景</span>
            <SpacefoldColorPicker
              value={darkBgColor}
              pickerAriaLabel="选择背景颜色"
              inputAriaLabel="背景色十六进制值"
              swatches={DARK_BG_SWATCHES}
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
            <SpacefoldColorPicker
              value={darkFgColor}
              pickerAriaLabel="选择前景颜色"
              inputAriaLabel="前景色十六进制值"
              swatches={DARK_FG_SWATCHES}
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
            <SpacefoldSelect
              id="sf-ui-font-select"
              ariaLabel="界面字体选择"
              value={uiFontFamily}
              options={fontOptions}
              disabled={appearanceDisabled}
              variant="pill"
              align="right"
              menuMinWidth={228}
              onChange={(nextFont) => void onUpdateAppearance?.({ uiFontFamily: nextFont })}
            />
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
