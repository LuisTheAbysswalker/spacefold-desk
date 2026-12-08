import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from 'react';
import type {
  LocalImAlertEvent,
  LocalImChannelActionPayload,
  LocalImChannelFeed,
  LocalImChat,
  LocalImCronJob,
  LocalImCronRun,
  LocalImIntelRawItem,
  LocalImIntelTopic,
  LocalImManagedChannelId,
  LocalImMessage,
  LocalImTodoItem,
  SpacefoldDeskApi,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldOrb,
  StatusPill,
  type StatusTone,
} from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import { ImAvatar } from './ImAvatar';
import { ImMarkdownContent } from './im-markdown';
import { formatImClock, formatImListTime, isChatMuted } from './im-ui-utils';

export interface ImChannelPaneProps {
  readonly api: SpacefoldDeskApi;
  readonly chat: LocalImChat;
  readonly channelId: LocalImManagedChannelId;
  readonly disconnected: boolean;
  readonly refreshSignal: string;
  readonly onTogglePin: () => void;
  readonly onToggleMute: () => void;
  readonly onCopyText: (text: string, label?: string) => void;
  readonly onOpenUrl: (url: string) => void;
  readonly onOpenFileChip: (fileUrl: string, label: string) => void;
  readonly onAskAssistant: (prompt: string) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

const CRON_PRESETS: readonly { readonly label: string; readonly expr: string }[] = [
  { label: '每天 09:00', expr: '0 9 * * *' },
  { label: '每小时', expr: '0 * * * *' },
  { label: '工作日 18:00', expr: '0 18 * * 1-5' },
  { label: '每周一 09:30', expr: '30 9 * * 1' },
];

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

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCalendarRange(startAt: string, endAt: string | null | undefined, allDay: boolean): string {
  if (allDay) return '全天';
  const start = formatImClock(startAt) || startAt;
  const end = endAt ? formatImClock(endAt) : '';
  return end ? `${start}–${end}` : start;
}

function formatCooldownLabel(sec: number): string {
  if (sec <= 0) return '无冷却';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟`;
  return `${(sec / 3600).toFixed(sec % 3600 === 0 ? 0 : 1)} 小时`;
}

export const ImChannelPane = memo(function ImChannelPane({
  api,
  chat,
  channelId,
  disconnected,
  refreshSignal,
  onTogglePin,
  onToggleMute,
  onCopyText,
  onOpenUrl,
  onOpenFileChip,
  onAskAssistant,
  onNotify,
}: ImChannelPaneProps): ReactElement {
  const [feed, setFeed] = useState<LocalImChannelFeed | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Sub-view UI states
  const [alertsTab, setAlertsTab] = useState<'history' | 'rules'>('history');
  const [alertsOnlyUnacked, setAlertsOnlyUnacked] = useState(false);

  const [newTodoTitle, setNewTodoTitle] = useState('');
  const [newTodoPriority, setNewTodoPriority] = useState<'normal' | 'high'>('normal');

  const [cronTab, setCronTab] = useState<'jobs' | 'runs'>('jobs');
  const [showCreateCron, setShowCreateCron] = useState(false);
  const [cronName, setCronName] = useState('');
  const [cronExpr, setCronExpr] = useState('0 9 * * *');
  const [cronPrompt, setCronPrompt] = useState('');
  const [cronOneShot, setCronOneShot] = useState(false);
  const [confirmDeleteJobId, setConfirmDeleteJobId] = useState<string | null>(null);

  const [selectedIntelTopicId, setSelectedIntelTopicId] = useState<string | null>(null);
  const [switchingIntelTopic, setSwitchingIntelTopic] = useState(false);

  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeChannelIdRef = useRef<LocalImManagedChannelId>(channelId);
  activeChannelIdRef.current = channelId;
  const feedRef = useRef<LocalImChannelFeed | null>(null);
  const loadedChannelIdRef = useRef<LocalImManagedChannelId | null>(null);
  const busyActionRef = useRef<string | null>(null);
  const prevIntelTopicIdRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset per-channel local sub-state when switching channels
  useEffect(() => {
    feedRef.current = null;
    loadedChannelIdRef.current = null;
    busyActionRef.current = null;
    prevIntelTopicIdRef.current = null;
    setFeed(null);
    setLoading(true);
    setErrorText(null);
    setBusyAction(null);
    setShowCreateCron(false);
    setConfirmDeleteJobId(null);
    setSelectedIntelTopicId(null);
    setSwitchingIntelTopic(false);
  }, [channelId]);

  const loadFeed = useCallback(
    async (opts?: {
      readonly silent?: boolean;
      readonly topicId?: string | null;
      readonly topicSwitch?: boolean;
    }): Promise<void> => {
      const targetChannelId = channelId;
      const seq = ++loadSeqRef.current;
      if (!opts?.silent) {
        setLoading(true);
      }
      if (opts?.topicSwitch) {
        setSwitchingIntelTopic(true);
      }
      setErrorText(null);
      try {
        const topicIdParam =
          targetChannelId === 'channel:intel'
            ? (opts?.topicId !== undefined ? opts.topicId : selectedIntelTopicId) ?? undefined
            : undefined;
        const res = await api.im.getChannelFeed({
          channelId: targetChannelId,
          ...(topicIdParam ? { topicId: topicIdParam } : {}),
        });
        if (
          !mountedRef.current ||
          loadSeqRef.current !== seq ||
          activeChannelIdRef.current !== targetChannelId
        ) {
          return;
        }
        if (!res.ok) {
          setErrorText(res.message);
          return;
        }
        feedRef.current = res.feed;
        loadedChannelIdRef.current = targetChannelId;
        setFeed(res.feed);
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          loadSeqRef.current !== seq ||
          activeChannelIdRef.current !== targetChannelId
        ) {
          return;
        }
        setErrorText(getErrorMessage(err, '加载频道数据失败'));
      } finally {
        if (
          mountedRef.current &&
          loadSeqRef.current === seq &&
          activeChannelIdRef.current === targetChannelId
        ) {
          setLoading(false);
          setSwitchingIntelTopic(false);
        }
      }
    },
    [api.im, channelId, selectedIntelTopicId],
  );

  useEffect(() => {
    if (disconnected) {
      setLoading(false);
      setSwitchingIntelTopic(false);
      return;
    }
    const hasLoadedCurrentChannel =
      loadedChannelIdRef.current === channelId && feedRef.current !== null;
    const isIntelTopicSwitch =
      channelId === 'channel:intel' &&
      hasLoadedCurrentChannel &&
      prevIntelTopicIdRef.current !== selectedIntelTopicId;
    prevIntelTopicIdRef.current = selectedIntelTopicId;
    void loadFeed({
      silent: hasLoadedCurrentChannel,
      topicSwitch: isIntelTopicSwitch,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId, disconnected, refreshSignal, selectedIntelTopicId]);

  const runAction = useCallback(
    async (actionKey: string, action: LocalImChannelActionPayload): Promise<boolean> => {
      if (busyActionRef.current !== null || disconnected) return false;
      const targetChannelId = channelId;
      const actionLoadSeq = ++loadSeqRef.current;
      busyActionRef.current = actionKey;
      setBusyAction(actionKey);
      try {
        const res = await api.im.runChannelAction({ channelId: targetChannelId, action });
        if (!mountedRef.current || activeChannelIdRef.current !== targetChannelId) {
          return false;
        }
        if (!res.ok) {
          onNotify(res.message, 'crimson');
          return false;
        }
        if (loadSeqRef.current === actionLoadSeq && activeChannelIdRef.current === targetChannelId) {
          feedRef.current = res.feed;
          loadedChannelIdRef.current = targetChannelId;
          setFeed(res.feed);
          setErrorText(null);
        }
        if (res.message) {
          onNotify(res.message, 'emerald');
        }
        return true;
      } catch (err: unknown) {
        if (mountedRef.current && activeChannelIdRef.current === targetChannelId) {
          onNotify(getErrorMessage(err, '频道操作执行失败'), 'crimson');
        }
        return false;
      } finally {
        if (busyActionRef.current === actionKey) {
          busyActionRef.current = null;
        }
        if (mountedRef.current && activeChannelIdRef.current === targetChannelId) {
          setBusyAction(null);
        }
      }
    },
    [api.im, channelId, disconnected, onNotify],
  );

  const handleCopyCode = useCallback(
    (code: string): void => {
      onCopyText(code, '已复制代码片段');
    },
    [onCopyText],
  );

  const handleAddTodoSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>): Promise<void> => {
      e.preventDefault();
      const trimmed = newTodoTitle.trim();
      if (!trimmed) return;
      const ok = await runAction('add_todo', {
        type: 'add_todo',
        title: trimmed,
        priority: newTodoPriority,
      });
      if (ok) {
        setNewTodoTitle('');
        setNewTodoPriority('normal');
      }
    },
    [newTodoPriority, newTodoTitle, runAction],
  );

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
      const ok = await runAction('create_cron', {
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
        setShowCreateCron(false);
        setCronTab('jobs');
      }
    },
    [cronExpr, cronName, cronOneShot, cronPrompt, onNotify, runAction],
  );

  const muted = isChatMuted(chat);

  const headerSummary = useMemo((): string => {
    if (!feed) return chat.subtitle || '推送频道';
    switch (feed.kind) {
      case 'alerts':
        return feed.unackedCount > 0
          ? `${feed.unackedCount} 条未确认 · 共 ${feed.rules.length} 条监控规则`
          : `全部已确认 · ${feed.rules.filter((r) => r.enabled).length}/${feed.rules.length} 规则运行中`;
      case 'briefing':
        return `${feed.todayTodos.length} 项待办 · ${feed.todayEvents.length} 项今日日程 · ${feed.briefings.length} 份历史简报`;
      case 'cron': {
        const activeJobs = feed.jobs.filter((j) => j.enabled).length;
        return `${activeJobs}/${feed.jobs.length} 个任务启用 · 最近 ${feed.runs.length} 次执行`;
      }
      case 'intel':
        return feed.stats
          ? `${feed.stats.enabledTopicCount}/${feed.stats.topicCount} 个主题 · ${feed.stats.totalRawItems} 条缓存情报`
          : `${feed.topics.length} 个订阅主题`;
    }
  }, [chat.subtitle, feed]);

  // Helper prompt builders for 1-click handoff to 主助手
  const askAboutAlert = useCallback(
    (alert: LocalImAlertEvent): void => {
      onAskAssistant(
        `请帮我排查这条系统告警：\n- 告警标题：${alert.title}\n- 规则键：${alert.ruleKey}（级别：${alert.severity}）\n- 时间：${alert.createdAt}\n- 详情：${alert.message}`,
      );
    },
    [onAskAssistant],
  );

  const askAboutBriefing = useCallback(
    (msg: LocalImMessage): void => {
      const excerpt = msg.textMd.slice(0, 1500);
      onAskAssistant(`请帮我提炼并梳理这份早报的行动重点：\n\n${excerpt}`);
    },
    [onAskAssistant],
  );

  const askAboutTodo = useCallback(
    (todo: LocalImTodoItem): void => {
      onAskAssistant(
        `请帮我推进这条待办任务：「${todo.title}」${todo.dueAt ? `（截止：${todo.dueAt}）` : ''}。请给出拆分步骤或直接协助执行。`,
      );
    },
    [onAskAssistant],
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

  const askAboutIntelTopic = useCallback(
    (topic: LocalImIntelTopic): void => {
      const digestExcerpt = topic.latestDigest?.content.slice(0, 1600) ?? '';
      onAskAssistant(
        digestExcerpt
          ? `请基于情报主题「${topic.name}」的最新摘要做进一步深度分析与机会提炼：\n\n${digestExcerpt}`
          : `请帮我总结情报主题「${topic.name}」的近期重点动态。`,
      );
    },
    [onAskAssistant],
  );

  const askAboutIntelItem = useCallback(
    (item: LocalImIntelRawItem): void => {
      onAskAssistant(
        `请帮我快速解读这条情报并说明对我的影响：\n- 标题：${item.title}\n- 来源：${item.sourceLabel}\n- 链接：${item.url}\n- 摘要：${item.summary || '（无摘要）'}`,
      );
    },
    [onAskAssistant],
  );

  const renderHeaderActions = (): ReactElement => {
    const busy = busyAction !== null;
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {channelId === 'channel:alerts' ? (
          <>
            {feed?.kind === 'alerts' && feed.unackedCount > 0 ? (
              <SpacefoldButton
                variant="primary"
                size="xs"
                icon="checkMark"
                loading={busyAction === 'ack_all_alerts'}
                disabled={busy || disconnected}
                onClick={() => void runAction('ack_all_alerts', { type: 'ack_all_alerts' })}
              >
                全部确认 ({feed.unackedCount})
              </SpacefoldButton>
            ) : null}
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="warning"
              loading={busyAction === 'test_alert'}
              disabled={busy || disconnected}
              onClick={() => void runAction('test_alert', { type: 'test_alert' })}
            >
              测试告警
            </SpacefoldButton>
          </>
        ) : null}

        {channelId === 'channel:briefing' ? (
          <>
            <SpacefoldButton
              variant="primary"
              size="xs"
              icon="sunNova"
              loading={busyAction === 'generate_briefing'}
              disabled={busy || disconnected}
              onClick={() => void runAction('generate_briefing', { type: 'generate_briefing' })}
            >
              生成今日早报
            </SpacefoldButton>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="sparkle"
              loading={busyAction === 'generate_weekly'}
              disabled={busy || disconnected}
              onClick={() => void runAction('generate_weekly', { type: 'generate_weekly' })}
            >
              生成周报
            </SpacefoldButton>
          </>
        ) : null}

        {channelId === 'channel:cron' ? (
          <SpacefoldButton
            variant="primary"
            size="xs"
            icon="plus"
            disabled={busy || disconnected}
            onClick={() => setShowCreateCron((prev) => !prev)}
          >
            {showCreateCron ? '收起表单' : '新建定时任务'}
          </SpacefoldButton>
        ) : null}

        {channelId === 'channel:intel' ? (
          <SpacefoldButton
            variant="primary"
            size="xs"
            icon="orbitalSync"
            loading={busyAction === 'refresh_all_intel'}
            disabled={busy || disconnected}
            onClick={() => void runAction('refresh_all_intel', { type: 'refresh_all_intel' })}
          >
            抓取最新情报
          </SpacefoldButton>
        ) : null}

        <SpacefoldButton
          variant="ghost"
          size="xs"
          icon="orbitalSync"
          loading={loading && feed !== null}
          disabled={disconnected}
          aria-label="刷新频道内容"
          title="刷新频道内容"
          onClick={() => void loadFeed({ silent: true })}
        />
        <SpacefoldButton
          variant="ghost"
          size="xs"
          icon="snoozeClock"
          aria-label={muted ? '取消静音' : '静音频道'}
          title={muted ? '取消静音' : '静音 24 小时'}
          onClick={onToggleMute}
          className={muted ? 'text-sf-amber' : ''}
        />
        <button
          type="button"
          onClick={onTogglePin}
          title={chat.pinnedRank > 0 ? '取消置顶' : '置顶频道'}
          aria-label={chat.pinnedRank > 0 ? '取消置顶' : '置顶频道'}
          className={`h-7 rounded-lg border px-2 text-[11px] font-medium transition-colors ${
            chat.pinnedRank > 0
              ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
              : 'border-transparent text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text'
          }`}
        >
          {chat.pinnedRank > 0 ? '已置顶' : '置顶'}
        </button>
      </div>
    );
  };

  const renderAlertsBody = (data: Extract<LocalImChannelFeed, { kind: 'alerts' }>): ReactElement => {
    const visibleAlerts = alertsOnlyUnacked
      ? data.alerts.filter((a) => !a.acknowledgedAt)
      : data.alerts;

    return (
      <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
        {/* Sub-tab bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] px-5 py-2.5">
          <div className="inline-flex items-center gap-1 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-0.5">
            <button
              type="button"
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
                    onClick={() => void runAction('test_alert', { type: 'test_alert' })}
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
                        {acked ? (
                          <span className="text-[10.5px] text-sf-emerald">已确认</span>
                        ) : null}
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
                      <div className="flex items-center gap-1.5">
                        {!acked ? (
                          <SpacefoldButton
                            variant="secondary"
                            size="xs"
                            icon="checkMark"
                            loading={busyAction === `ack:${alert.id}`}
                            disabled={busyAction !== null || disconnected}
                            onClick={() =>
                              void runAction(`ack:${alert.id}`, {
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
                        ? `阈值：${rule.threshold}${rule.thresholdUnit ? ` ${rule.thresholdUnit}` : ''} · `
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
                      void runAction(`rule:${rule.ruleKey}`, {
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
  };

  const renderBriefingBody = (
    data: Extract<LocalImChannelFeed, { kind: 'briefing' }>,
  ): ReactElement => {
    return (
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
        {/* Top 2-column full-width live strip: Todos + Today's Calendar */}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(300px,1fr))] gap-4">
          {/* Today's Open Todos */}
          <section
            aria-label="今日待办"
            className="flex flex-col rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] p-4 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-tight text-sf-text">
                待办清单 ({data.todayTodos.length})
              </h3>
              <span className="text-[10.5px] text-sf-muted">回车快速新增</span>
            </div>

            <form onSubmit={(e) => void handleAddTodoSubmit(e)} className="flex items-center gap-1.5">
              <input
                type="text"
                value={newTodoTitle}
                onChange={(e) => setNewTodoTitle(e.target.value)}
                placeholder="添加一条待办事项…"
                disabled={busyAction !== null || disconnected}
                className="sf-input h-8 flex-1 rounded-lg px-2.5 text-xs"
              />
              <button
                type="button"
                title="切换高优先级"
                onClick={() =>
                  setNewTodoPriority((prev) => (prev === 'high' ? 'normal' : 'high'))
                }
                className={`h-8 rounded-lg border px-2 text-[11px] font-medium transition-colors ${
                  newTodoPriority === 'high'
                    ? 'border-sf-amber/40 bg-[var(--sf-amber-soft)] text-sf-amber'
                    : 'border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] text-sf-muted hover:text-sf-text'
                }`}
              >
                {newTodoPriority === 'high' ? '高优' : '普通'}
              </button>
              <SpacefoldButton
                type="submit"
                variant="secondary"
                size="xs"
                loading={busyAction === 'add_todo'}
                disabled={!newTodoTitle.trim() || busyAction !== null || disconnected}
              >
                添加
              </SpacefoldButton>
            </form>

            {data.todayTodos.length === 0 ? (
              <p className="py-3 text-center text-xs text-sf-muted">暂无未完成待办</p>
            ) : (
              <ul className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
                {data.todayTodos.map((todo) => (
                  <li
                    key={todo.id}
                    className="group flex items-center justify-between gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-2.5 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        aria-label={`完成待办：${todo.title}`}
                        disabled={busyAction !== null || disconnected}
                        onClick={() =>
                          void runAction(`todo:${todo.id}`, {
                            type: 'complete_todo',
                            todoId: todo.id,
                          })
                        }
                        className="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-[var(--sf-border-strong)] bg-sf-recessed text-sf-muted transition hover:border-sf-emerald hover:text-sf-emerald"
                      >
                        <CosmicIcon glyph="checkMark" size={10} />
                      </button>
                      <span className="truncate text-xs text-sf-text">{todo.title}</span>
                      {todo.priority === 'high' ? (
                        <span className="shrink-0 rounded bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[9.5px] font-semibold text-sf-amber">
                          高优
                        </span>
                      ) : null}
                      {todo.dueAt ? (
                        <span className="shrink-0 text-[10px] text-sf-muted sf-tabular">
                          {todo.dueAt.slice(0, 10)}
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => askAboutTodo(todo)}
                      className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] text-sf-muted opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 hover:bg-sf-accent-soft hover:text-sf-text"
                    >
                      交给助手 →
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Today's Calendar Events */}
          <section
            aria-label="今日日程"
            className="flex flex-col rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] p-4 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-tight text-sf-text">
                今日日程 ({data.todayEvents.length})
              </h3>
              {data.profiles.length > 0 ? (
                <span className="text-[10.5px] text-sf-muted">
                  定时早报：{data.profiles[0]?.cronDescription || data.profiles[0]?.cronExpr}
                </span>
              ) : null}
            </div>

            {data.todayEvents.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center py-6 text-center">
                <p className="text-xs text-sf-muted">今日暂无已同步的日历日程</p>
                <p className="mt-1 text-[11px] text-sf-muted/80">
                  可在主助手中订阅 ICS 日历源，每日早报会自动汇总会议提醒。
                </p>
              </div>
            ) : (
              <ul className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
                {data.todayEvents.map((ev) => (
                  <li
                    key={`${ev.feedId}:${ev.uid}:${ev.startAt}`}
                    className="rounded-lg border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-3 py-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-sf-text">{ev.title}</span>
                      <span className="shrink-0 font-mono text-[10.5px] text-sf-muted sf-tabular">
                        {formatCalendarRange(ev.startAt, ev.endAt, ev.allDay)}
                      </span>
                    </div>
                    {ev.location || ev.feedName ? (
                      <p className="mt-1 truncate text-[10.5px] text-sf-muted">
                        {[ev.location, ev.feedName].filter(Boolean).join(' · ')}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        {/* Rendered Morning Briefings & Weekly Reviews */}
        <section aria-label="早报与复盘记录" className="space-y-3">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] pb-2">
            <h3 className="text-xs font-semibold tracking-tight text-sf-text">
              早报与复盘流 ({data.briefings.length})
            </h3>
            <span className="text-[10.5px] text-sf-muted">
              整合天气、日程、待办、情报摘要与代码产出
            </span>
          </div>

          {data.briefings.length === 0 ? (
            <EmptyErrorState
              kind="empty"
              variant="bare"
              glyph="sunNova"
              title="还没有生成早报"
              description="点击下方按钮立即汇总今日待办、日程、情报摘要并存档在此。"
              actions={
                <SpacefoldButton
                  variant="primary"
                  size="sm"
                  icon="sunNova"
                  loading={busyAction === 'generate_briefing'}
                  disabled={busyAction !== null || disconnected}
                  onClick={() => void runAction('generate_briefing', { type: 'generate_briefing' })}
                >
                  立即生成今日早报
                </SpacefoldButton>
              }
            />
          ) : (
            <div className="space-y-3">
              {data.briefings.map((msg) => (
                <article
                  key={msg.id}
                  className="rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-5 py-4 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] pb-2.5">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-sf-text">
                        {msg.senderName || '早报频道'}
                      </span>
                      <span className="text-[11px] text-sf-muted sf-tabular">
                        {formatImListTime(msg.createdAt)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        icon="holoCopy"
                        onClick={() => onCopyText(msg.textMd, '已复制早报内容')}
                      >
                        复制
                      </SpacefoldButton>
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="sparkle"
                        onClick={() => askAboutBriefing(msg)}
                      >
                        让主助手解读 →
                      </SpacefoldButton>
                    </div>
                  </div>
                  <ImMarkdownContent
                    text={msg.textMd}
                    onOpenUrl={onOpenUrl}
                    onOpenFileChip={onOpenFileChip}
                    onCopyCode={handleCopyCode}
                  />
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  };

  const renderCronBody = (data: Extract<LocalImChannelFeed, { kind: 'cron' }>): ReactElement => {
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
                  onClick={() => setShowCreateCron(false)}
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
                    onClick={() => setShowCreateCron(true)}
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
                          void runAction(`run:${job.id}`, { type: 'run_cron', jobId: job.id })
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
                          void runAction(`toggle:${job.id}`, {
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
                              void runAction(`del:${job.id}`, {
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
  };

  const renderIntelBody = (data: Extract<LocalImChannelFeed, { kind: 'intel' }>): ReactElement => {
    const activeTopic = selectedIntelTopicId
      ? data.topics.find((t) => t.id === selectedIntelTopicId) ?? null
      : null;
    const topicsWithDigests = activeTopic
      ? activeTopic.latestDigest
        ? [activeTopic]
        : []
      : data.topics.filter((t) => Boolean(t.latestDigest));

    return (
      <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
        {/* Topic Filter Pills */}
        {data.topics.length > 0 ? (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--sf-border-subtle)] px-5 py-2.5">
            <button
              type="button"
              onClick={() => setSelectedIntelTopicId(null)}
              className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                selectedIntelTopicId === null
                  ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                  : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
              }`}
            >
              全部主题 ({data.topics.length})
            </button>
            {data.topics.map((topic) => {
              const selected = selectedIntelTopicId === topic.id;
              return (
                <button
                  key={topic.id}
                  type="button"
                  onClick={() => setSelectedIntelTopicId(topic.id)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    selected
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                      : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                  } ${!topic.enabled ? 'opacity-60' : ''}`}
                >
                  <span>{topic.name}</span>
                  {!topic.enabled ? <span className="text-[9.5px]">(停用)</span> : null}
                </button>
              );
            })}
          </div>
        ) : null}

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {switchingIntelTopic ? (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-3 py-1.5 text-[11px] text-sf-muted"
            >
              <SpacefoldOrb size={12} />
              <span>正在加载所选主题情报…</span>
            </div>
          ) : null}
          {!data.available ? (
            <EmptyErrorState
              kind="empty"
              variant="bare"
              title="情报雷达未启用"
              description="当前 local-im-agent 实例未启用 IntelHub 模块。"
            />
          ) : (
            <>
              {/* Selected Topic Controls Bar */}
              {activeTopic ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-4 py-3">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[13px] font-semibold text-sf-text">{activeTopic.name}</h3>
                      <StatusPill
                        tone={activeTopic.enabled ? 'emerald' : 'neutral'}
                        size="sm"
                      >
                        {activeTopic.enabled ? '自动刷新中' : '已停用'}
                      </StatusPill>
                      <span className="text-[11px] text-sf-muted">
                        {activeTopic.refreshCronDescription}
                      </span>
                    </div>
                    {activeTopic.description ? (
                      <p className="text-xs text-sf-muted">{activeTopic.description}</p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <SpacefoldButton
                      variant="primary"
                      size="xs"
                      icon="orbitalSync"
                      loading={busyAction === `intel:${activeTopic.id}`}
                      disabled={busyAction !== null || disconnected}
                      onClick={() =>
                        void runAction(`intel:${activeTopic.id}`, {
                          type: 'refresh_intel',
                          topicId: activeTopic.id,
                          filterTopicId: selectedIntelTopicId ?? undefined,
                        })
                      }
                    >
                      立即抓取本主题
                    </SpacefoldButton>
                    <SpacefoldButton
                      variant="secondary"
                      size="xs"
                      loading={busyAction === `toggle-intel:${activeTopic.id}`}
                      disabled={busyAction !== null || disconnected}
                      onClick={() =>
                        void runAction(`toggle-intel:${activeTopic.id}`, {
                          type: 'toggle_intel_topic',
                          topicId: activeTopic.id,
                          enabled: !activeTopic.enabled,
                          filterTopicId: selectedIntelTopicId ?? undefined,
                        })
                      }
                    >
                      {activeTopic.enabled ? '停用' : '启用'}
                    </SpacefoldButton>
                    <SpacefoldButton
                      variant="ghost"
                      size="xs"
                      icon="sparkle"
                      onClick={() => askAboutIntelTopic(activeTopic)}
                    >
                      让主助手深挖 →
                    </SpacefoldButton>
                  </div>
                </div>
              ) : null}

              {/* Compiled L2 Topic Digests */}
              {topicsWithDigests.length > 0 ? (
                <section aria-label="最新情报摘要" className="space-y-3">
                  <div className="flex items-center justify-between border-b border-[var(--sf-border-subtle)] pb-2">
                    <h3 className="text-xs font-semibold tracking-tight text-sf-text">
                      专题摘要 ({topicsWithDigests.length})
                    </h3>
                    <span className="text-[10.5px] text-sf-muted">
                      本地 L2 缓存复用 · 零重复 Token 消耗
                    </span>
                  </div>
                  {topicsWithDigests.map((topic) => {
                    const digest = topic.latestDigest!;
                    return (
                      <article
                        key={topic.id}
                        className="rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-5 py-4 space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] pb-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-semibold text-sf-text">
                              {digest.title || topic.name}
                            </span>
                            <span className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 text-[10px] text-sf-muted">
                              {digest.itemCount} 条来源
                            </span>
                            <span className="text-[11px] text-sf-muted sf-tabular">
                              更新于 {formatImListTime(digest.createdAt)}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <SpacefoldButton
                              variant="ghost"
                              size="xs"
                              icon="orbitalSync"
                              loading={busyAction === `intel:${topic.id}`}
                              disabled={busyAction !== null || disconnected}
                              onClick={() =>
                                void runAction(`intel:${topic.id}`, {
                                  type: 'refresh_intel',
                                  topicId: topic.id,
                                  filterTopicId: selectedIntelTopicId ?? undefined,
                                })
                              }
                            >
                              刷新
                            </SpacefoldButton>
                            <SpacefoldButton
                              variant="secondary"
                              size="xs"
                              icon="sparkle"
                              onClick={() => askAboutIntelTopic(topic)}
                            >
                              让主助手深挖 →
                            </SpacefoldButton>
                          </div>
                        </div>
                        <ImMarkdownContent
                          text={digest.content}
                          onOpenUrl={onOpenUrl}
                          onOpenFileChip={onOpenFileChip}
                          onCopyCode={handleCopyCode}
                        />
                      </article>
                    );
                  })}
                </section>
              ) : null}

              {/* Raw Cached Intel Feed Items */}
              <section aria-label="情报条目流" className="space-y-2.5">
                <div className="flex items-center justify-between border-b border-[var(--sf-border-subtle)] pb-2">
                  <h3 className="text-xs font-semibold tracking-tight text-sf-text">
                    情报条目 ({data.items.length})
                  </h3>
                  {data.stats && data.stats.estimatedTokensSaved > 0 ? (
                    <span className="text-[10.5px] text-sf-muted sf-tabular">
                      缓存累计节省约 {data.stats.estimatedTokensSaved.toLocaleString()} Tokens
                    </span>
                  ) : null}
                </div>

                {data.items.length === 0 ? (
                  <EmptyErrorState
                    kind="empty"
                    variant="bare"
                    glyph="broadcastScreen"
                    title="当前主题尚未抓取情报"
                    description="点击下方按钮立即拉取 RSS、GitHub Trending、Hacker News 等订阅源并生成本地缓存摘要。"
                    actions={
                      <SpacefoldButton
                        variant="primary"
                        size="sm"
                        icon="orbitalSync"
                        loading={
                          busyAction ===
                          (activeTopic ? `intel:${activeTopic.id}` : 'refresh_all_intel')
                        }
                        disabled={busyAction !== null || disconnected}
                        onClick={() =>
                          activeTopic
                            ? void runAction(`intel:${activeTopic.id}`, {
                                type: 'refresh_intel',
                                topicId: activeTopic.id,
                                filterTopicId: selectedIntelTopicId ?? undefined,
                              })
                            : void runAction('refresh_all_intel', { type: 'refresh_all_intel' })
                        }
                      >
                        {activeTopic ? `立即抓取「${activeTopic.name}」` : '立即抓取全部情报'}
                      </SpacefoldButton>
                    }
                  />
                ) : (
                  <div className="space-y-2">
                    {data.items.map((item) => (
                      <article
                        key={`${item.topicId}:${item.itemHash}`}
                        className="rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-4 py-3 space-y-1.5"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 text-[10px] font-medium text-sf-muted">
                                {item.sourceLabel}
                              </span>
                              {item.category ? (
                                <span className="rounded border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-1.5 py-0.5 text-[10px] text-sf-muted">
                                  {item.category}
                                </span>
                              ) : null}
                              <span className="text-[10.5px] text-sf-muted sf-tabular">
                                {formatImListTime(item.publishedAt || item.fetchedAt)}
                              </span>
                            </div>
                            {item.url ? (
                              <button
                                type="button"
                                onClick={() => onOpenUrl(item.url)}
                                className="inline-flex items-center gap-1 text-left text-[13px] font-semibold text-sf-text hover:underline underline-offset-2"
                              >
                                <span>{item.title}</span>
                                <CosmicIcon
                                  glyph="externalLink"
                                  size={11}
                                  className="shrink-0 text-sf-muted"
                                />
                              </button>
                            ) : (
                              <h4 className="text-[13px] font-semibold text-sf-text">
                                {item.title}
                              </h4>
                            )}
                          </div>
                          <SpacefoldButton
                            variant="ghost"
                            size="xs"
                            icon="sparkle"
                            onClick={() => askAboutIntelItem(item)}
                          >
                            让主助手分析 →
                          </SpacefoldButton>
                        </div>
                        {item.summary ? (
                          <p className="line-clamp-3 text-xs leading-relaxed text-sf-muted">
                            {item.summary}
                          </p>
                        ) : null}
                      </article>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden bg-[var(--sf-im-backdrop)]">
      {/* Channel Header (Dedicated domain header — ZERO generic Model/Workspace pills) */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--sf-border)] bg-[var(--sf-hud-sheet)] px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <ImAvatar chat={chat} size="sm" />
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="truncate text-[14px] font-semibold tracking-tight text-sf-text">
                {chat.title}
              </h2>
              <span className="shrink-0 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium text-sf-muted">
                频道视图
              </span>
            </div>
            <p className="truncate text-[11px] text-sf-muted">{headerSummary}</p>
          </div>
        </div>
        {renderHeaderActions()}
      </header>

      {/* Inline dismissible error banner when cached feed exists */}
      {errorText && feed ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-5 py-2 text-xs text-sf-crimson"
        >
          <div className="flex min-w-0 items-center gap-2">
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span className="truncate">{errorText}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="orbitalSync"
              disabled={disconnected}
              onClick={() => void loadFeed({ silent: true })}
            >
              重试
            </SpacefoldButton>
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="closeX"
              aria-label="关闭频道错误提示"
              onClick={() => setErrorText(null)}
            />
          </div>
        </div>
      ) : null}

      {/* Channel Body */}
      {loading && !feed ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyErrorState
            kind="loading"
            variant="bare"
            title={`正在加载「${chat.title}」内容…`}
            description="正在从本地引擎同步最新状态与历史记录。"
          />
        </div>
      ) : errorText && !feed ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyErrorState
            kind="error"
            variant="bare"
            title={`无法加载「${chat.title}」`}
            description={errorText}
            actions={
              <SpacefoldButton
                variant="primary"
                size="sm"
                icon="orbitalSync"
                onClick={() => void loadFeed()}
              >
                重试加载
              </SpacefoldButton>
            }
          />
        </div>
      ) : !feed ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyErrorState
            kind="empty"
            variant="bare"
            title="等待引擎连接"
            description="连接到本地 local-im-agent 后即可查看实时频道内容。"
          />
        </div>
      ) : feed.kind === 'alerts' ? (
        renderAlertsBody(feed)
      ) : feed.kind === 'briefing' ? (
        renderBriefingBody(feed)
      ) : feed.kind === 'cron' ? (
        renderCronBody(feed)
      ) : (
        renderIntelBody(feed)
      )}
    </div>
  );
});
