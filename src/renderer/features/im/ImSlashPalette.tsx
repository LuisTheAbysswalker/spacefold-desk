import { memo, type MutableRefObject, type ReactElement } from 'react';
import type { ImSlashCommandSpec } from './im-slash-commands';

export interface ImSlashPaletteProps {
  readonly commands: readonly ImSlashCommandSpec[];
  readonly activeIndex: number;
  readonly optionRefs: MutableRefObject<Record<number, HTMLButtonElement | null>>;
  readonly onSelect: (spec: ImSlashCommandSpec) => void;
}

export const ImSlashPalette = memo(function ImSlashPalette({
  commands,
  activeIndex,
  optionRefs,
  onSelect,
}: ImSlashPaletteProps): ReactElement | null {
  if (commands.length === 0) {
    return null;
  }

  return (
    <div
      role="listbox"
      aria-label="斜杠命令补全"
      className="sf-popover absolute bottom-full left-3.5 right-3.5 z-30 mb-2 max-h-60 overflow-y-auto rounded-2xl border border-[var(--sf-border-strong)] p-1.5 shadow-sf-glass"
    >
      <div className="flex items-center justify-between px-3 py-1.5 text-[10.5px] font-medium text-sf-muted">
        <span>斜杠指令</span>
        <span className="font-mono text-[10px]">↑↓ 选择 · Tab/Enter 补全 · Esc 关闭</span>
      </div>
      {commands.map((spec, idx) => {
        const active = idx === activeIndex;
        return (
          <button
            key={spec.command}
            ref={(el) => {
              optionRefs.current[idx] = el;
            }}
            type="button"
            role="option"
            aria-selected={active}
            onMouseDown={(e) => {
              e.preventDefault();
              onSelect(spec);
            }}
            className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition-colors ${
              active ? 'bg-sf-accent-soft text-sf-text' : 'text-sf-text/85 hover:bg-sf-recessed'
            }`}
          >
            <span className="shrink-0 font-mono text-[12.5px] font-semibold text-sf-text">
              {spec.usage}
            </span>
            <span className="truncate text-[11.5px] text-sf-muted">{spec.description}</span>
          </button>
        );
      })}
    </div>
  );
});
