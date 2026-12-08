import { memo, type ReactElement } from 'react';
import type { LocalImTraceStep } from '../../../shared/local-im-types';
import { CosmicIcon, SpacefoldOrb } from '../../components/ui';

export interface ImTraceAccordionProps {
  readonly steps: readonly LocalImTraceStep[];
  readonly isStreaming: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly variant?: 'compact' | 'default';
}

export const ImTraceAccordion = memo(function ImTraceAccordion({
  steps,
  isStreaming,
  expanded,
  onToggle,
  variant = 'default',
}: ImTraceAccordionProps): ReactElement | null {
  if (steps.length === 0) {
    return null;
  }

  const isCompact = variant === 'compact';
  const hasRunningStep = !isCompact && steps.some((s) => s.status === 'in_progress');

  return (
    <div
      className={`${isCompact ? 'mt-2' : 'mb-2.5'} rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-inset)]`}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className={`flex w-full items-center justify-between gap-2 ${
          isCompact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3 py-1.5 text-[11.5px]'
        } font-medium text-sf-muted transition hover:text-sf-text`}
      >
        <span className="flex items-center gap-1.5">
          {hasRunningStep ? (
            <SpacefoldOrb size={13} />
          ) : (
            <CosmicIcon glyph="sparkle" size={isCompact ? 11 : 12} />
          )}
          <span>
            {isCompact || isStreaming ? '思考中' : '已思考'} · 工具 {steps.length} 步
          </span>
        </span>
        <span className="font-mono text-[10px]">{expanded ? '收起 ▴' : '展开 ▾'}</span>
      </button>

      {expanded ? (
        <ul className="space-y-1 border-t border-[var(--sf-border-subtle)] px-2.5 py-2">
          {steps.map((step) => (
            <li key={step.id} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="flex min-w-0 items-center gap-1.5 text-sf-text/85">
                {step.status === 'in_progress' ? (
                  <SpacefoldOrb size={12} />
                ) : step.status === 'error' ? (
                  <CosmicIcon glyph="warning" size={12} className="shrink-0 text-sf-crimson" />
                ) : (
                  <CosmicIcon glyph="checkMark" size={12} className="shrink-0 text-sf-emerald" />
                )}
                <span className="truncate font-mono text-[10.5px]">{step.title}</span>
              </span>
              {step.durationSeconds !== undefined ? (
                <span className="shrink-0 font-mono text-[10px] text-sf-muted sf-tabular">
                  {step.durationSeconds.toFixed(1)}s
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
});
