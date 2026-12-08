import { memo, type ReactElement } from 'react';
import {
  AGY_EFFORT_OPTIONS,
  AGY_MODEL_OPTIONS,
  clampAgyEffortForModel,
  getAgyModelSpec,
  stripAgyEffortSuffix,
  type AgyEffortLevel,
} from '../../../shared/constants';
import type { SlackAgyConfigInput } from '../../../shared/types';

export interface AgyModelEffortPickerProps {
  readonly variant: 'popover' | 'cards';
  readonly align?: 'left' | 'right';
  readonly model: string;
  readonly effort: AgyEffortLevel;
  readonly disabled?: boolean;
  readonly saving?: boolean;
  readonly onChange: (input: SlackAgyConfigInput) => void | Promise<void>;
  readonly onOpenSettings?: () => void;
}

export const AgyModelEffortPicker = memo(function AgyModelEffortPicker({
  variant,
  align = 'right',
  model,
  effort,
  disabled = false,
  saving = false,
  onChange,
  onOpenSettings,
}: AgyModelEffortPickerProps): ReactElement {
  const activeModel = stripAgyEffortSuffix(model);
  const activeEffort = clampAgyEffortForModel(activeModel, effort);
  const activeModelSpec = getAgyModelSpec(activeModel);
  const controlsDisabled = disabled || saving;

  const handleSelect = (nextModel: string, nextEffort: AgyEffortLevel): void => {
    if (controlsDisabled) {
      return;
    }
    const cleanModel = stripAgyEffortSuffix(nextModel);
    const clampedEffort = clampAgyEffortForModel(cleanModel, nextEffort);
    if (cleanModel === activeModel && clampedEffort === activeEffort) {
      return;
    }
    void onChange({ model: cleanModel, effort: clampedEffort });
  };

  if (variant === 'cards') {
    return (
      <div className="space-y-4">
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-sf-muted">选择模型</p>
          <div
            role="radiogroup"
            aria-label="AGY 模型选择"
            className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
          >
            {AGY_MODEL_OPTIONS.map((opt) => {
              const selected = activeModel === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={controlsDisabled}
                  onClick={() => handleSelect(opt.id, activeEffort)}
                  className={`flex flex-col items-start rounded-xl border p-3 text-left transition-all duration-150 disabled:opacity-50 ${
                    selected
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
                      : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text/85 hover:border-[var(--sf-border)] hover:bg-sf-accent-soft'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-xs font-semibold">{opt.label}</span>
                    {selected ? (
                      <span
                        aria-hidden="true"
                        className="h-2 w-2 shrink-0 rounded-full bg-sf-accent"
                      />
                    ) : null}
                  </div>
                  <span className="mt-1 text-[11px] leading-relaxed text-sf-muted">
                    {opt.desc}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] font-medium text-sf-muted">思考深度（Reasoning Effort）</p>
            <span className="font-mono text-[10.5px] text-sf-muted">
              agy --model {activeModel} --effort {activeEffort}
            </span>
          </div>
          <div
            role="radiogroup"
            aria-label="AGY 思考深度选择"
            className="grid grid-cols-2 gap-2 sm:grid-cols-4"
          >
            {AGY_EFFORT_OPTIONS.map((opt) => {
              const supported =
                !activeModelSpec || activeModelSpec.supportedEfforts.includes(opt.id);
              const selected = activeEffort === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!supported || controlsDisabled}
                  title={
                    supported
                      ? opt.desc
                      : `${activeModelSpec?.label ?? activeModel} 不支持「${opt.label}」深度`
                  }
                  onClick={() => handleSelect(activeModel, opt.id)}
                  className={`flex flex-col items-start rounded-xl border px-3 py-2.5 text-left transition-all duration-150 disabled:cursor-not-allowed disabled:opacity-40 ${
                    selected
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
                      : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text/85 hover:border-[var(--sf-border)] hover:bg-sf-accent-soft'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-1.5">
                    <span className="text-xs font-semibold">
                      {opt.label}
                      <span className="ml-1 font-mono text-[10px] font-normal text-sf-muted">
                        {opt.shortLabel}
                      </span>
                    </span>
                    {selected ? (
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-sf-accent"
                      />
                    ) : null}
                  </div>
                  <span className="mt-1 line-clamp-2 text-[10.5px] leading-snug text-sf-muted">
                    {supported ? opt.desc : '当前模型不支持'}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-label="AGY 模型与思考深度快捷配置"
      className={`sf-popover absolute bottom-full z-30 mb-2 w-[388px] max-w-[calc(100vw-48px)] rounded-2xl border border-[var(--sf-border-strong)] p-3 shadow-sf-glass space-y-2.5 ${
        align === 'left' ? 'left-0' : 'right-0'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-sf-text">AGY 模型与思考深度</span>
        {onOpenSettings ? (
          <button
            type="button"
            onClick={onOpenSettings}
            className="text-[11px] text-sf-muted underline-offset-2 transition hover:text-sf-text hover:underline"
          >
            详细设置
          </button>
        ) : null}
      </div>

      <div className="space-y-1.5">
        <span className="block text-[10.5px] font-medium text-sf-muted">模型</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {AGY_MODEL_OPTIONS.map((opt) => {
            const selected = activeModel === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={controlsDisabled}
                onClick={() => handleSelect(opt.id, activeEffort)}
                title={`${opt.label} · ${opt.desc}`}
                className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                  selected
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text shadow-sm'
                    : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                }`}
              >
                {opt.shortLabel}
              </button>
            );
          })}
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10.5px] font-medium text-sf-muted">思考深度</span>
          <span className="font-mono text-[10px] text-sf-muted/85">
            --model {activeModel} --effort {activeEffort}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {AGY_EFFORT_OPTIONS.map((opt) => {
            const supported =
              !activeModelSpec || activeModelSpec.supportedEfforts.includes(opt.id);
            const selected = activeEffort === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={!supported || controlsDisabled}
                onClick={() => handleSelect(activeModel, opt.id)}
                title={
                  supported
                    ? `${opt.label} (${opt.shortLabel}) · ${opt.desc}`
                    : `${activeModelSpec?.shortLabel ?? activeModel} 不支持 ${opt.label} 思考深度`
                }
                className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  selected
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text shadow-sm'
                    : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
});
