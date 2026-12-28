import { memo, useCallback, useMemo, useState, type ReactElement } from 'react';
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

interface AggregatedAlertGroup {
  readonly groupKey: string;
  readonly latest: LocalImAlertEvent;
  readonly items: readonly LocalImAlertEvent[];
  readonly totalOccurrences: number;
  readonly acked: boolean;
  readonly recovered: boolean;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly latestSortMs: number;
}

function severityRank(severity: 'info' | 'warn' | 'error'): number {
  if (severity === 'error') return 3;
  if (severity === 'warn') return 2;
  return 1;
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

function isAlertRecovered(alert: LocalImAlertEvent): boolean {
  return Boolean(alert.resolvedAt || alert.details?.recovered === true);
}

function groupAlertEvents(alerts: readonly LocalImAlertEvent[]): AggregatedAlertGroup[] {
  const buckets = new Map<string, LocalImAlertEvent[]>();
  for (const alert of alerts) {
    const ackBucket = alert.acknowledgedAt ? 'acked' : 'open';
    const key = `${alert.ruleKey}::${alert.scopeKey}::${ackBucket}`;
    const list = buckets.get(key);
    if (list) {
      list.push(alert);
    } else {
      buckets.set(key, [alert]);
    }
  }

  const groups: AggregatedAlertGroup[] = [];
  for (const [groupKey, rawItems] of buckets.entries()) {
    const items = rawItems.slice().sort((a, b) => {
      const ams = a.lastSeenAtMs ?? a.createdAtMs;
      const bms = b.lastSeenAtMs ?? b.createdAtMs;
      if (bms !== ams) return bms - ams;
      return b.id - a.id;
    });
    const latest = items[0]!;
    let totalOccurrences = 0;
    let earliest = latest;
    let highestSeverity = latest.severity;
    for (const item of items) {
      totalOccurrences += Math.max(1, item.occurrenceCount ?? 1);
      if (item.createdAtMs < earliest.createdAtMs) {
        earliest = item;
      }
      if (severityRank(item.severity) > severityRank(highestSeverity)) {
        highestSeverity = item.severity;
      }
    }
    const mergedLatest: LocalImAlertEvent =
      highestSeverity !== latest.severity ? { ...latest, severity: highestSeverity } : latest;
    groups.push({
      groupKey,
      latest: mergedLatest,
      items,
      totalOccurrences,
      acked: Boolean(latest.acknowledgedAt),
      recovered: isAlertRecovered(latest),
      firstSeenAt: earliest.createdAt,
      lastSeenAt: latest.lastSeenAt || latest.createdAt,
      latestSortMs: latest.lastSeenAtMs ?? latest.createdAtMs,
    });
  }

  groups.sort((a, b) => {
    if (a.acked !== b.acked) return a.acked ? 1 : -1;
    if (b.latestSortMs !== a.latestSortMs) return b.latestSortMs - a.latestSortMs;
    return b.latest.id - a.latest.id;
  });
  return groups;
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
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());

  const toggleGroupExpanded = useCallback((groupKey: string): void => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      return next;
    });
  }, []);

  const askAboutGroup = useCallback(
    (group: AggregatedAlertGroup): void => {
      const { latest, totalOccurrences, firstSeenAt, lastSeenAt } = group;
      const lines = [
        '请帮我排查这条系统告警：',
        `- 告警标题：${latest.title}`,
        `- 规则键：${latest.ruleKey}（级别：${latest.severity}，作用域：${latest.scopeKey}）`,
        totalOccurrences > 1
          ? `- 触发次数：累计 ${totalOccurrences} 次（首次 ${firstSeenAt}，最近 ${lastSeenAt}）`
          : `- 时间：${latest.createdAt}`,
        `- 详情：${latest.message}`,
      ];
      onAskAssistant(lines.join('\n'));
    },
    [onAskAssistant],
  );

  const allGroups = useMemo(() => groupAlertEvents(data.alerts), [data.alerts]);
  const visibleGroups = useMemo(
    () => (alertsOnlyUnacked ? allGroups.filter((g) => !g.acked) : allGroups),
    [allGroups, alertsOnlyUnacked],
  );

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
            告警记录 ({allGroups.length})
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
          visibleGroups.length === 0 ? (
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
            visibleGroups.map((group) => {
              const { latest, items, totalOccurrences, acked, recovered, firstSeenAt, lastSeenAt } =
                group;
              const isMultiRow = items.length > 1;
              const isExpanded = expandedGroups.has(group.groupKey);
              const leftAccent = recovered
                ? 'border-l-sf-emerald'
                : latest.severity === 'error'
                  ? 'border-l-sf-crimson'
                  : latest.severity === 'warn'
                    ? 'border-l-sf-amber'
                    : 'border-l-sf-muted';
              const ackActionKey = isMultiRow
                ? `ack_group:${latest.ruleKey}:${latest.scopeKey}`
                : `ack:${latest.id}`;
              const showTimeSpan = totalOccurrences > 1 && firstSeenAt !== lastSeenAt;

              return (
                <article
                  key={group.groupKey}
                  className={`rounded-xl border border-[var(--sf-border)] border-l-2 ${leftAccent} bg-[var(--sf-im-bubble-assistant)] px-4 py-3 transition-opacity ${
                    acked ? 'opacity-65' : ''
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <StatusPill tone={severityTone(latest.severity)} size="sm">
                        {severityLabel(latest.severity)}
                      </StatusPill>
                      <h3 className="text-[13px] font-semibold text-sf-text">{latest.title}</h3>
                      {totalOccurrences > 1 ? (
                        <span
                          className="rounded-md border border-[var(--sf-border-strong)] bg-sf-recessed px-1.5 py-0.5 text-[10.5px] font-semibold text-sf-text sf-tabular"
                          title={`同类告警累计触发 ${totalOccurrences} 次`}
                        >
                          ×{totalOccurrences} 次
                        </span>
                      ) : null}
                      <code className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 font-mono text-[10px] text-sf-muted">
                        {latest.ruleKey}
                      </code>
                      {recovered ? (
                        <StatusPill tone="emerald" size="sm">
                          已恢复
                        </StatusPill>
                      ) : acked ? (
                        <span className="text-[10.5px] text-sf-emerald">已确认</span>
                      ) : null}
                    </div>
                    <span className="shrink-0 text-[11px] text-sf-muted sf-tabular">
                      {formatImListTime(lastSeenAt)}
                    </span>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-sf-text/90">
                    {latest.message}
                  </p>
                  {showTimeSpan ? (
                    <p className="mt-1 text-[10.5px] text-sf-muted sf-tabular">
                      首次 {formatImListTime(firstSeenAt)} · 最近 {formatImListTime(lastSeenAt)}
                    </p>
                  ) : null}

                  {isMultiRow && isExpanded ? (
                    <div className="mt-2.5 space-y-1.5 rounded-lg border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-3 py-2">
                      {items.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-start justify-between gap-2 text-[11px] text-sf-muted"
                        >
                          <div className="min-w-0 flex-1">
                            <span className="font-mono text-[10px] text-sf-muted/80">
                              #{item.id}
                            </span>
                            {(item.occurrenceCount ?? 1) > 1 ? (
                              <span className="ml-1.5 rounded bg-sf-recessed px-1 py-0.2 text-[10px] text-sf-text/80 sf-tabular">
                                ×{item.occurrenceCount}
                              </span>
                            ) : null}
                            <span className="ml-1.5 text-sf-text/80">{item.message}</span>
                          </div>
                          <span className="shrink-0 text-[10px] sf-tabular">
                            {formatImListTime(item.lastSeenAt || item.createdAt)}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sf-border-subtle)] pt-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[10.5px] text-sf-muted">
                        #{latest.id} · 作用域 {latest.scopeKey}
                        {latest.deliveryError ? ` · 投递异常：${latest.deliveryError}` : ''}
                      </span>
                      {isMultiRow ? (
                        <button
                          type="button"
                          onClick={() => toggleGroupExpanded(group.groupKey)}
                          className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-0.5 text-[10.5px] font-medium text-sf-muted transition-colors hover:text-sf-text"
                        >
                          {isExpanded ? `收起记录 (${items.length}) ▴` : `展开记录 (${items.length}) ▾`}
                        </button>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {latest.ruleKey === 'context_bloat' && latest.scopeKey ? (
                        <SpacefoldButton
                          variant={acked ? 'secondary' : 'primary'}
                          size="xs"
                          icon="orbitalSync"
                          loading={busyAction === `compact:${latest.id}`}
                          disabled={busyAction !== null || disconnected}
                          onClick={() =>
                            void onRunAction(`compact:${latest.id}`, {
                              type: 'compact_session',
                              sessionKey: latest.scopeKey,
                              alertId: latest.id,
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
                          loading={busyAction === ackActionKey}
                          disabled={busyAction !== null || disconnected}
                          onClick={() =>
                            void onRunAction(
                              ackActionKey,
                              isMultiRow
                                ? {
                                    type: 'ack_alert_group',
                                    ruleKey: latest.ruleKey,
                                    scopeKey: latest.scopeKey,
                                  }
                                : {
                                    type: 'ack_alert',
                                    alertId: latest.id,
                                  },
                            )
                          }
                        >
                          {isMultiRow ? `确认整组 (${items.length})` : '确认已读'}
                        </SpacefoldButton>
                      ) : null}
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        icon="sparkle"
                        disabled={disconnected}
                        onClick={() => askAboutGroup(group)}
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
