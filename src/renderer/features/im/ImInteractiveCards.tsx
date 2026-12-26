import { memo, type ReactElement } from 'react';
import { parseGitHubLink } from '../../../shared/github-link';
import type {
  LocalImApprovalCard,
  LocalImAutomationCard,
  LocalImBackend,
  LocalImEffort,
  LocalImMessage,
  LocalImPickerCard,
  LocalImUnifiedApprovalCard,
  LocalImUnifiedApprovalDecision,
} from '../../../shared/local-im-types';
import { parseSlackPermalink } from '../../../shared/slack-permalink';
import { CosmicIcon, SpacefoldButton, StatusPill } from '../../components/ui';
import { ImMarkdownContent } from './im-markdown';
import {
  formatImClock,
  getAutomationEventToneClasses,
  getUnifiedApprovalStatusMeta,
  IM_BACKEND_LABELS,
  IM_EFFORT_LABELS,
} from './im-ui-utils';

function formatCompactOriginChatLabel(rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return trimmed;
  }
  const gh = parseGitHubLink(trimmed);
  if (gh) {
    if (gh.kind === 'pull' || gh.kind === 'issue') {
      return `${gh.repo} #${gh.number ?? ''}`;
    }
    if (gh.kind === 'commit') {
      return `${gh.repo}@${(gh.sha ?? '').slice(0, 7)}`;
    }
    return `${gh.owner}/${gh.repo}`;
  }
  const slack = parseSlackPermalink(trimmed);
  if (slack) {
    return `#${slack.channelId}`;
  }
  try {
    const parsed = new URL(trimmed);
    const compact = `${parsed.host}${parsed.pathname}`.replace(/\/$/, '');
    return compact.length > 40 ? `${compact.slice(0, 37)}…` : compact;
  } catch {
    return trimmed.length > 40 ? `${trimmed.slice(0, 37)}…` : trimmed;
  }
}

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

export interface ImUnifiedApprovalCardViewProps {
  readonly message: LocalImMessage;
  readonly unifiedApproval: LocalImUnifiedApprovalCard;
  readonly busy: boolean;
  readonly onDecision: (
    message: LocalImMessage,
    decision: LocalImUnifiedApprovalDecision,
  ) => void;
  readonly onOpenUrl: (url: string) => void;
}

export const ImUnifiedApprovalCardView = memo(function ImUnifiedApprovalCardView({
  message,
  unifiedApproval,
  busy,
  onDecision,
  onOpenUrl,
}: ImUnifiedApprovalCardViewProps): ReactElement {
  const statusMeta = getUnifiedApprovalStatusMeta(unifiedApproval.status);
  const isPending = unifiedApproval.status === 'pending';

  const borderClass = isPending
    ? unifiedApproval.needsAttention
      ? 'border-sf-amber/55'
      : 'border-sf-amber/35'
    : statusMeta.tone === 'emerald'
      ? 'border-sf-emerald/30'
      : statusMeta.tone === 'crimson'
        ? 'border-sf-crimson/30'
        : 'border-[var(--sf-border)]';

  return (
    <div
      data-approval-id={unifiedApproval.approvalId}
      className={`mt-2.5 rounded-xl border bg-[var(--sf-im-inset)] p-3.5 space-y-2.5 ${borderClass}`}
    >
      {/* Top Row: Title + #shortId + Status Pill */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <CosmicIcon
              glyph="daemonShield"
              size={14}
              className={
                isPending
                  ? 'shrink-0 text-sf-amber'
                  : statusMeta.tone === 'emerald'
                    ? 'shrink-0 text-sf-emerald'
                    : statusMeta.tone === 'crimson'
                      ? 'shrink-0 text-sf-crimson'
                      : 'shrink-0 text-sf-muted'
              }
            />
            <span className="text-[12.5px] font-semibold tracking-tight text-sf-text">
              {unifiedApproval.title}
            </span>
            {unifiedApproval.shortId ? (
              <span className="rounded border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 font-mono text-[10px] text-sf-muted sf-tabular">
                #{unifiedApproval.shortId}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-sf-muted">
            <span className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 font-medium text-sf-text/85">
              {unifiedApproval.sourceLabel}
            </span>
            <span title={unifiedApproval.originChatLabel}>
              {unifiedApproval.originPlatform} · {formatCompactOriginChatLabel(unifiedApproval.originChatLabel)}
            </span>
            {unifiedApproval.originSenderLabel ? (
              <span>· {unifiedApproval.originSenderLabel}</span>
            ) : null}
            {unifiedApproval.originUrl ? (
              <button
                type="button"
                onClick={() => onOpenUrl(unifiedApproval.originUrl!)}
                className="inline-flex items-center gap-0.5 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 font-medium text-sf-text transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft"
              >
                <span>打开来源</span>
                <span aria-hidden="true">↗</span>
              </button>
            ) : null}
          </div>
        </div>

        <StatusPill tone={statusMeta.tone} indicator={statusMeta.indicator} size="sm">
          {statusMeta.label}
        </StatusPill>
      </div>

      {/* High-attention warning banner */}
      {unifiedApproval.needsAttention ? (
        <div
          role="note"
          className="flex items-start gap-2 rounded-lg border border-sf-amber/35 bg-[var(--sf-amber-soft)] px-2.5 py-1.5 text-[11px] leading-snug text-sf-amber"
        >
          <span className="shrink-0 font-semibold">需重点复核</span>
          <span className="text-sf-text/90">
            {unifiedApproval.attentionReason || '该操作涉及外部写入或关键变更，请仔细核对后再批准。'}
          </span>
        </div>
      ) : null}

      {/* Trigger context preview */}
      {unifiedApproval.triggerPreview ? (
        <div className="rounded-lg border border-[var(--sf-border-subtle)] border-l-2 border-l-[var(--sf-border-strong)] bg-sf-recessed px-2.5 py-1.5 text-[11px] leading-relaxed text-sf-muted space-y-0.5">
          <p className="font-medium text-sf-text/80">触发上下文</p>
          <ImMarkdownContent
            text={unifiedApproval.triggerPreview}
            onOpenUrl={onOpenUrl}
            className="!space-y-1 !text-[11.5px] !leading-relaxed text-sf-muted"
          />
        </div>
      ) : null}

      {/* Read-only summary */}
      {unifiedApproval.readOnlySummary ? (
        <div className="space-y-0.5">
          <p className="text-[10px] font-medium uppercase tracking-wider text-sf-muted">执行摘要</p>
          <p className="text-[11.5px] leading-relaxed text-sf-muted">
            {unifiedApproval.readOnlySummary}
          </p>
        </div>
      ) : null}

      {/* Proposed text */}
      {unifiedApproval.proposedText ? (
        <div className="space-y-1">
          <p className="text-[10px] font-medium uppercase tracking-wider text-sf-muted">拟执行内容</p>
          <div className="max-h-56 overflow-y-auto rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-3 py-2">
            <ImMarkdownContent
              text={unifiedApproval.proposedText}
              onOpenUrl={onOpenUrl}
              className="!space-y-1.5 !text-xs !leading-relaxed text-sf-text"
            />
          </div>
        </div>
      ) : null}

      {/* Pending Action Buttons OR Locked Resolved State */}
      {isPending ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <SpacefoldButton
              variant="primary"
              size="xs"
              icon="checkMark"
              loading={busy}
              disabled={busy}
              onClick={() => onDecision(message, 'approve')}
            >
              {unifiedApproval.approveLabel || '批准'}
            </SpacefoldButton>
            {unifiedApproval.allowSaveDraft ? (
              <SpacefoldButton
                variant="secondary"
                size="xs"
                disabled={busy}
                onClick={() => onDecision(message, 'save_draft')}
              >
                {unifiedApproval.saveDraftLabel || '存草稿'}
              </SpacefoldButton>
            ) : null}
            <SpacefoldButton
              variant="danger"
              size="xs"
              icon="closeX"
              disabled={busy}
              onClick={() => onDecision(message, 'deny')}
            >
              {unifiedApproval.denyLabel || '拒绝'}
            </SpacefoldButton>
          </div>
          {unifiedApproval.expiresAt ? (
            <span className="text-[10px] text-sf-muted sf-tabular">
              过期于 {formatImClock(unifiedApproval.expiresAt)}
            </span>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sf-border-subtle)] pt-2 text-[11px] text-sf-muted">
          <span className="min-w-0 flex-1 break-words">
            {unifiedApproval.resolutionNote || `状态：${statusMeta.label}`}
          </span>
          {unifiedApproval.decidedAt || unifiedApproval.decidedBy ? (
            <span className="shrink-0 text-[10.5px] sf-tabular">
              {unifiedApproval.decidedAt ? formatImClock(unifiedApproval.decidedAt) : ''}
              {unifiedApproval.decidedBy
                ? `${unifiedApproval.decidedAt ? ' · ' : ''}${unifiedApproval.decidedBy}`
                : ''}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
});

export interface ImAutomationEventHeaderProps {
  readonly event: LocalImAutomationCard;
  readonly collapsed: boolean;
  readonly hasBody: boolean;
  readonly hiddenLinkUrls?: ReadonlySet<string>;
  readonly onToggleCollapse: () => void;
  readonly onOpenUrl: (url: string) => void;
}

export const ImAutomationEventHeader = memo(function ImAutomationEventHeader({
  event,
  collapsed,
  hasBody,
  hiddenLinkUrls,
  onToggleCollapse,
  onOpenUrl,
}: ImAutomationEventHeaderProps): ReactElement {
  const toneClasses = getAutomationEventToneClasses(event.tone);
  const visibleLinks = event.links?.filter(
    (link) => !hiddenLinkUrls?.has(link.url.trim().replace(/\/$/, '')),
  );

  return (
    <div
      className={`mb-2 rounded-xl border bg-[var(--sf-im-inset)] px-3 py-2.5 space-y-2 ${toneClasses.border}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium text-sf-text/85">
            {event.sourceLabel}
          </span>
          {event.badgeText ? (
            <span
              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold leading-none ${toneClasses.pill}`}
            >
              {event.badgeText}
            </span>
          ) : null}
        </div>

        {event.collapsible && hasBody ? (
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={onToggleCollapse}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-2 py-0.5 text-[10.5px] font-medium text-sf-muted transition hover:border-[var(--sf-border-strong)] hover:text-sf-text"
          >
            <span>{collapsed ? '展开全文' : '收起'}</span>
          </button>
        ) : null}
      </div>

      {event.headline ? (
        <p className="text-[12.5px] font-semibold leading-snug text-sf-text">{event.headline}</p>
      ) : null}

      {(event.details && event.details.length > 0) || (visibleLinks && visibleLinks.length > 0) ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {event.details?.map((detail, idx) => (
            <span
              key={`${detail.label}-${idx}`}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-0.5 text-[10.5px] text-sf-muted"
            >
              <span className="shrink-0 text-sf-muted/85">{detail.label}:</span>
              <span className="truncate font-mono text-sf-text/90">{detail.value}</span>
            </span>
          ))}
          {visibleLinks?.map((link, idx) => (
            <button
              key={`${link.url}-${idx}`}
              type="button"
              onClick={() => onOpenUrl(link.url)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--sf-border-strong)] bg-sf-elevated px-2 py-0.5 text-[10.5px] font-medium text-sf-text transition hover:bg-sf-accent-soft"
            >
              <span>{link.label}</span>
              <span aria-hidden="true" className="text-sf-muted">
                ↗
              </span>
            </button>
          ))}
        </div>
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
