import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MaintenanceBoardSnapshot,
  MaintenanceCreateItemInput,
  MaintenanceCreateProjectInput,
  MaintenanceDeepAuditLens,
  MaintenanceImportDedupMode,
  MaintenanceImportResult,
  MaintenanceItem,
  MaintenanceItemStatus,
  MaintenanceLinearAuthResult,
  MaintenanceLinearAuthStatus,
  MaintenanceLinearTeam,
  MaintenanceOpenApiStatus,
  MaintenancePatchItemBody,
  MaintenancePushEvent,
  MaintenanceStandupFormat,
  MaintenanceSyncMode,
  MaintenanceSyncProgress,
  MaintenanceSyncRun,
  MaintenanceUpdateProjectInput,
  ProjectSummary,
} from '../../../shared/maintenance-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import type { StatusTone } from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import {
  computeAttentionBadgeCount,
  getLocalIsoDate,
  sortTodayItemsForDisplay,
} from './maintenance-ui-utils';

export interface UseMaintenanceStoreOptions {
  readonly api: SpacefoldDeskApi;
  readonly isActive: boolean;
  readonly onNotify: (message: string, tone: StatusTone) => void;
  readonly onBadgeCountChange?: (count: number) => void;
}

function recomputeSnapshotDerived(
  base: MaintenanceBoardSnapshot,
  nextItems: readonly MaintenanceItem[],
): MaintenanceBoardSnapshot {
  const todayDate = base.todayDate;
  const itemsArr = [...nextItems];
  const todayItems = sortTodayItemsForDisplay(
    itemsArr.filter(
      (item) =>
        item.todayDate === todayDate &&
        (item.status === 'today' || item.status === 'in_progress' || item.status === 'done'),
    ),
  );
  const carryoverItems = itemsArr.filter(
    (item) =>
      item.todayDate !== null &&
      item.todayDate < todayDate &&
      (item.status === 'today' || item.status === 'in_progress'),
  );
  const backlogPreview = itemsArr
    .filter((item) => item.status === 'backlog')
    .slice(0, 20);

  const selectedId = base.selectedProjectId;
  const projects = base.projects.map((proj): ProjectSummary => {
    if (selectedId && proj.id !== selectedId) {
      return proj;
    }
    const projItems = itemsArr.filter((i) => i.projectId === proj.id);
    if (!selectedId && projItems.length === 0) {
      return proj;
    }
    let backlogCount = 0;
    let todayCount = 0;
    let todayDoneCount = 0;
    let suspectedFixedCount = 0;
    let p0OpenCount = 0;
    for (const item of projItems) {
      if (item.status === 'backlog') backlogCount += 1;
      if (item.todayDate === todayDate) {
        if (item.status === 'today' || item.status === 'in_progress' || item.status === 'done') {
          todayCount += 1;
          if (item.status === 'done') {
            todayDoneCount += 1;
          }
        }
      }
      if (item.status !== 'done' && item.status !== 'ignored') {
        if (item.resolutionHint === 'suspected_fixed') {
          suspectedFixedCount += 1;
        }
        if (item.priority === 'P0') {
          p0OpenCount += 1;
        }
      }
    }
    return {
      ...proj,
      backlogCount,
      todayCount,
      todayDoneCount,
      suspectedFixedCount,
      p0OpenCount,
    };
  });

  return {
    ...base,
    projects,
    items: itemsArr,
    todayItems,
    carryoverItems,
    backlogPreview,
  };
}

function replaceItemInList(
  items: readonly MaintenanceItem[],
  updated: MaintenanceItem,
): MaintenanceItem[] {
  let found = false;
  const next = items.map((item) => {
    if (item.id === updated.id) {
      found = true;
      return updated;
    }
    return item;
  });
  return found ? next : [updated, ...next];
}

export function useMaintenanceStore({
  api,
  isActive,
  onNotify,
  onBadgeCountChange,
}: UseMaintenanceStoreOptions) {
  const [snapshot, setSnapshot] = useState<MaintenanceBoardSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [switchingProject, setSwitchingProject] = useState<boolean>(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [syncProgressByProject, setSyncProgressByProject] = useState<
    Readonly<Record<string, MaintenanceSyncProgress | null>>
  >({});
  const [openApiStatus, setOpenApiStatus] = useState<MaintenanceOpenApiStatus | null>(null);

  // Parent-owned persistent refs (strictly complies with PITFALLS.md)
  const mountedRef = useRef<boolean>(true);
  const isActiveRef = useRef<boolean>(isActive);
  isActiveRef.current = isActive;
  const snapshotRef = useRef<MaintenanceBoardSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const selectedProjectIdRef = useRef<string | null>(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;
  const reqSeqRef = useRef<number>(0);
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const pendingEventRefreshRef = useRef<boolean>(false);

  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const onBadgeCountChangeRef = useRef(onBadgeCountChange);
  onBadgeCountChangeRef.current = onBadgeCountChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const acquireLock = useCallback((key: string): boolean => {
    if (inFlightKeysRef.current.has(key)) {
      return false;
    }
    inFlightKeysRef.current.add(key);
    setBusyKeys(new Set(inFlightKeysRef.current));
    return true;
  }, []);

  const releaseLock = useCallback((key: string): void => {
    if (!inFlightKeysRef.current.has(key)) {
      return;
    }
    inFlightKeysRef.current.delete(key);
    if (mountedRef.current) {
      setBusyKeys(new Set(inFlightKeysRef.current));
    }
  }, []);

  const applySnapshot = useCallback((next: MaintenanceBoardSnapshot): void => {
    snapshotRef.current = next;
    setSnapshot(next);
    if (next.selectedProjectId !== selectedProjectIdRef.current) {
      selectedProjectIdRef.current = next.selectedProjectId;
      setSelectedProjectId(next.selectedProjectId);
    }
    onBadgeCountChangeRef.current?.(computeAttentionBadgeCount(next));
  }, []);

  const refreshSnapshot = useCallback(
    async (opts?: {
      readonly projectId?: string | null;
      readonly silent?: boolean;
      readonly projectSwitch?: boolean;
    }): Promise<boolean> => {
      const targetProjectId =
        opts && 'projectId' in opts ? opts.projectId : selectedProjectIdRef.current;
      const reqSeq = ++reqSeqRef.current;
      if (!opts?.silent && snapshotRef.current === null) {
        setLoading(true);
      }
      if (opts?.projectSwitch) {
        setSwitchingProject(true);
      }
      try {
        const res = await api.maintenance.getSnapshot(
          targetProjectId ? { projectId: targetProjectId } : undefined,
        );
        if (!mountedRef.current || reqSeqRef.current !== reqSeq) {
          return false;
        }
        if (res.ok) {
          const { ok: _ok, ...snap } = res;
          applySnapshot(snap);
          setErrorBanner(null);
          return true;
        }
        setErrorBanner(res.message);
        return false;
      } catch (error: unknown) {
        if (!mountedRef.current || reqSeqRef.current !== reqSeq) {
          return false;
        }
        setErrorBanner(getErrorMessage(error, '加载维护看板数据失败'));
        return false;
      } finally {
        if (mountedRef.current && reqSeqRef.current === reqSeq) {
          setLoading(false);
          setSwitchingProject(false);
        }
      }
    },
    [api.maintenance, applySnapshot],
  );

  // Initial load
  useEffect(() => {
    void refreshSnapshot();
  }, [refreshSnapshot]);

  // Refresh if an event arrived while tab was inactive
  useEffect(() => {
    if (isActive && pendingEventRefreshRef.current) {
      pendingEventRefreshRef.current = false;
      void refreshSnapshot({ silent: true });
    }
  }, [isActive, refreshSnapshot]);

  // Live IPC event subscription
  useEffect(() => {
    const unsubscribe = api.maintenance.onEvent((event: MaintenancePushEvent) => {
      if (!mountedRef.current) {
        return;
      }
      if (event.kind === 'sync_progress' && event.projectId && event.progress) {
        const pid = event.projectId;
        const nextProgress = event.progress;
        setSyncProgressByProject((prev) => ({
          ...prev,
          [pid]: nextProgress,
        }));
        return;
      }
      if (event.kind === 'sync_state' && event.projectId && snapshotRef.current) {
        const current = snapshotRef.current;
        const pid = event.projectId;
        const isSyncing = event.syncStatus === 'syncing';
        const nextActive = isSyncing
          ? current.syncActiveProjectIds.includes(pid)
            ? current.syncActiveProjectIds
            : [...current.syncActiveProjectIds, pid]
          : current.syncActiveProjectIds.filter((id) => id !== pid);
        const nextProjects = current.projects.map((p) =>
          p.id === pid && event.syncStatus ? { ...p, lastSyncStatus: event.syncStatus } : p,
        );
        applySnapshot({
          ...current,
          projects: nextProjects,
          syncActiveProjectIds: nextActive,
        });
      }
      if (!isActiveRef.current) {
        pendingEventRefreshRef.current = true;
        return;
      }
      void refreshSnapshot({ silent: true });
    });
    return unsubscribe;
  }, [api.maintenance, applySnapshot, refreshSnapshot]);

  const selectProject = useCallback(
    async (projectId: string): Promise<void> => {
      const prevTarget = selectedProjectIdRef.current;
      if (projectId === prevTarget && snapshotRef.current?.selectedProjectId === projectId) {
        return;
      }
      // Track target in ref for concurrent refreshes while deferring visible filter update
      // until the new snapshot resolves (prevents flashing empty Backlog/Today panes)
      selectedProjectIdRef.current = projectId;
      const ok = await refreshSnapshot({ projectId, silent: true, projectSwitch: true });
      if (!ok && mountedRef.current && selectedProjectIdRef.current === projectId) {
        selectedProjectIdRef.current = snapshotRef.current?.selectedProjectId ?? prevTarget;
      }
    },
    [refreshSnapshot],
  );

  // Generic optimistic patch helper with exact rollback and parent-level lock
  const patchItemOptimistic = useCallback(
    async (
      item: MaintenanceItem,
      patch: MaintenancePatchItemBody,
      opts?: {
        readonly extraOptimisticMap?: (items: readonly MaintenanceItem[]) => MaintenanceItem[];
        readonly successToast?: string;
        readonly errorFallback?: string;
      },
    ): Promise<boolean> => {
      const lockKey = `item:${item.id}`;
      if (!acquireLock(lockKey)) {
        return false;
      }
      const prevSnapshot = snapshotRef.current;
      const affectedBefore = new Map<string, MaintenanceItem>();
      affectedBefore.set(item.id, item);

      if (prevSnapshot) {
        const prevById = new Map<string, MaintenanceItem>();
        for (const existing of prevSnapshot.items) {
          prevById.set(existing.id, existing);
        }
        const nowIso = new Date().toISOString();
        const optimisticItem: MaintenanceItem = {
          ...item,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
          ...(patch.standupLine !== undefined ? { standupLine: patch.standupLine } : {}),
          ...(patch.category !== undefined ? { category: patch.category } : {}),
          ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.resolutionHint !== undefined ? { resolutionHint: patch.resolutionHint } : {}),
          ...(patch.resolutionCommit !== undefined
            ? { resolutionCommit: patch.resolutionCommit }
            : {}),
          ...(patch.resolutionNote !== undefined ? { resolutionNote: patch.resolutionNote } : {}),
          ...(patch.todayDate !== undefined ? { todayDate: patch.todayDate } : {}),
          ...(patch.todayOrder !== undefined ? { todayOrder: patch.todayOrder } : {}),
          ...(patch.files !== undefined ? { files: [...patch.files] } : {}),
          ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
          ...(patch.externalIssueKey !== undefined
            ? { externalIssueKey: patch.externalIssueKey?.trim() || null }
            : {}),
          ...(patch.externalIssueUrl !== undefined
            ? { externalIssueUrl: patch.externalIssueUrl?.trim() || null }
            : {}),
          ...(patch.conflictNote !== undefined ? { conflictNote: patch.conflictNote } : {}),
          ...(patch.prUrl !== undefined ? { prUrl: patch.prUrl?.trim() || null } : {}),
          ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
          ...(patch.status === 'done'
            ? { completedAt: nowIso }
            : patch.status !== undefined
              ? { completedAt: null }
              : {}),
          updatedAt: nowIso,
        };
        let nextItems = replaceItemInList(prevSnapshot.items, optimisticItem);
        if (opts?.extraOptimisticMap) {
          nextItems = opts.extraOptimisticMap(nextItems);
          for (const candidate of nextItems) {
            const orig = prevById.get(candidate.id);
            if (orig && orig !== candidate && !affectedBefore.has(candidate.id)) {
              affectedBefore.set(candidate.id, orig);
            }
          }
        }
        applySnapshot(recomputeSnapshotDerived(prevSnapshot, nextItems));
      }

      const rollbackTargetItems = (): void => {
        const cur = snapshotRef.current;
        if (cur) {
          const revertedItems = cur.items.map(
            (existing) => affectedBefore.get(existing.id) ?? existing,
          );
          applySnapshot(recomputeSnapshotDerived(cur, revertedItems));
        }
        void refreshSnapshot({ silent: true });
      };

      try {
        const res = await api.maintenance.patchItem({ id: item.id, ...patch });
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          const cur = snapshotRef.current;
          if (cur && (cur.selectedProjectId === null || cur.selectedProjectId === res.item.projectId)) {
            applySnapshot(recomputeSnapshotDerived(cur, replaceItemInList(cur.items, res.item)));
          }
          if (opts?.successToast) {
            onNotifyRef.current(opts.successToast, 'emerald');
          }
          return true;
        }
        rollbackTargetItems();
        onNotifyRef.current(res.message || opts?.errorFallback || '更新任务失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          rollbackTargetItems();
          onNotifyRef.current(
            getErrorMessage(error, opts?.errorFallback ?? '更新任务失败'),
            'crimson',
          );
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, applySnapshot, refreshSnapshot, releaseLock],
  );

  const resolveEffectiveProjectId = useCallback(
    (snap: MaintenanceBoardSnapshot | null): string | null =>
      selectedProjectIdRef.current ?? snap?.selectedProjectId ?? snap?.projects[0]?.id ?? null,
    [],
  );

  const addToToday = useCallback(
    async (item: MaintenanceItem): Promise<boolean> => {
      const snap = snapshotRef.current;
      const todayDate = snap?.todayDate ?? getLocalIsoDate();
      const projectTodayItems = (snap?.todayItems ?? []).filter(
        (i) => i.projectId === item.projectId,
      );
      const maxOrder = projectTodayItems.reduce((m, i) => Math.max(m, i.todayOrder), -1);
      return patchItemOptimistic(
        item,
        {
          status: 'today',
          todayDate,
          todayOrder: maxOrder + 1,
        },
        { successToast: '已加入今日安排', errorFallback: '加入今日安排失败' },
      );
    },
    [patchItemOptimistic],
  );

  const returnToBacklog = useCallback(
    async (item: MaintenanceItem): Promise<boolean> => {
      return patchItemOptimistic(
        item,
        { status: 'backlog', todayDate: null },
        { successToast: '已移回发现池', errorFallback: '移回发现池失败' },
      );
    },
    [patchItemOptimistic],
  );

  const toggleTodayDone = useCallback(
    async (item: MaintenanceItem): Promise<boolean> => {
      const snap = snapshotRef.current;
      const todayDate = item.todayDate ?? snap?.todayDate ?? getLocalIsoDate();
      const nextStatus: MaintenanceItemStatus = item.status === 'done' ? 'today' : 'done';
      return patchItemOptimistic(
        item,
        {
          status: nextStatus,
          todayDate,
          ...(nextStatus === 'done' ? { resolutionHint: null } : {}),
        },
        { errorFallback: '更新完成状态失败' },
      );
    },
    [patchItemOptimistic],
  );

  const toggleInProgress = useCallback(
    async (item: MaintenanceItem): Promise<boolean> => {
      const snap = snapshotRef.current;
      const nextStatus: MaintenanceItemStatus =
        item.status === 'in_progress' ? 'today' : 'in_progress';
      const todayDate = item.todayDate ?? snap?.todayDate ?? getLocalIsoDate();
      const hasOtherActiveInProject =
        nextStatus === 'in_progress' &&
        (snap?.todayItems ?? []).some(
          (other) =>
            other.projectId === item.projectId &&
            other.id !== item.id &&
            other.status === 'in_progress',
        );

      return patchItemOptimistic(
        item,
        { status: nextStatus, todayDate },
        {
          extraOptimisticMap: hasOtherActiveInProject
            ? (items) =>
                items.map((it) =>
                  it.projectId === item.projectId &&
                  it.id !== item.id &&
                  it.status === 'in_progress'
                    ? { ...it, status: 'today' as const }
                    : it,
                )
            : undefined,
          errorFallback: '切换进行中状态失败',
        },
      );
    },
    [patchItemOptimistic],
  );

  const ignoreItem = useCallback(
    async (item: MaintenanceItem): Promise<boolean> => {
      const nextStatus: MaintenanceItemStatus = item.status === 'ignored' ? 'backlog' : 'ignored';
      return patchItemOptimistic(
        item,
        { status: nextStatus, todayDate: null },
        {
          successToast: nextStatus === 'ignored' ? '已忽略该任务' : '已恢复到发现池',
          errorFallback: '更新忽略状态失败',
        },
      );
    },
    [patchItemOptimistic],
  );

  const confirmSuspectedFixed = useCallback(
    async (item: MaintenanceItem, confirmedResolved: boolean): Promise<boolean> => {
      if (confirmedResolved) {
        return patchItemOptimistic(
          item,
          { status: 'done', resolutionHint: null },
          { successToast: '已确认解决并归档', errorFallback: '确认已解决失败' },
        );
      }
      return patchItemOptimistic(
        item,
        { resolutionHint: null, resolutionCommit: null, resolutionNote: null },
        { successToast: '已保留在待选清单中', errorFallback: '清除提示失败' },
      );
    },
    [patchItemOptimistic],
  );

  const updateItemNotes = useCallback(
    async (item: MaintenanceItem, notes: string): Promise<boolean> => {
      const normalized = notes.trim().length > 0 ? notes.trim() : null;
      return patchItemOptimistic(
        item,
        { notes: normalized },
        { successToast: '已保存备注', errorFallback: '保存备注失败' },
      );
    },
    [patchItemOptimistic],
  );

  const updateItemStandupLine = useCallback(
    async (item: MaintenanceItem, standupLine: string): Promise<boolean> => {
      const trimmed = standupLine.trim();
      const nextStandupLine = trimmed.length > 0 ? trimmed : item.title;
      if (nextStandupLine === item.standupLine) {
        return true;
      }
      return patchItemOptimistic(
        item,
        { standupLine: nextStandupLine },
        { successToast: '已更新早会口径', errorFallback: '更新早会口径失败' },
      );
    },
    [patchItemOptimistic],
  );

  const updateItemDetails = useCallback(
    async (
      item: MaintenanceItem,
      patch: MaintenancePatchItemBody,
      successToast?: string,
    ): Promise<boolean> => {
      return patchItemOptimistic(item, patch, {
        ...(successToast ? { successToast } : {}),
        errorFallback: '更新任务信息失败',
      });
    },
    [patchItemOptimistic],
  );

  const markItemDone = useCallback(
    async (item: MaintenanceItem): Promise<boolean> => {
      return patchItemOptimistic(
        item,
        { status: 'done', resolutionHint: null },
        { successToast: '已标记为已解决', errorFallback: '标记已解决失败' },
      );
    },
    [patchItemOptimistic],
  );

  const reopenItem = useCallback(
    async (item: MaintenanceItem): Promise<boolean> => {
      return patchItemOptimistic(
        item,
        { status: 'backlog', todayDate: null, resolutionHint: null },
        { successToast: '已重新打开并移回发现池', errorFallback: '重新打开失败' },
      );
    },
    [patchItemOptimistic],
  );

  const clearConflictNote = useCallback(
    async (item: MaintenanceItem): Promise<boolean> => {
      return patchItemOptimistic(
        item,
        { conflictNote: null },
        { successToast: '已清除协作冲突提示', errorFallback: '清除冲突提示失败' },
      );
    },
    [patchItemOptimistic],
  );

  const batchConfirmSuspectedFixed = useCallback(
    async (items: readonly MaintenanceItem[]): Promise<boolean> => {
      if (items.length === 0) return false;
      const lockKey = 'batch:suspected_fixed';
      if (!acquireLock(lockKey)) {
        return false;
      }
      try {
        const res = await api.maintenance.batchPatchItems({
          itemIds: items.map((i) => i.id),
          patch: { status: 'done', resolutionHint: null },
        });
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          onNotifyRef.current(`已批量确认 ${res.updatedCount} 项为已解决并归档`, 'emerald');
          await refreshSnapshot({ silent: true });
          return true;
        }
        onNotifyRef.current(res.message || '批量确认已解决失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '批量确认已解决失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, refreshSnapshot, releaseLock],
  );

  const deleteItem = useCallback(
    async (item: MaintenanceItem): Promise<boolean> => {
      const lockKey = `item:${item.id}`;
      if (!acquireLock(lockKey)) {
        return false;
      }
      const prevSnapshot = snapshotRef.current;
      const originalIndex = prevSnapshot
        ? prevSnapshot.items.findIndex((i) => i.id === item.id)
        : -1;
      if (prevSnapshot) {
        const nextItems = prevSnapshot.items.filter((i) => i.id !== item.id);
        applySnapshot(recomputeSnapshotDerived(prevSnapshot, nextItems));
      }
      const rollbackDeletedItem = (): void => {
        const cur = snapshotRef.current;
        if (
          cur &&
          (cur.selectedProjectId === null || cur.selectedProjectId === item.projectId) &&
          !cur.items.some((existing) => existing.id === item.id)
        ) {
          const restored = [...cur.items];
          const insertIdx =
            originalIndex >= 0 ? Math.min(originalIndex, restored.length) : 0;
          restored.splice(insertIdx, 0, item);
          applySnapshot(recomputeSnapshotDerived(cur, restored));
        }
        void refreshSnapshot({ silent: true });
      };
      try {
        const res = await api.maintenance.deleteItem(item.id);
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          onNotifyRef.current('已删除任务', 'neutral');
          return true;
        }
        rollbackDeletedItem();
        onNotifyRef.current(res.message || '删除任务失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          rollbackDeletedItem();
          onNotifyRef.current(getErrorMessage(error, '删除任务失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, applySnapshot, refreshSnapshot, releaseLock],
  );

  const reorderToday = useCallback(
    async (itemId: string, direction: 'up' | 'down'): Promise<boolean> => {
      const snap = snapshotRef.current;
      if (!snap) {
        return false;
      }
      const lockKey = 'reorder:today';
      if (!acquireLock(lockKey)) {
        return false;
      }
      const targetProjectId = resolveEffectiveProjectId(snap);
      const scopedToday = targetProjectId
        ? snap.todayItems.filter((i) => i.projectId === targetProjectId)
        : snap.todayItems;
      const ordered = sortTodayItemsForDisplay(scopedToday);
      const activeIds = ordered.filter((i) => i.status !== 'done').map((i) => i.id);
      const doneIds = ordered.filter((i) => i.status === 'done').map((i) => i.id);
      const idx = activeIds.indexOf(itemId);
      if (idx === -1) {
        releaseLock(lockKey);
        return false;
      }
      const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= activeIds.length) {
        releaseLock(lockKey);
        return false;
      }
      const nextActive = [...activeIds];
      const moved = nextActive[idx]!;
      nextActive[idx] = nextActive[targetIdx]!;
      nextActive[targetIdx] = moved;
      const nextFullIds = [...nextActive, ...doneIds];
      const orderMap = new Map<string, number>();
      nextFullIds.forEach((id, orderIdx) => orderMap.set(id, orderIdx));

      const prevOrders = new Map<string, number>();
      for (const it of snap.items) {
        if (orderMap.has(it.id)) {
          prevOrders.set(it.id, it.todayOrder);
        }
      }
      const nextItems = snap.items.map((it) => {
        const ord = orderMap.get(it.id);
        return ord !== undefined ? { ...it, todayOrder: ord } : it;
      });
      applySnapshot(recomputeSnapshotDerived(snap, nextItems));

      const rollbackReorder = (): void => {
        const cur = snapshotRef.current;
        if (cur) {
          const revertedItems = cur.items.map((it) => {
            const prevOrd = prevOrders.get(it.id);
            return prevOrd !== undefined ? { ...it, todayOrder: prevOrd } : it;
          });
          applySnapshot(recomputeSnapshotDerived(cur, revertedItems));
        }
        void refreshSnapshot({ silent: true });
      };

      try {
        const res = await api.maintenance.reorderToday({
          projectId: targetProjectId,
          orderedItemIds: nextFullIds,
          todayDate: snap.todayDate,
        });
        if (!mountedRef.current) {
          return res.ok;
        }
        if (!res.ok) {
          rollbackReorder();
          onNotifyRef.current(res.message || '调整排序失败', 'crimson');
          return false;
        }
        return true;
      } catch (error: unknown) {
        if (mountedRef.current) {
          rollbackReorder();
          onNotifyRef.current(getErrorMessage(error, '调整排序失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [
      acquireLock,
      api.maintenance,
      applySnapshot,
      refreshSnapshot,
      releaseLock,
      resolveEffectiveProjectId,
    ],
  );

  const handleCarryover = useCallback(
    async (action: 'carryover' | 'return_to_backlog', itemIds?: string[]): Promise<boolean> => {
      const snap = snapshotRef.current;
      if (!snap) {
        return false;
      }
      const lockKey = `carryover:${action}`;
      if (!acquireLock(lockKey)) {
        return false;
      }
      try {
        const res = await api.maintenance.carryoverItems({
          projectId: resolveEffectiveProjectId(snap),
          itemIds,
          action,
          todayDate: snap.todayDate,
        });
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          onNotifyRef.current(
            action === 'carryover'
              ? `已将 ${res.affectedCount} 项顺延至今日安排`
              : `已将 ${res.affectedCount} 项退回发现池`,
            'emerald',
          );
          await refreshSnapshot({ silent: true });
          return true;
        }
        onNotifyRef.current(res.message || '处理未完成任务失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '处理未完成任务失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, refreshSnapshot, releaseLock, resolveEffectiveProjectId],
  );

  const createQuickItem = useCallback(
    async (input: MaintenanceCreateItemInput): Promise<MaintenanceItem | null> => {
      const lockKey = 'create:item';
      if (!acquireLock(lockKey)) {
        return null;
      }
      try {
        const res = await api.maintenance.createItem(input);
        if (!mountedRef.current) {
          return res.ok ? res.item : null;
        }
        if (res.ok) {
          const cur = snapshotRef.current;
          if (cur) {
            if (cur.selectedProjectId === null || cur.selectedProjectId === res.item.projectId) {
              applySnapshot(recomputeSnapshotDerived(cur, replaceItemInList(cur.items, res.item)));
            }
          } else {
            void refreshSnapshot({ silent: true });
          }
          onNotifyRef.current(
            res.item.status === 'today' ? '已添加到今日安排' : '已添加到发现池',
            'emerald',
          );
          return res.item;
        }
        onNotifyRef.current(res.message || '创建任务失败', 'crimson');
        return null;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '创建任务失败'), 'crimson');
        }
        return null;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, applySnapshot, refreshSnapshot, releaseLock],
  );

  const copyStandup = useCallback(
    async (format: MaintenanceStandupFormat): Promise<boolean> => {
      const lockKey = 'standup:copy';
      if (!acquireLock(lockKey)) {
        return false;
      }
      const snap = snapshotRef.current;
      try {
        const res = await api.maintenance.getStandupText({
          projectId: resolveEffectiveProjectId(snap),
          format,
          todayDate: snap?.todayDate,
        });
        if (!mountedRef.current) {
          return false;
        }
        if (!res.ok) {
          onNotifyRef.current(res.message || '生成早会文本失败', 'crimson');
          return false;
        }
        const copyRes = await api.copyToClipboard(res.text);
        if (!mountedRef.current) {
          return false;
        }
        if (copyRes.ok) {
          const firstLine = res.text.split('\n')[0]?.slice(0, 64) ?? '';
          onNotifyRef.current(
            res.itemCount > 0
              ? `已复制早会文案（${res.itemCount} 项）· ${firstLine}`
              : '已复制早会文案到剪贴板',
            'emerald',
          );
          return true;
        }
        onNotifyRef.current(copyRes.message || '复制到剪贴板失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '复制早会文案失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api, releaseLock, resolveEffectiveProjectId],
  );

  const copyPlainText = useCallback(
    async (text: string, successMessage: string): Promise<boolean> => {
      try {
        const copyRes = await api.copyToClipboard(text);
        if (!mountedRef.current) {
          return false;
        }
        if (copyRes.ok) {
          onNotifyRef.current(successMessage, 'emerald');
          return true;
        }
        onNotifyRef.current(copyRes.message || '复制到剪贴板失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '复制到剪贴板失败'), 'crimson');
        }
        return false;
      }
    },
    [api],
  );

  const loadSyncProgress = useCallback(
    async (projectId: string): Promise<MaintenanceSyncProgress | null> => {
      if (typeof api.maintenance.getSyncProgress !== 'function') {
        return null;
      }
      try {
        const res = await api.maintenance.getSyncProgress(projectId);
        if (!mountedRef.current || !res.ok) {
          return null;
        }
        setSyncProgressByProject((prev) => ({
          ...prev,
          [projectId]: res.progress,
        }));
        return res.progress;
      } catch {
        return null;
      }
    },
    [api.maintenance],
  );

  const triggerSync = useCallback(
    async (
      projectId: string,
      mode: MaintenanceSyncMode = 'incremental',
      options?: {
        readonly focusOverride?: string | null;
        readonly auditLens?: MaintenanceDeepAuditLens;
        readonly continueFromRunId?: string | null;
      },
    ): Promise<boolean> => {
      const lockKey = `sync:${projectId}`;
      if (!acquireLock(lockKey)) {
        return false;
      }
      try {
        const cleanedFocus = options?.focusOverride?.trim() ?? '';
        const explicitLens =
          options?.auditLens && options.auditLens !== 'balanced' ? options.auditLens : undefined;
        const cleanedContinue = options?.continueFromRunId?.trim() ?? '';
        const res = await api.maintenance.triggerSync({
          projectId,
          mode,
          ...(cleanedFocus.length > 0 ? { focusOverride: cleanedFocus } : {}),
          ...(explicitLens ? { auditLens: explicitLens } : {}),
          ...(cleanedContinue.length > 0 ? { continueFromRunId: cleanedContinue } : {}),
        });
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          onNotifyRef.current(
            res.message || (mode === 'deep' ? '已启动全仓深挖同步' : '已启动增量同步'),
            'neutral',
          );
          void refreshSnapshot({ silent: true });
          return true;
        }
        onNotifyRef.current(res.message || '启动同步失败', res.busy ? 'amber' : 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '启动同步失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, refreshSnapshot, releaseLock],
  );

  const cancelSync = useCallback(
    async (projectId: string): Promise<boolean> => {
      const lockKey = `cancelSync:${projectId}`;
      if (!acquireLock(lockKey)) {
        return false;
      }
      try {
        const res = await api.maintenance.cancelSync(projectId);
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          onNotifyRef.current('已取消同步任务', 'neutral');
          void refreshSnapshot({ silent: true });
          return true;
        }
        onNotifyRef.current(res.message || '取消同步失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '取消同步失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, refreshSnapshot, releaseLock],
  );

  const createProject = useCallback(
    async (input: MaintenanceCreateProjectInput): Promise<ProjectSummary | null> => {
      const lockKey = 'project:save';
      if (!acquireLock(lockKey)) {
        return null;
      }
      try {
        const res = await api.maintenance.createProject(input);
        if (!mountedRef.current) {
          return res.ok ? res.project : null;
        }
        if (res.ok) {
          selectedProjectIdRef.current = res.project.id;
          setSelectedProjectId(res.project.id);
          onNotifyRef.current(`已添加仓库「${res.project.name}」`, 'emerald');
          await refreshSnapshot({ projectId: res.project.id, silent: true });
          return res.project;
        }
        onNotifyRef.current(res.message || '添加仓库失败', 'crimson');
        return null;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '添加仓库失败'), 'crimson');
        }
        return null;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, refreshSnapshot, releaseLock],
  );

  const updateProject = useCallback(
    async (input: MaintenanceUpdateProjectInput): Promise<ProjectSummary | null> => {
      const lockKey = 'project:save';
      if (!acquireLock(lockKey)) {
        return null;
      }
      try {
        const res = await api.maintenance.updateProject(input);
        if (!mountedRef.current) {
          return res.ok ? res.project : null;
        }
        if (res.ok) {
          onNotifyRef.current(`已保存「${res.project.name}」同步设置`, 'emerald');
          await refreshSnapshot({ projectId: res.project.id, silent: true });
          return res.project;
        }
        onNotifyRef.current(res.message || '更新仓库设置失败', 'crimson');
        return null;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '更新仓库设置失败'), 'crimson');
        }
        return null;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, refreshSnapshot, releaseLock],
  );

  const deleteProject = useCallback(
    async (projectId: string, projectName: string): Promise<boolean> => {
      const lockKey = `project:delete:${projectId}`;
      if (!acquireLock(lockKey)) {
        return false;
      }
      try {
        const res = await api.maintenance.deleteProject(projectId);
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          const deletedSelected = selectedProjectIdRef.current === projectId;
          if (deletedSelected) {
            selectedProjectIdRef.current = null;
            setSelectedProjectId(null);
          }
          onNotifyRef.current(`已移除仓库「${projectName}」`, 'neutral');
          await refreshSnapshot({
            projectId: deletedSelected ? null : selectedProjectIdRef.current,
            silent: true,
          });
          return true;
        }
        onNotifyRef.current(res.message || '移除仓库失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '移除仓库失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, refreshSnapshot, releaseLock],
  );

  const importJsonFile = useCallback(
    async (
      projectId: string,
      options?: {
        readonly dedupMode?: MaintenanceImportDedupMode;
        readonly addToToday?: boolean;
      },
    ): Promise<MaintenanceImportResult> => {
      const lockKey = 'import:json';
      if (!acquireLock(lockKey)) {
        return { ok: false, message: '已有导入正在进行中' };
      }
      try {
        const hasOpts =
          options !== undefined &&
          (options.dedupMode !== undefined || options.addToToday !== undefined);
        const res = await api.maintenance.importJsonFile(
          hasOpts
            ? {
                projectId,
                ...(options.dedupMode !== undefined ? { dedupMode: options.dedupMode } : {}),
                ...(options.addToToday !== undefined ? { addToToday: options.addToToday } : {}),
              }
            : projectId,
        );
        if (!mountedRef.current) {
          return res;
        }
        if (res.ok) {
          onNotifyRef.current(
            `导入完成：新增 ${res.added} 条，更新 ${res.updated} 条，跳过 ${res.skipped} 条`,
            'emerald',
          );
          await refreshSnapshot({ projectId, silent: true });
        } else if (!res.canceled) {
          onNotifyRef.current(res.message || '导入 JSON 文件失败', 'crimson');
        }
        return res;
      } catch (error: unknown) {
        const msg = getErrorMessage(error, '导入 JSON 文件失败');
        if (mountedRef.current) {
          onNotifyRef.current(msg, 'crimson');
        }
        return { ok: false, message: msg };
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, refreshSnapshot, releaseLock],
  );

  const importJsonText = useCallback(
    async (
      projectId: string,
      rawJson: string,
      options?: {
        readonly dedupMode?: MaintenanceImportDedupMode;
        readonly dryRun?: boolean;
        readonly addToToday?: boolean;
      },
    ): Promise<MaintenanceImportResult> => {
      const lockKey = options?.dryRun ? 'import:preview' : 'import:json';
      if (!acquireLock(lockKey)) {
        return { ok: false, message: '已有导入正在进行中' };
      }
      try {
        const payload = {
          projectId,
          rawJson,
          ...(options?.dedupMode !== undefined ? { dedupMode: options.dedupMode } : {}),
          ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
          ...(options?.addToToday !== undefined ? { addToToday: options.addToToday } : {}),
        };
        const res = await api.maintenance.importJsonText(payload);
        if (!mountedRef.current) {
          return res;
        }
        if (res.ok) {
          if (!res.dryRun) {
            onNotifyRef.current(
              `导入完成：新增 ${res.added} 条，更新 ${res.updated} 条，跳过 ${res.skipped} 条`,
              'emerald',
            );
            await refreshSnapshot({ projectId, silent: true });
          }
        } else {
          onNotifyRef.current(res.message || '导入 JSON 清单失败', 'crimson');
        }
        return res;
      } catch (error: unknown) {
        const msg = getErrorMessage(error, '导入 JSON 清单失败');
        if (mountedRef.current) {
          onNotifyRef.current(msg, 'crimson');
        }
        return { ok: false, message: msg };
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, refreshSnapshot, releaseLock],
  );

  const exportProjectJson = useCallback(
    async (projectId: string, includeClosed: boolean = false): Promise<boolean> => {
      const lockKey = 'export:json';
      if (!acquireLock(lockKey)) {
        return false;
      }
      try {
        const res = await api.maintenance.exportJson({ projectId, includeClosed });
        if (!mountedRef.current) {
          return res.ok;
        }
        if (!res.ok) {
          onNotifyRef.current(res.message || '导出清单失败', 'crimson');
          return false;
        }
        const copyRes = await api.copyToClipboard(res.json);
        if (!mountedRef.current) {
          return copyRes.ok;
        }
        if (copyRes.ok) {
          onNotifyRef.current(`已复制 ${res.itemCount} 条任务 JSON 清单到剪贴板`, 'emerald');
          return true;
        }
        onNotifyRef.current(copyRes.message || '复制导出清单失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '导出清单失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api, releaseLock],
  );

  const loadOpenApiStatus = useCallback(async (): Promise<MaintenanceOpenApiStatus | null> => {
    if (typeof api.maintenance.getOpenApiStatus !== 'function') {
      return null;
    }
    try {
      const res = await api.maintenance.getOpenApiStatus();
      if (!mountedRef.current || !res.ok) {
        return null;
      }
      setOpenApiStatus(res.status);
      return res.status;
    } catch {
      return null;
    }
  }, [api.maintenance]);

  const setOpenApiEnabled = useCallback(
    async (enabled: boolean): Promise<boolean> => {
      const lockKey = 'openapi:toggle';
      if (!acquireLock(lockKey)) {
        return false;
      }
      try {
        const res = await api.maintenance.setOpenApiEnabled({ enabled });
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          setOpenApiStatus(res.status);
          onNotifyRef.current(
            res.status.running
              ? `本地开放接口已启动 (${res.status.baseUrl})`
              : enabled && res.status.error
                ? res.status.error
                : '本地开放接口已停用',
            res.status.running ? 'emerald' : res.status.error ? 'crimson' : 'neutral',
          );
          return true;
        }
        onNotifyRef.current(res.message || '切换开放接口状态失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '切换开放接口状态失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, releaseLock],
  );

  const rotateOpenApiToken = useCallback(async (): Promise<boolean> => {
    const lockKey = 'openapi:rotate';
    if (!acquireLock(lockKey)) {
      return false;
    }
    try {
      const res = await api.maintenance.rotateOpenApiToken();
      if (!mountedRef.current) {
        return res.ok;
      }
      if (res.ok) {
        setOpenApiStatus(res.status);
        onNotifyRef.current('已重新生成开放接口 Token 并刷新本地发现文件', 'emerald');
        return true;
      }
      onNotifyRef.current(res.message || '重置 Token 失败', 'crimson');
      return false;
    } catch (error: unknown) {
      if (mountedRef.current) {
        onNotifyRef.current(getErrorMessage(error, '重置 Token 失败'), 'crimson');
      }
      return false;
    } finally {
      releaseLock(lockKey);
    }
  }, [acquireLock, api.maintenance, releaseLock]);

  const syncAntigravityMcp = useCallback(
    async (action: 'install' | 'uninstall'): Promise<boolean> => {
      if (typeof api.maintenance.syncAntigravityMcp !== 'function') {
        return false;
      }
      const lockKey = 'openapi:agy-mcp';
      if (!acquireLock(lockKey)) {
        return false;
      }
      try {
        const res = await api.maintenance.syncAntigravityMcp({ action });
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          setOpenApiStatus(res.status);
          onNotifyRef.current(
            action === 'install'
              ? '已将 spacefold-maintenance 写入 Antigravity MCP 配置（重启或重载 MCP 后生效）'
              : '已从 Antigravity MCP 配置移除 spacefold-maintenance',
            action === 'install' ? 'emerald' : 'neutral',
          );
          return true;
        }
        onNotifyRef.current(res.message || '更新 Antigravity MCP 配置失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '更新 Antigravity MCP 配置失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, releaseLock],
  );

  const setLinearKey = useCallback(
    async (apiKey: string | null): Promise<boolean> => {
      const lockKey = 'linear:key';
      if (!acquireLock(lockKey)) {
        return false;
      }
      try {
        const res = await api.maintenance.setLinearKey({ apiKey });
        if (!mountedRef.current) {
          return res.ok;
        }
        if (res.ok) {
          const cur = snapshotRef.current;
          if (cur) {
            applySnapshot({
              ...cur,
              hasLinearApiKey: res.hasLinearApiKey,
              ...(res.status ? { linearAuthStatus: res.status } : {}),
            });
          }
          onNotifyRef.current(
            res.hasLinearApiKey ? 'Linear API Key 已通过 safeStorage 加密保存' : '已清除 Linear 授权凭证',
            res.hasLinearApiKey ? 'emerald' : 'neutral',
          );
          return true;
        }
        onNotifyRef.current(res.message || '保存 Linear API Key 失败', 'crimson');
        return false;
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '保存 Linear API Key 失败'), 'crimson');
        }
        return false;
      } finally {
        releaseLock(lockKey);
      }
    },
    [acquireLock, api.maintenance, applySnapshot, releaseLock],
  );

  const startLinearOAuth = useCallback(async (): Promise<MaintenanceLinearAuthResult> => {
    const lockKey = 'linear:oauth';
    if (!acquireLock(lockKey)) {
      return { ok: false, message: '已有 Linear 登录流程正在进行中' };
    }
    try {
      const res = await api.maintenance.startLinearOAuth();
      if (!mountedRef.current) {
        return res;
      }
      if (res.ok) {
        const cur = snapshotRef.current;
        if (cur) {
          applySnapshot({
            ...cur,
            hasLinearApiKey: res.status.connected,
            linearAuthStatus: res.status,
          });
        }
        const label = res.status.workspaceName || res.status.accountLabel;
        onNotifyRef.current(
          label ? `已授权连接 Linear（${label}）` : '已授权连接 Linear',
          'emerald',
        );
        return res;
      }
      if (!res.canceled) {
        onNotifyRef.current(res.message || 'Linear 授权失败', 'crimson');
      } else {
        onNotifyRef.current(res.message || '已取消 Linear 授权', 'neutral');
      }
      return res;
    } catch (error: unknown) {
      const msg = getErrorMessage(error, 'Linear 浏览器登录失败');
      if (mountedRef.current) {
        onNotifyRef.current(msg, 'crimson');
      }
      return { ok: false, message: msg };
    } finally {
      releaseLock(lockKey);
    }
  }, [acquireLock, api.maintenance, applySnapshot, releaseLock]);

  const cancelLinearOAuth = useCallback(async (): Promise<void> => {
    try {
      const res = await api.maintenance.cancelLinearOAuth();
      if (!res.ok && mountedRef.current) {
        onNotifyRef.current(res.message || '取消 Linear 授权失败', 'crimson');
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        onNotifyRef.current(getErrorMessage(error, '取消 Linear 授权失败'), 'crimson');
      }
    }
  }, [api.maintenance]);

  const disconnectLinear = useCallback(async (): Promise<boolean> => {
    const lockKey = 'linear:key';
    if (!acquireLock(lockKey)) {
      return false;
    }
    try {
      const res = await api.maintenance.disconnectLinear();
      if (!mountedRef.current) {
        return res.ok;
      }
      if (res.ok) {
        const cur = snapshotRef.current;
        if (cur) {
          applySnapshot({
            ...cur,
            hasLinearApiKey: res.status.connected,
            linearAuthStatus: res.status,
          });
        }
        onNotifyRef.current('已断开 Linear 授权连接', 'neutral');
        return true;
      }
      onNotifyRef.current(res.message || '断开 Linear 连接失败', 'crimson');
      return false;
    } catch (error: unknown) {
      if (mountedRef.current) {
        onNotifyRef.current(getErrorMessage(error, '断开 Linear 连接失败'), 'crimson');
      }
      return false;
    } finally {
      releaseLock(lockKey);
    }
  }, [acquireLock, api.maintenance, applySnapshot, releaseLock]);

  const listLinearTeams = useCallback(async (): Promise<{
    readonly ok: boolean;
    readonly teams: readonly MaintenanceLinearTeam[];
    readonly message?: string;
  }> => {
    try {
      const res = await api.maintenance.listLinearTeams();
      if (res.ok) {
        return { ok: true, teams: res.teams, ...(res.warning ? { message: res.warning } : {}) };
      }
      return { ok: false, teams: [], message: res.message };
    } catch (error: unknown) {
      return { ok: false, teams: [], message: getErrorMessage(error, '拉取 Linear 团队失败') };
    }
  }, [api.maintenance]);

  const linearAuthStatus: MaintenanceLinearAuthStatus = useMemo(() => {
    if (snapshot?.linearAuthStatus) {
      return snapshot.linearAuthStatus;
    }
    if (snapshot?.hasLinearApiKey) {
      return {
        connected: true,
        mode: 'api_key',
        accountLabel: 'Personal API Key',
        workspaceName: null,
        expiresAt: null,
        pendingOAuth: false,
      };
    }
    return {
      connected: false,
      mode: 'none',
      accountLabel: null,
      workspaceName: null,
      expiresAt: null,
      pendingOAuth: false,
    };
  }, [snapshot]);

  const openRepoFile = useCallback(
    async (projectId: string, filePath: string, reveal = false): Promise<void> => {
      try {
        const res = await api.maintenance.openRepoFile({ projectId, filePath, reveal });
        if (!res.ok && mountedRef.current) {
          onNotifyRef.current(res.message || '打开仓库文件失败', 'crimson');
        }
      } catch (error: unknown) {
        if (mountedRef.current) {
          onNotifyRef.current(getErrorMessage(error, '打开仓库文件失败'), 'crimson');
        }
      }
    },
    [api.maintenance],
  );

  const loadSyncRuns = useCallback(
    async (projectId: string): Promise<readonly MaintenanceSyncRun[]> => {
      try {
        const res = await api.maintenance.listSyncRuns({ projectId, limit: 30 });
        if (res.ok) {
          return res.runs;
        }
        return [];
      } catch {
        return [];
      }
    },
    [api.maintenance],
  );

  const dismissErrorBanner = useCallback((): void => {
    setErrorBanner(null);
  }, []);

  const selectedProject = useMemo<ProjectSummary | null>(() => {
    if (!snapshot || snapshot.projects.length === 0) {
      return null;
    }
    const targetId = selectedProjectId ?? snapshot.selectedProjectId;
    return snapshot.projects.find((p) => p.id === targetId) ?? snapshot.projects[0] ?? null;
  }, [selectedProjectId, snapshot]);

  const isSelectedProjectSyncing = useMemo<boolean>(() => {
    if (!snapshot || !selectedProject) {
      return false;
    }
    return (
      snapshot.syncActiveProjectIds.includes(selectedProject.id) ||
      selectedProject.lastSyncStatus === 'syncing'
    );
  }, [selectedProject, snapshot]);

  const selectedProjectSyncProgress = useMemo<MaintenanceSyncProgress | null>(() => {
    if (!selectedProject) return null;
    return syncProgressByProject[selectedProject.id] ?? null;
  }, [selectedProject, syncProgressByProject]);

  // Hydrate latest/active sync progress whenever selected project changes
  useEffect(() => {
    if (!selectedProject || !isActive) return;
    void loadSyncProgress(selectedProject.id);
  }, [isActive, loadSyncProgress, selectedProject?.id]);

  // Hydrate local Open API status when active
  useEffect(() => {
    if (!isActive) return;
    void loadOpenApiStatus();
  }, [isActive, loadOpenApiStatus]);

  return {
    snapshot,
    loading,
    switchingProject,
    errorBanner,
    dismissErrorBanner,
    selectedProject,
    selectedProjectId: selectedProject?.id ?? null,
    isSelectedProjectSyncing,
    selectedProjectSyncProgress,
    openApiStatus,
    busyKeys,
    refreshSnapshot,
    selectProject,
    addToToday,
    returnToBacklog,
    toggleTodayDone,
    toggleInProgress,
    ignoreItem,
    confirmSuspectedFixed,
    updateItemNotes,
    updateItemStandupLine,
    updateItemDetails,
    markItemDone,
    reopenItem,
    clearConflictNote,
    batchConfirmSuspectedFixed,
    deleteItem,
    reorderToday,
    handleCarryover,
    createQuickItem,
    copyStandup,
    copyPlainText,
    triggerSync,
    cancelSync,
    createProject,
    updateProject,
    deleteProject,
    importJsonFile,
    importJsonText,
    exportProjectJson,
    loadOpenApiStatus,
    setOpenApiEnabled,
    rotateOpenApiToken,
    syncAntigravityMcp,
    setLinearKey,
    linearAuthStatus,
    startLinearOAuth,
    cancelLinearOAuth,
    disconnectLinear,
    listLinearTeams,
    openRepoFile,
    loadSyncRuns,
    loadSyncProgress,
  };
}
