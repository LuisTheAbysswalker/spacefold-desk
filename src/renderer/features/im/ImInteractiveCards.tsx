import { memo, type ReactElement } from 'react';
import type {
  LocalImApprovalCard,
  LocalImBackend,
  LocalImEffort,
  LocalImMessage,
  LocalImPickerCard,
} from '../../../shared/local-im-types';
import { CosmicIcon, SpacefoldButton, StatusPill } from '../../components/ui';
import { formatImClock, IM_BACKEND_LABELS, IM_EFFORT_LABELS } from './im-ui-utils';

const VALID_IM_EFFORTS: ReadonlySet<string> = new Set<LocalImEffort>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

function isLocalImEffort(value: string): value is LocalImEffort {
  return VALID_IM_EFFORTS.has(value);
}

export interface ImApprovalCardViewProps {
  readonly message: LocalImMessage;
  readonly approval: LocalImApprovalCard;
  readonly actionBusy: boolean;
  readonly onApprovalDecision: (message: LocalImMessage, approved: boolean) => void;
}

export const ImApprovalCardView = memo(function ImApprovalCardView({
  message,
  approval,
  actionBusy,
  onApprovalDecision,
}: ImApprovalCardViewProps): ReactElement {
  return (
    <div className="mt-3 rounded-xl border border-sf-amber/35 bg-[var(--sf-im-inset)] p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-sf-text">
          <CosmicIcon glyph="daemonShield" size={14} className="text-sf-amber" />
          <span>需要写入 / 执行审批</span>
        </div>
        {approval.status === 'pending' ? (
          <StatusPill tone="amber" indicator="pulse" size="sm">
            待确认
          </StatusPill>
        ) : approval.status === 'approved' ? (
          <StatusPill tone="emerald" indicator="dot" size="sm">
            已批准
          </StatusPill>
        ) : (
          <StatusPill tone="crimson" indicator="dot" size="sm">
            已拒绝
          </StatusPill>
        )}
      </div>

      {approval.status === 'pending' ? (
        <div className="flex flex-wrap items-center gap-2">
          <SpacefoldButton
            variant="primary"
            size="xs"
            icon="checkMark"
            disabled={actionBusy}
            onClick={() => onApprovalDecision(message, true)}
          >
            批准执行
          </SpacefoldButton>
          <SpacefoldButton
            variant="danger"
            size="xs"
            icon="closeX"
            disabled={actionBusy}
            onClick={() => onApprovalDecision(message, false)}
          >
            拒绝
          </SpacefoldButton>
        </div>
      ) : approval.decidedAt ? (
        <p className="text-[10.5px] text-sf-muted sf-tabular">
          处理时间：{formatImClock(approval.decidedAt)}
          {approval.decidedBy ? ` · ${approval.decidedBy}` : ''}
        </p>
      ) : null}
    </div>
  );
});

export interface ImPickerCardViewProps {
  readonly message: LocalImMessage;
  readonly picker: LocalImPickerCard;
  readonly actionBusy: boolean;
  readonly onPickerSelectModel: (
    message: LocalImMessage,
    backend: LocalImBackend,
    model: string,
  ) => void;
  readonly onPickerSelectEffort: (
    message: LocalImMessage,
    backend: LocalImBackend,
    effort: LocalImEffort,
  ) => void;
}

export const ImPickerCardView = memo(function ImPickerCardView({
  message,
  picker,
  actionBusy,
  onPickerSelectModel,
  onPickerSelectEffort,
}: ImPickerCardViewProps): ReactElement {
  return (
    <div className="mt-3 rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-inset)] p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-sf-text">
          {picker.kind === 'model' ? '快速切换模型' : '快速调整思考深度'}
        </span>
        <span className="font-mono text-[10px] text-sf-muted">
          {IM_BACKEND_LABELS[picker.activeBackend]}
        </span>
      </div>

      {picker.choices && picker.choices.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {picker.choices.map((choice) => (
            <button
              key={`${choice.backend}-${choice.slug}`}
              type="button"
              disabled={actionBusy}
              onClick={() => onPickerSelectModel(message, choice.backend, choice.slug)}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                choice.active
                  ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                  : 'border-[var(--sf-border)] bg-sf-recessed text-sf-text hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft'
              }`}
            >
              {choice.label}
            </button>
          ))}
        </div>
      ) : null}

      {picker.efforts.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] text-sf-muted">深度：</span>
          {picker.efforts.map((eff) => {
            if (!isLocalImEffort(eff)) {
              return null;
            }
            const active = picker.activeEffort === eff;
            return (
              <button
                key={eff}
                type="button"
                disabled={actionBusy}
                onClick={() => onPickerSelectEffort(message, picker.activeBackend, eff)}
                className={`rounded-lg border px-2 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-50 ${
                  active
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                    : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                }`}
              >
                {IM_EFFORT_LABELS[eff] ?? eff}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
});
