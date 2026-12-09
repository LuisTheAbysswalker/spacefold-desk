import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type {
  MaintenanceAiRunner,
  MaintenanceDeepAuditLens,
  MaintenanceItem,
  MaintenanceSyncProgress,
  MaintenanceSyncStage,
  ProjectSummary,
} from '../../../shared/maintenance-types';
import {
  CosmicIcon,
  SpacefoldButton,
  SpacefoldModal,
  SpacefoldProgressBar,
  StatusPill,
} from '../../components/ui';
import {
  CATEGORY_LABEL_MAP,
  CATEGORY_TONE_MAP,
  resolveStandupDisplay,
} from './maintenance-ui-utils';

const CONTINUATION_LENSES: ReadonlyArray<{
  readonly id: MaintenanceDeepAuditLens;
  readonly label: string;
}> = [
  { id: 'balanced', label: '综合深挖' },
  { id: 'enhancements', label: '功能增强' },
  { id: 'defects', label: '缺陷排查' },
];

const CONTINUATION_RUNNERS: ReadonlyArray<{
  readonly id: Exclude<MaintenanceAiRunner, 'none'>;
  readonly label: string;
}> = [
  { id: 'agy', label: 'Antigravity' },
  { id: 'codex', label: 'Codex CLI' },
  { id: 'claude', label: 'Claude Code' },
];

const CONTINUATION_QUICK_CHIPS = [
  '沿着本轮热点继续深挖',
  '把本轮能力推广到同类兄弟模块',
  '深挖本轮发现的底层风险与边界',
  '换一批未触及的模块继续巡检',
] as const;

const PIPELINE_STEPS: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly stages: readonly MaintenanceSyncStage[];
}> = [
  { id: 'fetch', label: '拉取远端', stages: ['queued', 'git_fetch'] },
  { id: 'verify', label: '核销与冲突', stages: ['verify_history', 'tracker_scan'] },
  { id: 'arch', label: '架构测绘', stages: ['repo_architecture'] },
  { id: 'ai', label: 'Agent 处理', stages: ['ai_review'] },
  { id: 'gate', label: '质检入库', stages: ['quality_gate', 'done'] },
];

function stageToStepIndex(stage: MaintenanceSyncStage): number {
  switch (stage) {
    case 'queued':
    case 'git_fetch':
      return 0;
    case 'verify_history':
    case 'tracker_scan':
      return 1;
    case 'repo_architecture':
      return 2;
    case 'ai_review':
      return 3;
    case 'quality_gate':
    case 'done':
      return 4;
    case 'error':
    case 'canceled':
      return -1;
  }
}

function formatDurationClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function lensLabel(lens: MaintenanceDeepAuditLens | null | undefined): string {
  switch (lens) {
    case 'enhancements':
      return '功能增强';
    case 'defects':
      return '缺陷排查';
    case 'balanced':
      return '综合深挖';
    default:
      return '增量审阅';
  }
}

export interface MaintenanceSyncProgressModalProps {
  readonly project: ProjectSummary;
  readonly progress: MaintenanceSyncProgress | null;
  readonly syncing: boolean;
  readonly allProjectItems: readonly MaintenanceItem[];
  readonly todayDate: string;
  readonly busyKeys: ReadonlySet<string>;
  readonly onClose: () => void;
  readonly onCancelSync: () => void;
  readonly onAddToToday: (item: MaintenanceItem) => Promise<boolean>;
  readonly onIgnoreItem: (item: MaintenanceItem) => Promise<boolean>;
  readonly onContinueDeepAudit: (options: {
    readonly continueFromRunId: string;
    readonly focusOverride: string | null;
    readonly auditLens: MaintenanceDeepAuditLens;
    readonly aiRunnerOverride: Exclude<MaintenanceAiRunner, 'none'> | null;
  }) => Promise<boolean>;
}

export const MaintenanceSyncProgressModal = memo(function MaintenanceSyncProgressModal({
  project,
  progress,
  syncing,
  allProjectItems,
  todayDate,
  busyKeys,
  onClose,
  onCancelSync,
  onAddToToday,
  onIgnoreItem,
  onContinueDeepAudit,
}: MaintenanceSyncProgressModalProps): ReactElement {
  const isRunning = syncing || progress?.status === 'running';
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [selectedLens, setSelectedLens] = useState<MaintenanceDeepAuditLens>(
    progress?.auditLens ?? 'balanced',
  );
  const [selectedRunner, setSelectedRunner] = useState<Exclude<MaintenanceAiRunner, 'none'>>(
    progress?.runner && progress.runner !== 'none'
      ? progress.runner
      : project.aiRunner === 'none'
        ? 'agy'
        : project.aiRunner,
  );
  const [selectedChips, setSelectedChips] = useState<string[]>([]);
  const [followUpText, setFollowUpText] = useState<string>('');
  const [submittingContinue, setSubmittingContinue] = useState<boolean>(false);

  const logViewportRef = useRef<HTMLDivElement | null>(null);
  const userScrolledUpRef = useRef<boolean>(false);

  // Sync continuation defaults when switching to a newly finished run
  useEffect(() => {
    if (progress?.auditLens) {
      setSelectedLens(progress.auditLens);
    }
    if (progress?.runner && progress.runner !== 'none') {
      setSelectedRunner(progress.runner);
    }
  }, [progress?.runId, progress?.auditLens, progress?.runner]);

  // Live 1s elapsed timer while active
  useEffect(() => {
    if (!isRunning) return undefined;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  // Auto-scroll activity stream to bottom unless user scrolled up to read earlier steps
  const eventsCount = progress?.events.length ?? 0;
  useEffect(() => {
    const el = logViewportRef.current;
    if (!el || userScrolledUpRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [eventsCount, progress?.updatedAt]);

  const handleLogScroll = useCallback((): void => {
    const el = logViewportRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    userScrolledUpRef.current = distanceFromBottom > 36;
  }, []);

  const toggleChip = useCallback((chip: string): void => {
    setSelectedChips((prev) =>
      prev.includes(chip) ? prev.filter((item) => item !== chip) : [...prev, chip],
    );
  }, []);

  const roundItems = useMemo<MaintenanceItem[]>(() => {
    if (!progress || progress.addedItemIds.length === 0) return [];
    const byId = new Map(allProjectItems.map((item) => [item.id, item]));
    const matched: MaintenanceItem[] = [];
    for (const id of progress.addedItemIds) {
      const hit = byId.get(id);
      if (hit) matched.push(hit);
    }
    return matched;
  }, [allProjectItems, progress]);

  const startedMs = progress ? Date.parse(progress.startedAt) : Date.now();
  const finishedMs = progress?.finishedAt ? Date.parse(progress.finishedAt) : null;
  const elapsedMs =
    Number.isFinite(startedMs)
      ? Math.max(0, (finishedMs && Number.isFinite(finishedMs) ? finishedMs : nowMs) - startedMs)
      : 0;

  const activeStepIdx = progress ? stageToStepIndex(progress.stage) : 0;
  const canNativeResume = Boolean(
    progress?.agentSessionId &&
      progress.runner === selectedRunner &&
      (selectedRunner === 'agy' || selectedRunner === 'claude'),
  );

  const combinedFollowUp = useMemo(() => {
    const parts: string[] = [];
    if (selectedChips.length > 0) {
      parts.push(`本轮续挖策略：${selectedChips.join('、')}`);
    }
    const trimmed = followUpText.trim();
    if (trimmed.length > 0) {
      parts.push(trimmed);
    }
    return parts.join('\n').trim();
  }, [followUpText, selectedChips]);

  const handleContinueClick = useCallback(async (): Promise<void> => {
    if (!progress || isRunning || submittingContinue) return;
    setSubmittingContinue(true);
    try {
      const runnerChanged = selectedRunner !== project.aiRunner;
      const ok = await onContinueDeepAudit({
        continueFromRunId: progress.runId,
        focusOverride: combinedFollowUp.length > 0 ? combinedFollowUp : null,
        auditLens: selectedLens,
        aiRunnerOverride: runnerChanged ? selectedRunner : null,
      });
      if (ok) {
        setFollowUpText('');
        setSelectedChips([]);
        userScrolledUpRef.current = false;
      }
    } finally {
      setSubmittingContinue(false);
    }
  }, [
    combinedFollowUp,
    isRunning,
    onContinueDeepAudit,
    progress,
    project.aiRunner,
    selectedLens,
    selectedRunner,
    submittingContinue,
  ]);

  const statusTone =
    isRunning
      ? 'amber'
      : progress?.status === 'ok'
        ? 'emerald'
        : progress?.status === 'error'
          ? 'crimson'
          : 'neutral';
  const statusLabel =
    isRunning
      ? '处理中'
      : progress?.status === 'ok'
        ? '已完成'
        : progress?.status === 'error'
          ? '异常结束'
          : progress?.status === 'canceled'
            ? '已取消'
            : '暂无记录';

  const roundNumber = progress?.roundNumber ?? 1;

  return (
    <SpacefoldModal
      title={`审阅进度与结果 · ${project.name}`}
      subtitle={
        progress
          ? `第 ${roundNumber} 轮 · ${progress.mode === 'deep' ? `全仓深挖（${lensLabel(progress.auditLens)}）` : '增量同步'} · ${progress.runner !== 'none' ? progress.runner : '纯 Git 核验'}`
          : '查看同步与全仓深挖的实时阶段进度、Agent 处理日志及本轮发现'
      }
      busy={submittingContinue}
      maxWidthClass="max-w-2xl"
      onClose={onClose}
      footer={
        isRunning ? (
          <>
            <SpacefoldButton variant="ghost" size="sm" onClick={onClose}>
              后台运行
            </SpacefoldButton>
            <SpacefoldButton
              variant="danger"
              size="sm"
              icon="closeX"
              onClick={onCancelSync}
            >
              取消同步
            </SpacefoldButton>
          </>
        ) : (
          <>
            <SpacefoldButton
              variant="ghost"
              size="sm"
              disabled={submittingContinue}
              onClick={onClose}
            >
              关闭
            </SpacefoldButton>
            {progress ? (
              <SpacefoldButton
                variant="primary"
                size="sm"
                icon="sparkle"
                loading={submittingContinue}
                onClick={() => void handleContinueClick()}
              >
                基于本轮继续深挖（第 {roundNumber + 1} 轮）
              </SpacefoldButton>
            ) : null}
          </>
        )
      }
    >
      {!progress ? (
        <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-4 py-8 text-center">
          <p className="text-xs font-medium text-sf-text">该仓库还没有同步或深挖记录</p>
          <p className="mt-1 text-[11.5px] text-sf-muted">
            点击顶栏「立即同步」或「全仓深挖」后，可在这里实时追踪 Agent 的只读源码分析过程。
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Status + Stepper + Stats */}
          <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusPill
                  tone={statusTone}
                  size="sm"
                  indicator={isRunning ? 'pulse' : 'dot'}
                >
                  {statusLabel}
                </StatusPill>
                <span className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-elevated px-2 py-0.5 font-mono text-[10.5px] text-sf-muted sf-tabular">
                  第 {roundNumber} 轮
                </span>
                {progress.resumedNativeSession ? (
                  <span className="rounded-md bg-[var(--sf-emerald-soft)] px-2 py-0.5 text-[10.5px] font-medium text-sf-emerald">
                    已续接原会话
                  </span>
                ) : null}
                <span className="text-xs font-medium text-sf-text">
                  {progress.stageLabel}
                </span>
              </div>
              <span className="font-mono text-xs text-sf-muted sf-tabular">
                耗时 {formatDurationClock(elapsedMs)}
              </span>
            </div>

            {isRunning ? <SpacefoldProgressBar active /> : null}

            {/* 5-step horizontal pipeline bar */}
            <div
              className="grid grid-cols-5 gap-1.5"
              aria-label="同步流水线阶段"
            >
              {PIPELINE_STEPS.map((step, idx) => {
                const isDone =
                  progress.status === 'ok' || (activeStepIdx >= 0 && idx < activeStepIdx);
                const isCurrent = isRunning && idx === activeStepIdx;
                return (
                  <div
                    key={step.id}
                    className={`flex items-center justify-center gap-1 rounded-lg border px-1.5 py-1 text-[10.5px] transition-colors ${
                      isCurrent
                        ? 'border-[var(--sf-border-strong)] bg-sf-elevated font-semibold text-sf-text'
                        : isDone
                          ? 'border-sf-emerald/25 bg-[var(--sf-emerald-soft)] text-sf-emerald'
                          : 'border-[var(--sf-border-subtle)] bg-sf-elevated/40 text-sf-muted'
                    }`}
                  >
                    <span className="sf-tabular">
                      {isDone ? '✓' : `${idx + 1}.`}
                    </span>
                    <span className="truncate">{step.label}</span>
                  </div>
                );
              })}
            </div>

            {/* Compact stats row */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-sf-muted sf-tabular">
              <span>扫描提交 {progress.stats.commitsScanned}</span>
              <span>疑似已解决 {progress.stats.itemsSuspectedFixed}</span>
              <span>协作冲突 {progress.stats.conflictsFound}</span>
              <span className={progress.stats.itemsAdded > 0 ? 'font-medium text-sf-emerald' : ''}>
                本轮新增 +{progress.stats.itemsAdded}
              </span>
              {progress.stats.deduplicated > 0 ? (
                <span>语义去重 {progress.stats.deduplicated}</span>
              ) : null}
              {progress.stats.droppedFabricated > 0 ? (
                <span className="text-sf-amber">
                  过滤虚构路径 {progress.stats.droppedFabricated}
                </span>
              ) : null}
            </div>
          </div>

          {/* Live Agent Processing Stream */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-sf-text">
                Agent 处理日志（{progress.events.length}）
              </span>
              <span className="truncate max-w-[320px] text-[11px] text-sf-muted">
                {progress.currentAction}
              </span>
            </div>

            <div
              ref={logViewportRef}
              onScroll={handleLogScroll}
              aria-label="Agent 实时处理日志"
              className="max-h-52 overflow-y-auto rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3 py-2.5 space-y-1.5"
            >
              {progress.events.length === 0 ? (
                <p className="py-3 text-center text-[11.5px] text-sf-muted">
                  {isRunning ? '正在初始化只读审阅环境…' : '本轮暂无详细处理日志'}
                </p>
              ) : (
                progress.events.map((ev) => {
                  const relMs = Number.isFinite(startedMs) ? Math.max(0, ev.timestamp - startedMs) : 0;
                  const dotClass =
                    ev.kind === 'error' || ev.state === 'error'
                      ? 'bg-sf-crimson'
                      : ev.kind === 'warning'
                        ? 'bg-sf-amber'
                        : ev.state === 'active'
                          ? 'bg-sf-amber sf-orb-pulse'
                          : ev.kind === 'stage' || ev.state === 'done'
                            ? 'bg-sf-emerald'
                            : 'bg-sf-muted/60';
                  return (
                    <div
                      key={ev.id}
                      className="flex items-start gap-2 text-[11.5px] leading-snug"
                    >
                      <span className="mt-0.5 shrink-0 font-mono text-[10px] text-sf-muted/80 sf-tabular">
                        +{formatDurationClock(relMs)}
                      </span>
                      <span
                        aria-hidden="true"
                        className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}
                      />
                      <div className="min-w-0 flex-1">
                        <span
                          className={
                            ev.kind === 'error'
                              ? 'text-sf-crimson'
                              : ev.kind === 'warning'
                                ? 'text-sf-amber'
                                : ev.kind === 'stage'
                                  ? 'font-medium text-sf-text'
                                  : 'text-sf-text/85'
                          }
                        >
                          {ev.summary}
                        </span>
                        {ev.durationSec !== undefined ? (
                          <span className="ml-1.5 font-mono text-[10px] text-sf-muted sf-tabular">
                            {ev.durationSec.toFixed(1)}s
                          </span>
                        ) : null}
                        {ev.detail ? (
                          <p className="mt-0.5 text-[10.5px] text-sf-muted">{ev.detail}</p>
                        ) : null}
                      </div>
                    </div>
                  );
                })
              )}
              {isRunning && progress.stage === 'ai_review' ? (
                <div className="flex items-center gap-2 pt-1 text-[11px] text-sf-muted">
                  <span className="h-1.5 w-1.5 rounded-full bg-sf-amber sf-orb-pulse" />
                  <span>Agent 正在只读沙盒中持续检索与阅读源码…</span>
                </div>
              ) : null}
            </div>
          </div>

          {/* Warnings / Errors */}
          {progress.warnings.length > 0 ? (
            <div className="rounded-xl border border-sf-amber/25 bg-[var(--sf-amber-soft)] px-3 py-2 space-y-1">
              {progress.warnings.map((warn, idx) => (
                <p key={`${idx}-${warn.slice(0, 16)}`} className="text-[11.5px] text-sf-amber">
                  • {warn}
                </p>
              ))}
            </div>
          ) : null}

          {/* Round's Newly Added Discoveries (curatable inline before Round N+1) */}
          {roundItems.length > 0 ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-sf-text">
                  本轮新增发现（{roundItems.length}）
                </span>
                <span className="text-[10.5px] text-sf-muted">
                  先点「加入今日」或「忽略」，下一轮续挖会自动参考你的取舍
                </span>
              </div>
              <ul className="max-h-44 overflow-y-auto divide-y divide-[var(--sf-border-subtle)] rounded-xl border border-[var(--sf-border)] bg-sf-elevated">
                {roundItems.map((item) => {
                  const itemBusy = busyKeys.has(`item:${item.id}`);
                  const inToday =
                    item.todayDate === todayDate &&
                    (item.status === 'today' || item.status === 'in_progress');
                  const isIgnored = item.status === 'ignored';
                  const isDone = item.status === 'done';
                  const standupInfo = resolveStandupDisplay(item);
                  return (
                    <li
                      key={item.id}
                      className="flex items-center justify-between gap-2 px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`font-mono text-[10px] font-semibold ${
                              item.priority === 'P0'
                                ? 'text-sf-crimson'
                                : item.priority === 'P1'
                                  ? 'text-sf-text'
                                  : 'text-sf-muted'
                            }`}
                          >
                            {item.priority}
                          </span>
                          <StatusPill
                            tone={CATEGORY_TONE_MAP[item.category]}
                            size="sm"
                            indicator="none"
                            className="!px-1.5 !py-0.5 !text-[10px]"
                          >
                            {CATEGORY_LABEL_MAP[item.category]}
                          </StatusPill>
                          <span
                            className={`truncate text-xs font-medium ${
                              isDone || isIgnored
                                ? 'text-sf-muted line-through'
                                : 'text-sf-text'
                            }`}
                          >
                            {item.title}
                          </span>
                        </div>
                        {standupInfo.isCustomized ? (
                          <p className="mt-0.5 truncate text-[11px] text-sf-text/80">
                            早会：{standupInfo.text}
                          </p>
                        ) : null}
                        {item.files.length > 0 ? (
                          <p className="mt-0.5 truncate font-mono text-[10.5px] text-sf-muted">
                            {item.files.slice(0, 2).join(' · ')}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {inToday ? (
                          <StatusPill tone="emerald" size="sm" indicator="none" className="!text-[10px]">
                            今日已安排
                          </StatusPill>
                        ) : !isDone && !isIgnored ? (
                          <SpacefoldButton
                            variant="secondary"
                            size="xs"
                            icon="plus"
                            disabled={itemBusy}
                            onClick={() => void onAddToToday(item)}
                          >
                            加入今日
                          </SpacefoldButton>
                        ) : null}
                        {!isDone ? (
                          <SpacefoldButton
                            variant="ghost"
                            size="xs"
                            disabled={itemBusy}
                            onClick={() => void onIgnoreItem(item)}
                          >
                            {isIgnored ? '恢复' : '忽略'}
                          </SpacefoldButton>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {/* Iterative Follow-Up Deep Audit Panel (unlocked once finished) */}
          {!isRunning ? (
            <div className="rounded-xl border border-[var(--sf-border-strong)] bg-sf-recessed p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <CosmicIcon glyph="sparkle" size={13} className="text-sf-text" />
                  <span className="text-xs font-semibold text-sf-text">
                    基于第 {roundNumber} 轮结果继续深挖
                  </span>
                </div>
                <span className="text-[10.5px] text-sf-muted">
                  {canNativeResume
                    ? `同工具将优先续接原 ${selectedRunner} 会话 + 注入本轮筛选状态`
                    : '自动携带本轮发现与你的筛选状态，不重复提案'}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <span className="text-[11px] font-medium text-sf-muted">下一轮深挖模式</span>
                  <div className="grid grid-cols-3 gap-1" role="group" aria-label="续挖深挖模式">
                    {CONTINUATION_LENSES.map((opt) => {
                      const active = selectedLens === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setSelectedLens(opt.id)}
                          className={`rounded-lg border px-2 py-1 text-[11px] transition-colors ${
                            active
                              ? 'border-transparent bg-sf-accent font-medium text-sf-on-accent'
                              : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:text-sf-text'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1">
                  <span className="text-[11px] font-medium text-sf-muted">AI 审阅工具</span>
                  <div className="grid grid-cols-3 gap-1" role="group" aria-label="续挖 AI 工具">
                    {CONTINUATION_RUNNERS.map((opt) => {
                      const active = selectedRunner === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setSelectedRunner(opt.id)}
                          className={`rounded-lg border px-2 py-1 text-[11px] transition-colors ${
                            active
                              ? 'border-transparent bg-sf-accent font-medium text-sf-on-accent'
                              : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:text-sf-text'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5" role="group" aria-label="续挖快捷策略">
                {CONTINUATION_QUICK_CHIPS.map((chip) => {
                  const active = selectedChips.includes(chip);
                  return (
                    <button
                      key={chip}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleChip(chip)}
                      className={`rounded-lg border px-2 py-0.5 text-[11px] transition-colors ${
                        active
                          ? 'border-transparent bg-sf-accent font-medium text-sf-on-accent'
                          : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:text-sf-text'
                      }`}
                    >
                      {chip}
                    </button>
                  );
                })}
              </div>

              <textarea
                rows={2}
                maxLength={1800}
                aria-label="基于本轮结果继续深挖补充方向"
                value={followUpText}
                onChange={(e) => setFollowUpText(e.target.value)}
                placeholder="补充本轮续挖指令（可选），例如：针对刚才挖出的第 1、2 条继续追查底层实现缺口，或看看其他兄弟模块还缺哪些诊断/管理能力…"
                className="sf-input w-full resize-y rounded-xl px-3 py-2 text-xs leading-relaxed"
              />
            </div>
          ) : null}
        </div>
      )}
    </SpacefoldModal>
  );
});
