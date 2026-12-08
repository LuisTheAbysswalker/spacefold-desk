import { memo, type ReactElement } from 'react';
import {
  SLACK_SYNC_HOUR_OPTIONS,
  formatSlackSyncHoursLabel,
  type SlackSyncHours,
} from '../../../shared/constants';

export interface SlackSyncHoursControlProps {
  readonly value: SlackSyncHours;
  readonly disabled?: boolean;
  readonly onChange: (hours: SlackSyncHours) => void | Promise<void>;
  readonly ariaLabel?: string;
  readonly surface?: 'recessed' | 'surface';
  readonly size?: 'sm' | 'md';
}

export const SlackSyncHoursControl = memo(function SlackSyncHoursControl({
  value,
  disabled = false,
  onChange,
  ariaLabel = '补拉时长',
  surface = 'recessed',
  size = 'sm',
}: SlackSyncHoursControlProps): ReactElement {
  const containerBg = surface === 'surface' ? 'bg-sf-surface' : 'bg-sf-recessed';
  const paddingClass = size === 'md' ? 'px-2.5 py-1' : 'px-2 py-1';

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={`inline-flex items-center rounded-xl border border-[var(--sf-border)] ${containerBg} p-0.5`}
    >
      {SLACK_SYNC_HOUR_OPTIONS.map((hours) => {
        const selected = value === hours;
        return (
          <button
            key={hours}
            type="button"
            disabled={disabled}
            aria-pressed={selected}
            onClick={() => void onChange(hours)}
            className={`rounded-[9px] ${paddingClass} text-[11px] leading-none transition sf-tabular disabled:opacity-50 ${
              selected
                ? 'bg-sf-elevated text-sf-text font-medium shadow-sm'
                : 'text-sf-muted hover:text-sf-text'
            }`}
          >
            {formatSlackSyncHoursLabel(hours)}
          </button>
        );
      })}
    </div>
  );
});
