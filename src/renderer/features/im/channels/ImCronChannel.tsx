import { memo, useCallback, useState, type FormEvent, type ReactElement } from 'react';
import type {
  LocalImChannelFeed,
  LocalImCronJob,
  LocalImCronRun,
} from '../../../../shared/local-im-types';
import { EmptyErrorState, SpacefoldButton, StatusPill, type StatusTone } from '../../../components/ui';
import { formatImListTime } from '../im-ui-utils';
import type { RunChannelActionFn } from './useChannelFeed';

export interface ImCronChannelProps {
  readonly data: Extract<LocalImChannelFeed, { readonly kind: 'cron' }>;
  readonly busyAction: string | null;
  readonly disconnected: boolean;
  readonly showCreateCron: boolean;
  readonly onChangeShowCreateCron: (show: boolean) => void;
  readonly onRunAction: RunChannelActionFn;
  readonly onAskAssistant: (prompt: string) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

const CRON_PRESETS: readonly { readonly label: string; readonly expr: string }[] = [
  { label: '每天 09:00', expr: '0 9 * * *' },
  { label: '每小时', expr: '0 * * * *' },
  { label: '工作日 18:00', expr: '0 18 * * 1-5' },
  { label: '每周一 09:30', expr: '30 9 * * 1' },
];

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export const ImCronChannel = memo(function ImCronChannel({
  data,
  busyAction,
  disconnected,
  showCreateCron,
  onChangeShowCreateCron,
  onRunAction,
  onAskAssistant,
  onNotify,
}: ImCronChannelProps): ReactElement {
  const [cronTab, setCronTab] = useState<'jobs' | 'runs'>('jobs');
  const [cronName, setCronName] = useState('');
  const [cronExpr, setCronExpr] = useState('0 9 * * *');
  const [cronPrompt, setCronPrompt] = useState('');
  const [cronOneShot, setCronOneShot] = useState(false);
  const [confirmDeleteJobId, setConfirmDeleteJobId] = useState<string | null>(null);

  const handleCreateCronSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>): Promise<void> => {
      e.preventDefault();
      const name = cronName.trim();
      const expr = cronExpr.trim();
      const prompt = cronPrompt.trim();
      if (!name || !expr || !prompt) {
        onNotify('请填写任务名称、Cron 表达式与执行指令', 'amber');
        return;
      }
      const ok = await onRunAction('create_cron', {
        type: 'create_cron',
        name,
        cronExpr: expr,
        prompt,
        oneShot: cronOneShot,
      });
      if (ok) {
        setCronName('');
        setCronExpr('0 9 * * *');
        setCronPrompt('');
        setCronOneShot(false);
        onChangeShowCreateCron(false);
        setCronTab('jobs');
      }
    },
    [cronExpr, cronName, cronOneShot, cronPrompt, onChangeShowCreateCron, onNotify, onRunAction],
  );

  const askAboutCronJob = useCallback(
    (job: LocalImCronJob): void => {
      onAskAssistant(
        `请帮我检查或优化这个定时任务：\n- 任务名：${job.name}\n- Cron：\`${job.cronExpr}\`（${job.cronDescription}）\n- 当前状态：${job.enabled ? '启用' : '暂停'}，最近结果：${job.lastStatus ?? '未运行'}\n- 指令：${job.prompt}`,
      );
    },
    [onAskAssistant],
  );

  const askAboutCronRun = useCallback(
    (run: LocalImCronRun): void => {
      onAskAssistant(
        `请帮我分析这次定时任务执行记录：\n- 任务名：${run.jobName}\n- 结果：${run.status}（耗时 ${formatDurationMs(run.durationMs)}）\n- 输出/错误：${run.error || run.summary || '无输出'}`,
      );
    },
    [onAskAssistant],
  );

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
      {/* Inline Create Cron Form */}
      {showCreateCron ? (
        <form
          onSubmit={(e) => void handleCreateCronSubmit(e)}
          className="shrink-0 border-b border-[var(--sf-border)] bg-sf-recessed px-5 py-4 space-y-3"
        >
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-sf-muted">任务名称</span>
              <input
                type="text"
                value={cronName}
                onChange={(e) => setCronName(e.target.value)}
                placeholder="例如：每日 Git 产出汇总"
                className="sf-input h-8 w-full rounded-lg px-2.5 text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-sf-muted">Cron 表达式（5 段）</span>
              <input
                type="text"
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                placeholder="0 9 * * *"
                className="sf-input h-8 w-full rounded-lg px-2.5 font-mono text-xs"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10.5px] text-sf-muted">常用周期：</span>
            {CRON_PRESETS.map((preset) => (
              <button
                key={preset.expr}
                type="button"
                onClick={() => setCronExpr(preset.expr)}
                className={`rounded-md border px-2 py-0.5 text-[10.5px] transition-colors ${
                  cronExpr.trim() === preset.expr
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                    : 'border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] text-sf-muted hover:text-sf-text'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-sf-muted">执行指令 (Prompt)</span>
            <textarea
              rows={2}
              value={cronPrompt}
              onChange={(e) => setCronPrompt(e.target.value)}
              placeholder="描述定时触发时希望 Agent 自动完成的任务…"
              className="sf-input w-full resize-none rounded-lg px-2.5 py-2 text-xs"
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-sf-muted">
              <input
                type="checkbox"
                checked={cronOneShot}
                onChange={(e) => setCronOneShot(e.target.checked)}
                className="rounded border-[var(--sf-border-strong)] accent-[var(--sf-accent)]"
              />
              <span>仅执行一次后自动关闭（One-Shot）</span>
            </label>
            <div className="flex items-center gap-2">
              <SpacefoldButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onChangeShowCreateCron(false)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                type="submit"
                variant="primary"
                size="xs"
                loading={busyAction === 'create_cron'}
                disabled={busyAction !== null || disconnected}
              >
                创建任务
              </SpacefoldButton>
            </div>
          </div>
        </form>
      ) : null}

      {/* Sub-tab bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] px-5 py-2.5">
        <div className="inline-flex items-center gap-1 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-0.5">
          <button
            type="button"
            onClick={() => setCronTab('jobs')}
            className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
              cronTab === 'jobs'
                ? 'bg-sf-elevated text-sf-text border border-[var(--sf-border)]'
                : 'border border-transparent text-sf-muted hover:text-sf-text'
            }`}
          >
            定时任务 ({data.jobs.length})
          </button>
          <button
            type="button"
            onClick={() => setCronTab('runs')}
            className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
              cronTab === 'runs'
                ? 'bg-sf-elevated text-sf-text border border-[var(--sf-border)]'
                : 'border border-transparent text-sf-muted hover:text-sf-text'
            }`}
          >
            执行记录 ({data.runs.length})
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-2.5">
        {!data.available ? (
          <EmptyErrorState
            kind="empty"
            variant="bare"
            title="定时任务调度器未启用"
            description="当前 local-im-agent 实例未启用 CronScheduler。"
          />
        ) : cronTab === 'jobs' ? (
          data.jobs.length === 0 ? (
            <EmptyErrorState
              kind="empty"
              variant="bare"
              glyph="snoozeClock"
              title="还没有定时任务"
              description="创建一个 Cron 定时任务，让 Agent 定时巡检项目、同步进度或自动发送总结。"
              actions={
                <SpacefoldButton
                  variant="primary"
                  size="sm"
                  icon="plus"
                  disabled={disconnected}
                  onClick={() => onChangeShowCreateCron(true)}
                >
                  新建定时任务
                </SpacefoldButton>
              }
            />
          ) : (
            data.jobs.map((job) => (
              <article
                key={job.id}
                className={`rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-4 py-3.5 space-y-2.5 ${
                  job.enabled ? '' : 'opacity-70'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[13px] font-semibold text-sf-text">{job.name}</h3>
                      <code className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 font-mono text-[10.5px] text-sf-muted">
                        {job.cronExpr}
                      </code>
                      <span className="text-[11px] text-sf-muted">{job.cronDescription}</span>
                      {job.oneShot ? (
                        <StatusPill tone="neutral" size="sm">
                          单次
                        </StatusPill>
                      ) : null}
                      {job.lastStatus ? (
                        <StatusPill
                          tone={
                            job.lastStatus === 'ok'
                              ? 'emerald'
                              : job.lastStatus === 'failed'
                                ? 'crimson'
                                : 'amber'
                          }
                          size="sm"
                        >
                          {job.lastStatus === 'ok'
                            ? '上次成功'
                            : job.lastStatus === 'failed'
                              ? '上次失败'
                              : '执行中'}
                        </StatusPill>
                      ) : null}
                    </div>
                    <p className="text-[11px] text-sf-muted sf-tabular">
                      累计运行 {job.runCount} 次
                      {job.nextRunAt ? ` · 下次执行：${formatImListTime(job.nextRunAt)}` : ''}
                      {job.lastRunAt ? ` · 上次：${formatImListTime(job.lastRunAt)}` : ''}
                    </p>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <SpacefoldButton
                      variant="secondary"
                      size="xs"
                      icon="pulsarOps"
                      loading={busyAction === `run:${job.id}`}
                      disabled={busyAction !== null || disconnected}
                      onClick={() =>
                        void onRunAction(`run:${job.id}`, { type: 'run_cron', jobId: job.id })
                      }
                    >
                      立即运行
                    </SpacefoldButton>
                    <SpacefoldButton
                      variant={job.enabled ? 'primary' : 'secondary'}
                      size="xs"
                      loading={busyAction === `toggle:${job.id}`}
                      disabled={busyAction !== null || disconnected}
                      onClick={() =>
                        void onRunAction(`toggle:${job.id}`, {
                          type: 'toggle_cron',
                          jobId: job.id,
                          enabled: !job.enabled,
                        })
                      }
                    >
                      {job.enabled ? '已启用' : '已暂停'}
                    </SpacefoldButton>
                    {confirmDeleteJobId === job.id ? (
                      <div className="inline-flex items-center gap-1">
                        <SpacefoldButton
                          variant="danger"
                          size="xs"
                          icon="trash"
                          loading={busyAction === `del:${job.id}`}
                          disabled={busyAction !== null || disconnected}
                          onClick={() => {
                            void onRunAction(`del:${job.id}`, {
                              type: 'delete_cron',
                              jobId: job.id,
                            }).then(() => setConfirmDeleteJobId(null));
                          }}
                        >
                          确认删除
                        </SpacefoldButton>
                        <SpacefoldButton
                          variant="ghost"
                          size="xs"
                          disabled={busyAction === `del:${job.id}`}
                          onClick={() => setConfirmDeleteJobId(null)}
                        >
                          取消
                        </SpacefoldButton>
                      </div>
                    ) : (
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        icon="trash"
                        aria-label={`删除定时任务 ${job.name}`}
                        disabled={busyAction !== null || disconnected}
                        onClick={() => setConfirmDeleteJobId(job.id)}
                      />
                    )}
                  </div>
                </div>

                <p className="rounded-lg border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-3 py-2 text-xs leading-relaxed text-sf-text/90">
                  {job.prompt}
                </p>
                {job.lastError ? (
                  <p className="text-[11px] text-sf-crimson">最近错误：{job.lastError}</p>
                ) : null}

                <div className="flex justify-end">
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    icon="sparkle"
                    onClick={() => askAboutCronJob(job)}
                  >
                    让主助手优化 →
                  </SpacefoldButton>
                </div>
              </article>
            ))
          )
        ) : data.runs.length === 0 ? (
          <EmptyErrorState
            kind="empty"
            variant="bare"
            title="暂无执行记录"
            description="定时任务运行后的耗时与输出摘要会按时间倒序展示在这里。"
          />
        ) : (
          data.runs.map((run) => (
            <article
              key={run.id}
              className="rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-4 py-3 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill tone={run.status === 'ok' ? 'emerald' : 'crimson'} size="sm">
                    {run.status === 'ok' ? '成功' : '失败'}
                  </StatusPill>
                  <span className="text-[13px] font-semibold text-sf-text">{run.jobName}</span>
                  <span className="text-[11px] text-sf-muted sf-tabular">
                    耗时 {formatDurationMs(run.durationMs)}
                  </span>
                </div>
                <span className="text-[11px] text-sf-muted sf-tabular">
                  {formatImListTime(run.finishedAt || run.startedAt)}
                </span>
              </div>
              <p className="whitespace-pre-wrap text-xs leading-relaxed text-sf-text/90">
                {run.error || run.summary || '（无输出摘要）'}
              </p>
              <div className="flex justify-end">
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="sparkle"
                  onClick={() => askAboutCronRun(run)}
                >
                  让主助手排查 →
                </SpacefoldButton>
              </div>
            </article>
          ))
        )}
      </div>
    </div>
  );
});
