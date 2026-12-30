import type { ReactElement, ReactNode } from 'react';

export interface SpacefoldSwitchProps {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly className?: string;
}

/**
 * macOS-grade capsule toggle switch using Spacefold accent/on-accent tokens.
 */
export function SpacefoldSwitch({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
  className = '',
}: SpacefoldSwitchProps): ReactElement {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-150 ${
        checked
          ? 'border-transparent bg-sf-accent'
          : 'border-[var(--sf-border-strong)] bg-sf-recessed'
      } disabled:cursor-not-allowed disabled:opacity-50 ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        className={`inline-block h-3.5 w-3.5 rounded-full shadow-sm transition-transform duration-150 ${
          checked
            ? 'translate-x-[18px] bg-sf-on-accent'
            : 'translate-x-[2px] bg-sf-muted'
        }`}
      />
    </button>
  );
}

export interface SpacefoldCheckboxProps {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly label: ReactNode;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly className?: string;
}

/**
 * Custom Spacefold rounded checkbox backed by a native `sr-only` `<input type="checkbox">`
 * so keyboard navigation, label association, and ARIA checkbox roles stay 100% native
 * while visually eliminating unstyled browser checkbox chrome.
 */
export function SpacefoldCheckbox({
  checked,
  onChange,
  label,
  ariaLabel,
  disabled = false,
  className = '',
}: SpacefoldCheckboxProps): ReactElement {
  return (
    <label
      className={`inline-flex select-none items-center gap-2 ${
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
      } ${className}`.trim()}
    >
      <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
        <input
          type="checkbox"
          aria-label={ariaLabel}
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="peer sr-only"
        />
        <span
          aria-hidden="true"
          className={`flex h-4 w-4 items-center justify-center rounded-[5px] border transition-colors duration-150 peer-focus-visible:outline peer-focus-visible:outline-[1.5px] peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--sf-accent)] ${
            checked
              ? 'border-transparent bg-sf-accent text-sf-on-accent'
              : 'border-[var(--sf-border-strong)] bg-sf-recessed text-transparent hover:border-[var(--sf-accent)]'
          }`}
        >
          <svg
            viewBox="0 0 12 12"
            fill="none"
            className="h-2.5 w-2.5"
          >
            <path
              d="M2.5 6.2L5 8.7L9.5 3.6"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </span>
      <span>{label}</span>
    </label>
  );
}
