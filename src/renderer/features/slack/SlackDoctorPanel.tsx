import type { ReactElement } from 'react';
import type { SlackDoctorResult } from '../../../shared/types';
import { EmptyErrorState, GlassCard, SpacefoldButton, StatusPill } from '../../components/ui';
import { formatRelativeTime } from '../../lib/bridge';
import { assertNever, type AsyncState } from '../../lib/exhaustive';

export interface SlackDoctorPanelProps {
  readonly state: AsyncState<SlackDoctorResult> | { readonly status: 'idle' };
  readonly checkedAt?: number | null;
  readonly onRunDoctor: () => Promise<void>;
}

interface CheckRow {
  readonly label: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly warnOnly?: boolean;
}

export function SlackDoctorPanel({
  state,
  checkedAt,
  onRunDoctor,
}: SlackDoctorPanelProps): ReactElement {
  switch (state.status) {
    case 'idle':
      return (
        <EmptyErrorState
          kind="action"
          glyph="daemonShield"
          title="尚未运行 Slack 服务自检"
          description="点击下方按钮检查 local-im-agent 的 Slack 凭据、SQLite WAL 待办库、User Auth 与 Socket Mode 通道（绝不展示任何 Token）。"
          actions={
            <SpacefoldButton variant="primary" size="sm" icon="pulsarOps" onClick={() => void onRunDoctor()}>
              运行诊断 Doctor
            </SpacefoldButton>
          }
        />
      );

    case 'loading':
      return (
        <EmptyErrorState
          kind="loading"
          title="正在诊断 Slack 服务…"
          description="正在核验 local-im-agent 环境配置、SQLite 状态与 Socket Mode 连通性。"
        />
      );

    case 'error':
      return (
        <EmptyErrorState
          kind="error"
          title="自检执行失败"
          description={state.message}
          actions={
            <SpacefoldButton variant="primary" size="sm" icon="orbitalSync" onClick={() => void onRunDoctor()}>
              重新诊断
            </SpacefoldButton>
          }
        />
      );

    case 'ready': {
      const report = state.data;
      const rows: readonly CheckRow[] = [
        {
          label: `local-im-agent 凭据配置 (${report.envFilePath})`,
          ok: report.envFileExists,
          detail: report.envFileExists ? '已检测到凭据配置（敏感信息已脱敏）' : '未在 local-im-agent 中检测到 Slack 凭据',
        },
        {
          label: 'local-im-agent 待办库 (SQLite WAL)',
          ok: report.dbOk,
          detail: report.dbOk ? '读写正常' : '数据库不可用',
        },
        {
          label: 'Slack User 身份验证',
          ok: report.userAuthOk,
          detail: report.userAuthOk
            ? [report.userLabel, report.team].filter(Boolean).join(' · ') || '认证有效'
            : '身份验证失败或未配置',
        },
        {
          label: 'Socket Mode 实时通道',
          ok: report.socketModeOk,
          detail: report.socketModeOk ? '通道握手就绪' : '无法建立 Socket Mode 连接',
        },
        {
          label: '外部监听进程冲突检测',
          ok: !report.externalListenerRunning,
          warnOnly: report.externalListenerRunning,
          detail: report.externalListenerRunning
            ? '检测到外部 slack-inbox 监听进程，可能导致重复消费'
            : '无外部监听冲突',
        },
      ];

      return (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill
                tone={report.ok ? 'emerald' : 'crimson'}
                size="md"
                indicator="dot"
              >
                {report.ok ? '全部核心检查通过' : '发现配置或连接异常'}
              </StatusPill>
              {checkedAt ? (
                <span className="text-[11px] text-sf-muted sf-tabular">
                  上次自检 · {formatRelativeTime(checkedAt)}
                </span>
              ) : null}
            </div>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="orbitalSync"
              onClick={() => void onRunDoctor()}
            >
              重新检查
            </SpacefoldButton>
          </div>

          <div className="space-y-2">
            {rows.map((row) => (
              <GlassCard
                key={row.label}
                variant="recessed"
                padding="sm"
                className="flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="text-xs font-medium text-sf-text">{row.label}</p>
                  <p className="mt-0.5 text-[11px] text-sf-muted">{row.detail}</p>
                </div>
                <StatusPill
                  tone={row.ok ? 'emerald' : row.warnOnly ? 'amber' : 'crimson'}
                  indicator="dot"
                >
                  {row.ok ? '正常' : row.warnOnly ? '冲突' : '异常'}
                </StatusPill>
              </GlassCard>
            ))}
          </div>

          {report.missingRequiredScopes.length > 0 ? (
            <GlassCard variant="recessed" padding="sm" className="border-sf-crimson/20">
              <p className="text-xs font-medium text-sf-crimson">缺失必需 Scopes</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {report.missingRequiredScopes.map((scope) => (
                  <span
                    key={scope}
                    className="rounded-md border border-sf-crimson/20 bg-[var(--sf-crimson-soft)] px-2 py-0.5 font-mono text-[11px] text-sf-crimson"
                  >
                    {scope}
                  </span>
                ))}
              </div>
            </GlassCard>
          ) : null}

          {report.missingRecommendedScopes.length > 0 ? (
            <GlassCard variant="recessed" padding="sm" className="border-sf-amber/20">
              <p className="text-xs font-medium text-sf-amber">建议补充 Scopes</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {report.missingRecommendedScopes.map((scope) => (
                  <span
                    key={scope}
                    className="rounded-md border border-sf-amber/20 bg-[var(--sf-amber-soft)] px-2 py-0.5 font-mono text-[11px] text-sf-amber"
                  >
                    {scope}
                  </span>
                ))}
              </div>
            </GlassCard>
          ) : null}

          {report.error ? (
            <p
              role="alert"
              className="rounded-xl border border-sf-crimson/20 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson"
            >
              {report.error}
            </p>
          ) : null}
        </div>
      );
    }

    default:
      return assertNever(state, 'Unhandled SlackDoctorState');
  }
}
