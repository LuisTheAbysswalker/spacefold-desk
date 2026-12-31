import { useCallback, useRef, useState } from 'react';
import {
  clampAgyEffortForModel,
  formatAgyModelEffortSummary,
  formatSlackSyncHoursLabel,
  stripAgyEffortSuffix,
  type AgyEffortLevel,
  type SlackSyncHours,
} from '../../../../shared/constants';
import { canonicalReactionKey } from '../../../../shared/slack-emoji';
import type {
  SlackAgyConfigInput,
  SlackDoctorResult,
  SlackTodoCounts,
  SlackTodoItem,
  SlackTodoStatus,
  SpacefoldDeskApi,
} from '../../../../shared/types';
import type { StatusTone } from '../../../components/ui';
import { getErrorMessage } from '../../../lib/bridge';
import type { AsyncState } from '../../../lib/exhaustive';
import { saveCachedSlackDoctor } from '../../../lib/slack-doctor-cache';
import type { ReplySuccessPayload } from './useSlackComposer';
import type { EndLocalMutationOptions } from './useSlackInboxData';
import {
  formatSnoozeTargetLabel,
  type SlackActivePopover,
  type SlackInboxNotifyOptions,
} from '../slack-ui-utils';

const STATUS_UPDATE_MESSAGE: Record<SlackTodoStatus, string> = {
  pending: '已恢复至待处理',
  snoozed: '已延后待办',
  replied: '已标记为已回复',
  done: '已标为完成',
  ignored: '已忽略该待办',
};

export interface UseSlackInboxActionsOptions {
  readonly api: SpacefoldDeskApi;
  readonly activeSyncHours: SlackSyncHours;
  readonly isReplySubmitting: boolean;
  readonly applyCounts: (counts: SlackTodoCounts) => void;
  readonly beginLocalMutation: () => void;
  readonly endLocalMutation: (options: EndLocalMutationOptions) => Promise<void>;
  readonly invalidateTodoContext: (todoId: number) => void;
  readonly loadContext?: (
    todoId: number,
    options?: { readonly force?: boolean },
  ) => Promise<unknown>;
  readonly loadFrequentReactions: (
    forceRefresh?: boolean,
    options?: { readonly silent?: boolean },
  ) => Promise<void>;
  readonly onSetActivePopover: (popover: SlackActivePopover) => void;
  readonly onLocalAgyUpdated: (model: string, effort: AgyEffortLevel) => void;
  readonly onChangeSlackAgyConfig?: (input: SlackAgyConfigInput) => Promise<void> | void;
  readonly onDoctorReport?: (report: SlackDoctorResult, checkedAt: number) => void;
  readonly onNotify: (
    message: string,
    tone: StatusTone,
    options?: SlackInboxNotifyOptions,
  ) => void;
}

export interface ToggleReactionOptions {
  readonly remove: boolean;
  readonly targetTs?: string;
}

export interface UseSlackInboxActionsResult {
  readonly syncing: boolean;
  readonly restartingListener: boolean;
  readonly updatingStatus: boolean;
  readonly batchUpdating: boolean;
  readonly savingAgyConfig: boolean;
  readonly submittingReaction: string | null;
  readonly sessionReactionsByTodoId: Readonly<Record<number, readonly string[]>>;
  readonly removedReactionsByTodoId: Readonly<Record<number, readonly string[]>>;
  readonly doctorModalOpen: boolean;
  readonly setDoctorModalOpen: (open: boolean) => void;
  readonly doctorState: AsyncState<SlackDoctorResult> | { readonly status: 'idle' };
  readonly handleSync: () => Promise<void>;
  readonly handleRestartListener: () => Promise<void>;
  readonly handleRunDoctor: () => Promise<void>;
  readonly handleStatusUpdate: (
    todo: SlackTodoItem,
    nextStatus: SlackTodoStatus,
    until?: string,
    clusterTodos?: readonly SlackTodoItem[],
  ) => Promise<void>;
  readonly handleBatchStatusUpdate: (
    items: readonly SlackTodoItem[],
    nextStatus: 'done' | 'ignored',
    groupLabel: string,
  ) => Promise<boolean>;
  readonly handleExplicitReaction: (
    todo: SlackTodoItem,
    rawEmoji: string,
    shouldMarkDone: boolean,
  ) => Promise<void>;
  readonly handleToggleReaction: (
    todo: SlackTodoItem,
    rawEmoji: string,
    options: ToggleReactionOptions,
  ) => Promise<void>;
  readonly handleUpdateAgyModelEffort: (input: SlackAgyConfigInput) => Promise<void>;
  readonly handleReplySuccess: (payload: ReplySuccessPayload) => void;
  readonly handleOpenPermalink: (url: string) => void;
}

export function useSlackInboxActions({
  api,
  activeSyncHours,
  isReplySubmitting,
  applyCounts,
  beginLocalMutation,
  endLocalMutation,
  invalidateTodoContext,
  loadContext,
  loadFrequentReactions,
  onSetActivePopover,
  onLocalAgyUpdated,
  onChangeSlackAgyConfig,
  onDoctorReport,
  onNotify,
}: UseSlackInboxActionsOptions): UseSlackInboxActionsResult {
  const [savingAgyConfig, setSavingAgyConfig] = useState<boolean>(false);
  const [submittingReaction, setSubmittingReaction] = useState<string | null>(null);
  const [sessionReactionsByTodoId, setSessionReactionsByTodoId] = useState<
    Readonly<Record<number, readonly string[]>>
  >({});
  const [removedReactionsByTodoId, setRemovedReactionsByTodoId] = useState<
    Readonly<Record<number, readonly string[]>>
  >({});
  const [updatingStatus, setUpdatingStatus] = useState<boolean>(false);
  const [batchUpdating, setBatchUpdating] = useState<boolean>(false);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [restartingListener, setRestartingListener] = useState<boolean>(false);
  const [doctorModalOpen, setDoctorModalOpen] = useState<boolean>(false);
  const [doctorState, setDoctorState] = useState<
    AsyncState<SlackDoctorResult> | { readonly status: 'idle' }
  >({ status: 'idle' });

  const submittingReactionRef = useRef<boolean>(false);
  const updatingStatusRef = useRef<boolean>(false);
  const batchUpdatingRef = useRef<boolean>(false);
  const isReplySubmittingRef = useRef<boolean>(false);
  isReplySubmittingRef.current = isReplySubmitting;

  const activeSyncLabel = formatSlackSyncHoursLabel(activeSyncHours);

  const handleSync = useCallback(async (): Promise<void> => {
    if (syncing) {
      return;
    }
    setSyncing(true);
    beginLocalMutation();
    let didSync = false;
    let syncedCounts: SlackTodoCounts | undefined;
    try {
      const res = await api.syncSlackTodos(activeSyncHours);
      if (res.ok) {
        didSync = true;
        syncedCounts = res.counts;
        if (res.counts) {
          applyCounts(res.counts);
        }
        void loadFrequentReactions(true, { silent: true });
        const inserted = res.insertedCount ?? 0;
        const skippedReplied = res.skippedRepliedCount ?? 0;
        const autoResolved = res.autoResolvedCount ?? 0;
        const extras: string[] = [];
        if (skippedReplied > 0) extras.push(`跳过 ${skippedReplied} 条已回复`);
        if (autoResolved > 0) extras.push(`自动完成 ${autoResolved} 条`);
        const suffix = extras.length > 0 ? `（${extras.join('，')}）` : '';

        if (inserted > 0) {
          onNotify(`已同步近 ${activeSyncLabel}，新增 ${inserted} 条待办${suffix}`, 'emerald');
        } else if (autoResolved > 0) {
          onNotify(
            `已同步近 ${activeSyncLabel}，自动完成 ${autoResolved} 条已回复待办${skippedReplied > 0 ? `（另跳过 ${skippedReplied} 条）` : ''}`,
            'emerald',
          );
        } else {
          onNotify(`已同步近 ${activeSyncLabel}，暂无新增待办${suffix}`, 'emerald');
        }
      } else {
        onNotify(res.message, 'crimson');
      }
    } catch (error: unknown) {
      onNotify(getErrorMessage(error, '同步 Slack 消息失败'), 'crimson');
    } finally {
      setSyncing(false);
      await endLocalMutation({ refresh: didSync, counts: syncedCounts });
    }
  }, [
    activeSyncHours,
    activeSyncLabel,
    api,
    applyCounts,
    beginLocalMutation,
    endLocalMutation,
    loadFrequentReactions,
    onNotify,
    syncing,
  ]);

  const handleRestartListener = useCallback(async (): Promise<void> => {
    if (restartingListener) {
      return;
    }
    setRestartingListener(true);
    try {
      const res = await api.restartSlackListener();
      onNotify(res.ok ? '已重新启动 Slack 实时监听' : res.message, res.ok ? 'emerald' : 'crimson');
    } catch (error: unknown) {
      onNotify(getErrorMessage(error, '重启监听失败'), 'crimson');
    } finally {
      setRestartingListener(false);
    }
  }, [api, onNotify, restartingListener]);

  const handleRunDoctor = useCallback(async (): Promise<void> => {
    setDoctorModalOpen(true);
    setDoctorState({ status: 'loading' });
    try {
      const report = await api.doctorSlackInbox();
      const saved = saveCachedSlackDoctor(report);
      onDoctorReport?.(saved.report, saved.checkedAt);
      setDoctorState({ status: 'ready', data: report });
    } catch (error: unknown) {
      setDoctorState({
        status: 'error',
        message: getErrorMessage(error, '执行 Slack Doctor 诊断失败'),
      });
    }
  }, [api, onDoctorReport]);

  const updateTodoStatusById = useCallback(
    async (todoId: number, nextStatus: SlackTodoStatus, until?: string): Promise<void> => {
      if (updatingStatusRef.current) {
        return;
      }
      updatingStatusRef.current = true;
      setUpdatingStatus(true);
      beginLocalMutation();
      let didUpdate = false;
      let nextCounts: SlackTodoCounts | undefined;
      try {
        const res = await api.updateSlackTodoStatus({
          todoId,
          status: nextStatus,
          until,
        });
        if (res.ok) {
          didUpdate = true;
          nextCounts = res.counts;
          if (res.counts) {
            applyCounts(res.counts);
          }
          const msg =
            nextStatus === 'snoozed'
              ? `已延后待办 (${formatSnoozeTargetLabel(until)})`
              : STATUS_UPDATE_MESSAGE[nextStatus];
          if (nextStatus === 'done' || nextStatus === 'ignored') {
            onNotify(msg, 'emerald', {
              action: {
                label: '撤销',
                onClick: () => void updateTodoStatusById(todoId, 'pending'),
              },
            });
          } else {
            onNotify(msg, 'emerald');
          }
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '更新待办状态失败'), 'crimson');
      } finally {
        updatingStatusRef.current = false;
        setUpdatingStatus(false);
        await endLocalMutation({ refresh: didUpdate, counts: nextCounts });
      }
    },
    [api, applyCounts, beginLocalMutation, endLocalMutation, onNotify],
  );

  const restoreBatchStatuses = useCallback(
    async (
      statusBuckets: ReadonlyArray<{
        readonly status: SlackTodoStatus;
        readonly todoIds: readonly number[];
      }>,
      totalCount: number,
    ): Promise<void> => {
      if (batchUpdatingRef.current || statusBuckets.length === 0) {
        return;
      }
      batchUpdatingRef.current = true;
      setBatchUpdating(true);
      beginLocalMutation();
      let didRestore = false;
      let latestCounts: SlackTodoCounts | undefined;
      try {
        for (const bucket of statusBuckets) {
          if (bucket.todoIds.length === 0) {
            continue;
          }
          const res = await api.batchUpdateSlackTodoStatus({
            todoIds: [...bucket.todoIds],
            status: bucket.status,
          });
          if (res.ok) {
            didRestore = true;
            if (res.counts) {
              latestCounts = res.counts;
              applyCounts(res.counts);
            }
          } else {
            onNotify(res.message, 'crimson');
            return;
          }
        }
        if (didRestore) {
          onNotify(`已撤销批量操作，恢复 ${totalCount} 条待办`, 'emerald');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '撤销批量操作失败'), 'crimson');
      } finally {
        batchUpdatingRef.current = false;
        setBatchUpdating(false);
        await endLocalMutation({ refresh: didRestore, counts: latestCounts });
      }
    },
    [api, applyCounts, beginLocalMutation, endLocalMutation, onNotify],
  );

  const updateClusterStatuses = useCallback(
    async (
      items: readonly SlackTodoItem[],
      nextStatus: SlackTodoStatus,
      until?: string,
    ): Promise<void> => {
      const uniqueItems: SlackTodoItem[] = [];
      const seenIds = new Set<number>();
      for (const item of items) {
        if (seenIds.add(item.id)) {
          uniqueItems.push(item);
        }
      }
      if (uniqueItems.length === 0 || updatingStatusRef.current) {
        return;
      }
      const prevBucketsMap = new Map<SlackTodoStatus, number[]>();
      for (const item of uniqueItems) {
        const list = prevBucketsMap.get(item.status) ?? [];
        list.push(item.id);
        prevBucketsMap.set(item.status, list);
      }
      const prevBuckets = Array.from(prevBucketsMap.entries()).map(([status, todoIds]) => ({
        status,
        todoIds,
      }));
      const todoIds = uniqueItems.map((item) => item.id);

      updatingStatusRef.current = true;
      setUpdatingStatus(true);
      beginLocalMutation();
      let didUpdate = false;
      let nextCounts: SlackTodoCounts | undefined;
      try {
        const res = await api.batchUpdateSlackTodoStatus({
          todoIds,
          status: nextStatus,
          ...(until !== undefined ? { until } : {}),
        });
        if (res.ok) {
          didUpdate = true;
          nextCounts = res.counts;
          if (res.counts) {
            applyCounts(res.counts);
          }
          const count = todoIds.length;
          const msg =
            nextStatus === 'snoozed'
              ? `已延后该线程的 ${count} 条待办 (${formatSnoozeTargetLabel(until)})`
              : nextStatus === 'done'
                ? `已将该线程的 ${count} 条待办标为完成`
                : nextStatus === 'ignored'
                  ? `已忽略该线程的 ${count} 条待办`
                  : nextStatus === 'pending'
                    ? `已恢复该线程的 ${count} 条待办`
                    : STATUS_UPDATE_MESSAGE[nextStatus];
          if (nextStatus === 'done' || nextStatus === 'ignored' || nextStatus === 'snoozed') {
            onNotify(msg, 'emerald', {
              action: {
                label: '撤销',
                onClick: () => void restoreBatchStatuses(prevBuckets, count),
              },
            });
          } else {
            onNotify(msg, 'emerald');
          }
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '更新整条线程状态失败'), 'crimson');
      } finally {
        updatingStatusRef.current = false;
        setUpdatingStatus(false);
        await endLocalMutation({ refresh: didUpdate, counts: nextCounts });
      }
    },
    [api, applyCounts, beginLocalMutation, endLocalMutation, onNotify, restoreBatchStatuses],
  );

  const handleStatusUpdate = useCallback(
    (
      todo: SlackTodoItem,
      nextStatus: SlackTodoStatus,
      until?: string,
      clusterTodos?: readonly SlackTodoItem[],
    ): Promise<void> => {
      if (clusterTodos && clusterTodos.length > 1) {
        return updateClusterStatuses(clusterTodos, nextStatus, until);
      }
      return updateTodoStatusById(todo.id, nextStatus, until);
    },
    [updateClusterStatuses, updateTodoStatusById],
  );

  const handleBatchStatusUpdate = useCallback(
    async (
      items: readonly SlackTodoItem[],
      nextStatus: 'done' | 'ignored',
      groupLabel: string,
    ): Promise<boolean> => {
      const todoIds = items.map((item) => item.id);
      if (todoIds.length === 0 || batchUpdatingRef.current) {
        return false;
      }
      const prevBucketsMap = new Map<SlackTodoStatus, number[]>();
      for (const item of items) {
        const list = prevBucketsMap.get(item.status) ?? [];
        list.push(item.id);
        prevBucketsMap.set(item.status, list);
      }
      const prevBuckets = Array.from(prevBucketsMap.entries()).map(([status, ids]) => ({
        status,
        todoIds: ids,
      }));

      batchUpdatingRef.current = true;
      setBatchUpdating(true);
      beginLocalMutation();
      let didUpdate = false;
      let nextCounts: SlackTodoCounts | undefined;
      try {
        const res = await api.batchUpdateSlackTodoStatus({
          todoIds,
          status: nextStatus,
        });
        if (res.ok) {
          didUpdate = true;
          nextCounts = res.counts;
          if (res.counts) {
            applyCounts(res.counts);
          }
          const verb = nextStatus === 'done' ? '完成' : '忽略';
          onNotify(`已将 ${groupLabel} 的 ${todoIds.length} 条待办整组${verb}`, 'emerald', {
            action: {
              label: '撤销',
              onClick: () => void restoreBatchStatuses(prevBuckets, todoIds.length),
            },
          });
          return true;
        }
        onNotify(res.message, 'crimson');
        return false;
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '批量更新待办状态失败'), 'crimson');
        return false;
      } finally {
        batchUpdatingRef.current = false;
        setBatchUpdating(false);
        await endLocalMutation({ refresh: didUpdate, counts: nextCounts });
      }
    },
    [api, applyCounts, beginLocalMutation, endLocalMutation, onNotify, restoreBatchStatuses],
  );

  // Hard safety guard: reactions only execute on explicit user click with confirmed: true
  const handleExplicitReaction = useCallback(
    async (todo: SlackTodoItem, rawEmoji: string, shouldMarkDone: boolean): Promise<void> => {
      const emoji = rawEmoji.trim().replace(/^:+|:+$/g, '').trim();
      if (!emoji || submittingReactionRef.current || isReplySubmittingRef.current) {
        return;
      }
      submittingReactionRef.current = true;
      setSubmittingReaction(emoji);
      beginLocalMutation();
      let didReact = false;
      let nextCounts: SlackTodoCounts | undefined;
      try {
        const res = await api.reactSlackTodo({
          todoId: todo.id,
          emoji,
          markDone: shouldMarkDone,
          remove: false,
          confirmed: true,
        });
        if (res.ok) {
          didReact = true;
          nextCounts = res.counts;
          if (res.counts) {
            applyCounts(res.counts);
          }
          const key = canonicalReactionKey(emoji);
          setRemovedReactionsByTodoId((prev) => {
            const existing = prev[todo.id];
            if (!existing || !existing.some((item) => canonicalReactionKey(item) === key)) {
              return prev;
            }
            return {
              ...prev,
              [todo.id]: existing.filter((item) => canonicalReactionKey(item) !== key),
            };
          });
          setSessionReactionsByTodoId((prev) => {
            const existing = prev[todo.id] ?? [];
            if (existing.some((item) => canonicalReactionKey(item) === key)) {
              return prev;
            }
            return { ...prev, [todo.id]: [...existing, emoji] };
          });
          onNotify(
            res.message ??
              (shouldMarkDone ? `已添加表情 :${emoji}:，并标为已完成` : `已添加表情 :${emoji}:`),
            'emerald',
          );
          onSetActivePopover('none');
          void loadFrequentReactions(false);
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '发送表情回应失败'), 'crimson');
      } finally {
        submittingReactionRef.current = false;
        setSubmittingReaction(null);
        await endLocalMutation({ refresh: didReact, counts: nextCounts });
      }
    },
    [
      api,
      applyCounts,
      beginLocalMutation,
      endLocalMutation,
      loadFrequentReactions,
      onNotify,
      onSetActivePopover,
    ],
  );

  const handleToggleReaction = useCallback(
    async (
      todo: SlackTodoItem,
      rawEmoji: string,
      options: ToggleReactionOptions,
    ): Promise<void> => {
      const emoji = rawEmoji.trim().replace(/^:+|:+$/g, '').trim();
      if (!emoji || submittingReactionRef.current || isReplySubmittingRef.current) {
        return;
      }
      const isContextOtherMessage =
        Boolean(options.targetTs) && options.targetTs !== todo.messageTs;

      submittingReactionRef.current = true;
      setSubmittingReaction(emoji);
      beginLocalMutation();
      let didReact = false;
      let nextCounts: SlackTodoCounts | undefined;
      try {
        const res = await api.reactSlackTodo({
          todoId: todo.id,
          emoji,
          markDone: false,
          remove: options.remove,
          ...(isContextOtherMessage && options.targetTs ? { targetTs: options.targetTs } : {}),
          confirmed: true,
        });
        if (res.ok) {
          didReact = true;
          nextCounts = res.counts;
          if (res.counts) {
            applyCounts(res.counts);
          }
          const key = canonicalReactionKey(emoji);
          if (!isContextOtherMessage) {
            if (options.remove) {
              setSessionReactionsByTodoId((prev) => {
                const existing = prev[todo.id];
                if (!existing) return prev;
                return {
                  ...prev,
                  [todo.id]: existing.filter((item) => canonicalReactionKey(item) !== key),
                };
              });
              setRemovedReactionsByTodoId((prev) => {
                const existing = prev[todo.id] ?? [];
                if (existing.some((item) => canonicalReactionKey(item) === key)) {
                  return prev;
                }
                return { ...prev, [todo.id]: [...existing, emoji] };
              });
            } else {
              setRemovedReactionsByTodoId((prev) => {
                const existing = prev[todo.id];
                if (!existing) return prev;
                return {
                  ...prev,
                  [todo.id]: existing.filter((item) => canonicalReactionKey(item) !== key),
                };
              });
              setSessionReactionsByTodoId((prev) => {
                const existing = prev[todo.id] ?? [];
                if (existing.some((item) => canonicalReactionKey(item) === key)) {
                  return prev;
                }
                return { ...prev, [todo.id]: [...existing, emoji] };
              });
            }
          }
          invalidateTodoContext(todo.id);
          if (isContextOtherMessage && loadContext) {
            void loadContext(todo.id, { force: true });
          }
          onNotify(
            options.remove ? `已取消表情 :${emoji}:` : `已添加表情 :${emoji}:`,
            options.remove ? 'neutral' : 'emerald',
          );
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(
          getErrorMessage(error, options.remove ? '取消表情回应失败' : '发送表情回应失败'),
          'crimson',
        );
      } finally {
        submittingReactionRef.current = false;
        setSubmittingReaction(null);
        await endLocalMutation({ refresh: didReact && !isContextOtherMessage, counts: nextCounts });
      }
    },
    [
      api,
      applyCounts,
      beginLocalMutation,
      endLocalMutation,
      invalidateTodoContext,
      loadContext,
      onNotify,
    ],
  );

  const handleUpdateAgyModelEffort = useCallback(
    async ({ model, effort }: SlackAgyConfigInput): Promise<void> => {
      const cleanModel = stripAgyEffortSuffix(model);
      const clampedEffort = clampAgyEffortForModel(cleanModel, effort);
      onLocalAgyUpdated(cleanModel, clampedEffort);
      setSavingAgyConfig(true);
      try {
        if (onChangeSlackAgyConfig) {
          await onChangeSlackAgyConfig({ model: cleanModel, effort: clampedEffort });
        } else {
          const saved = await api.setSlackAgyConfig({ model: cleanModel, effort: clampedEffort });
          onLocalAgyUpdated(saved.slackAgyModel, saved.slackAgyEffort);
          onNotify(
            `AI 助手已切换至 ${formatAgyModelEffortSummary(saved.slackAgyModel, saved.slackAgyEffort)}`,
            'emerald',
          );
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '保存 AGY 模型配置失败'), 'crimson');
      } finally {
        setSavingAgyConfig(false);
      }
    },
    [api, onChangeSlackAgyConfig, onLocalAgyUpdated, onNotify],
  );

  const handleReplySuccess = useCallback(
    ({ todoId, counts: nextCounts, dm, sendToMainChannel }: ReplySuccessPayload): void => {
      invalidateTodoContext(todoId);
      if (nextCounts) {
        applyCounts(nextCounts);
      }
      onNotify(
        dm
          ? '已确认发送至私信主窗口'
          : sendToMainChannel
            ? '已确认发送至频道主窗口'
            : '已确认发送至线程回复',
        'emerald',
      );
    },
    [applyCounts, invalidateTodoContext, onNotify],
  );

  const handleOpenPermalink = useCallback(
    (url: string): void => {
      void api
        .openExternalUrl(url)
        .then((res) => {
          if (!res.ok) {
            onNotify(res.message, 'crimson');
          }
        })
        .catch((error: unknown) => {
          onNotify(getErrorMessage(error, '打开 Slack 外链失败'), 'crimson');
        });
    },
    [api, onNotify],
  );

  return {
    syncing,
    restartingListener,
    updatingStatus,
    batchUpdating,
    savingAgyConfig,
    submittingReaction,
    sessionReactionsByTodoId,
    removedReactionsByTodoId,
    doctorModalOpen,
    setDoctorModalOpen,
    doctorState,
    handleSync,
    handleRestartListener,
    handleRunDoctor,
    handleStatusUpdate,
    handleBatchStatusUpdate,
    handleExplicitReaction,
    handleToggleReaction,
    handleUpdateAgyModelEffort,
    handleReplySuccess,
    handleOpenPermalink,
  };
}
