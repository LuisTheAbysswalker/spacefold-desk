import { memo, useCallback, useState, type ReactElement } from 'react';
import type { LocalImAlertEvent, LocalImChannelFeed } from '../../../../shared/local-im-types';
import { EmptyErrorState, SpacefoldButton, StatusPill, type StatusTone } from '../../../components/ui';
import { formatImListTime } from '../im-ui-utils';
import type { RunChannelActionFn } from './useChannelFeed';

export interface ImAlertsChannelProps {
  readonly data: Extract<LocalImChannelFeed, { readonly kind: 'alerts' }>;
  readonly busyAction: string | null;
  readonly disconnected: boolean;
  readonly onRunAction: RunChannelActionFn;
  readonly onAskAssistant: (prompt: string) => void;
}

function severityTone(severity: 'info' | 'warn' | 'error'): StatusTone {
  if (severity === 'error') return 'crimson';
  if (severity === 'warn') return 'amber';
  return 'neutral';
}

function severityLabel(severity: 'info' | 'warn' | 'error'): string {
  if (severity === 'error') return '严重';
  if (severity === 'warn') return '警告';
  return '提示';
}

function formatCooldownLabel(sec: number): string {
  if (sec <= 0) return '无冷却';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟`;
  return `${(sec / 3600).toFixed(sec % 3600 === 0 ? 0 : 1)} 小时`;
}

export const ImAlertsChannel = memo(function ImAlertsChannel({
  data,
  busyAction,
  disconnected,
  onRunAction,
  onAskAssistant,
}: ImAlertsChannelProps): ReactElement {
  const [alertsTab, setAlertsTab] = useState<'history' | 'rules'>('history');
  const [alertsOnlyUnacked, setAlertsOnlyUnacked] = useState(false);

  const askAboutAlert = useCallback(
    (alert: LocalImAlertEvent): void => {
      onAskAssistant(
        `请帮我排查这条系统告警：\n- 告警标题：${alert.title}\n- 规则键：${alert.ruleKey}（级别：${alert.severity}）\n- 时间：${alert.createdAt}\n- 详情：${alert.message}`,
      );
    },
    [onAskAssistant],
  );

  const visibleAlerts = alertsOnlyUnacked
    ? data.alerts.filter((a) => !a.acknowledgedAt)
    : data.alerts;

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
      {/* Sub-tab bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] px-5 py-2.5">
        <div
          role="tablist"
          aria-label="告警频道视图"
          className="inline-flex items-center gap-1 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={alertsTab === 'history'}
            onClick={() => setAlertsTab('history')}
            className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
              alertsTab === 'history'
                ? 'bg-sf-elevated text-sf-text border border-[var(--sf-border)]'
                : 'border border-transparent text-sf-muted hover:text-sf-text'
            }`}
          >
            告警记录 ({data.alerts.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={alertsTab === 'rules'}
            onClick={() => setAlertsTab('rules')}
            className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
              alertsTab === 'rules'
                ? 'bg-sf-elevated text-sf-text border border-[var(--sf-border)]'
                : 'border border-transparent text-sf-muted hover:text-sf-text'
            }`}
          >
            告警规则 ({data.rules.length})
          </button>
        </div>

        {alertsTab === 'history' ? (
          <button
            type="button"
            aria-pressed={alertsOnlyUnacked}
            onClick={() => setAlertsOnlyUnacked((prev) => !prev)}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
              alertsOnlyUnacked
                ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted hover:text-sf-text'
            }`}
          >
            {alertsOnlyUnacked ? '仅显示未确认 ✓' : '仅看未确认'}
          </button>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-2.5">
        {!data.available ? (
          <EmptyErrorState
            kind="empty"
            variant="bare"
            title="告警引擎尚未启用"
            description="当前 local-im-agent 实例未启用 AlertEngine 模块。"
          />
        ) : alertsTab === 'history' ? (
          visibleAlerts.length === 0 ? (
            <EmptyErrorState
              kind="empty"
              variant="bare"
              glyph="daemonShield"
              title={alertsOnlyUnacked ? '没有未确认的系统告警' : '当前无系统告警'}
              description="当通道断开、连续失败、预算超限或上下文膨胀时，告警会自动汇总于此。可点击右上角「测试告警」验证链路。"
              actions={
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="warning"
                  loading={busyAction === 'test_alert'}
                  disabled={busyAction !== null || disconnected}
                  onClick={() => void onRunAction('test_alert', { type: 'test_alert' })}
                >
                  发送测试告警
                </SpacefoldButton>
              }
            />
          ) : (
            visibleAlerts.map((alert) => {
              const acked = Boolean(alert.acknowledgedAt);
              const leftAccent =
                alert.severity === 'error'
                  ? 'border-l-sf-crimson'
                  : alert.severity === 'warn'
                    ? 'border-l-sf-amber'
                    : 'border-l-sf-muted';
              return (
                <article
                  key={alert.id}
                  className={`rounded-xl border border-[var(--sf-border)] border-l-2 ${leftAccent} bg-[var(--sf-im-bubble-assistant)] px-4 py-3 transition-opacity ${
                    acked ? 'opacity-65' : ''
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <StatusPill tone={severityTone(alert.severity)} size="sm">
                        {severityLabel(alert.severity)}
                      </StatusPill>
                      <h3 className="text-[13px] font-semibold text-sf-text">{alert.title}</h3>
                      <code className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 font-mono text-[10px] text-sf-muted">
                        {alert.ruleKey}
                      </code>
                      {acked ? <span className="text-[10.5px] text-sf-emerald">已确认</span> : null}
                    </div>
                    <span className="shrink-0 text-[11px] text-sf-muted sf-tabular">
                      {formatImListTime(alert.createdAt)}
                    </span>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-sf-text/90">
                    {alert.message}
                  </p>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sf-border-subtle)] pt-2.5">
                    <span className="text-[10.5px] text-sf-muted">
                      #{alert.id} · 作用域 {alert.scopeKey}
                      {alert.deliveryError ? ` · 投递异常：${alert.deliveryError}` : ''}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {alert.ruleKey === 'context_bloat' && alert.scopeKey ? (
                        <SpacefoldButton
                          variant={acked ? 'secondary' : 'primary'}
                          size="xs"
                          icon="orbitalSync"
                          loading={busyAction === `compact:${alert.id}`}
                          disabled={busyAction !== null || disconnected}
                          onClick={() =>
                            void onRunAction(`compact:${alert.id}`, {
                              type: 'compact_session',
                              sessionKey: alert.scopeKey,
                              alertId: alert.id,
                            })
                          }
                        >
                          压缩上下文
                        </SpacefoldButton>
                      ) : null}
                      {!acked ? (
                        <SpacefoldButton
                          variant="secondary"
                          size="xs"
                          icon="checkMark"
                          loading={busyAction === `ack:${alert.id}`}
                          disabled={busyAction !== null || disconnected}
                          onClick={() =>
                            void onRunAction(`ack:${alert.id}`, {
                              type: 'ack_alert',
                              alertId: alert.id,
                            })
                          }
                        >
                          确认已读
                        </SpacefoldButton>
                      ) : null}
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        icon="sparkle"
                        disabled={disconnected}
                        onClick={() => askAboutAlert(alert)}
                      >
                        让主助手排查 →
                      </SpacefoldButton>
                    </div>
                  </div>
                </article>
              );
            })
          )
        ) : (
          <div className="space-y-2">
            {data.rules.map((rule) => (
              <div
                key={rule.ruleKey}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-4 py-3"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-semibold text-sf-text">{rule.title}</span>
                    <StatusPill tone={severityTone(rule.severity)} size="sm">
                      {severityLabel(rule.severity)}
                    </StatusPill>
                    <code className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 font-mono text-[10px] text-sf-muted">
                      {rule.ruleKey}
                    </code>
                  </div>
                  <p className="text-xs text-sf-muted">{rule.description}</p>
                  <p className="text-[10.5px] text-sf-muted sf-tabular">
                    {rule.threshold !== null
                      ? `阈值：${rule.threshold.toLocaleString('en-US')}${rule.thresholdUnit ? ` ${rule.thresholdUnit}` : ''} · `
                      : ''}
                    冷却时间：{formatCooldownLabel(rule.cooldownSec)}
                  </p>
                </div>
                <SpacefoldButton
                  variant={rule.enabled ? 'primary' : 'secondary'}
                  size="xs"
                  loading={busyAction === `rule:${rule.ruleKey}`}
                  disabled={busyAction !== null || disconnected}
                  onClick={() =>
                    void onRunAction(`rule:${rule.ruleKey}`, {
                      type: 'toggle_alert_rule',
                      ruleKey: rule.ruleKey,
                      enabled: !rule.enabled,
                    })
                  }
                >
                  {rule.enabled ? '已开启' : '已关闭'}
                </SpacefoldButton>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});
