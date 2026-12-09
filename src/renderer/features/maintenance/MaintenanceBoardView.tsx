import {
  memo,
  useCallback,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import type {
  MaintenanceAiRunner,
  MaintenanceCategory,
  MaintenanceDeepAuditLens,
  MaintenanceItem,
} from '../../../shared/maintenance-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  type StatusTone,
} from '../../components/ui';
import { MaintenanceBacklogPane } from './MaintenanceBacklogPane';
import {
  MaintenanceDeepAuditModal,
  MaintenanceImportModal,
  MaintenanceProjectModal,
  type MaintenanceImportModalTab,
} from './MaintenanceModals';
import { MaintenanceSyncProgressModal } from './MaintenanceSyncProgressModal';
import { MaintenanceTodayPane } from './MaintenanceTodayPane';
import { MaintenanceTopBar, type BacklogFilterCounts } from './MaintenanceTopBar';
import {
  SOURCE_KIND_LABELS,
  buildMaintenanceHandoffPrompt,
  getLocalIsoDate,
  sortBacklogItems,
  type BacklogSortMode,
  type BacklogStatusFilter,
  type MaintenanceHandoffPayload,
} from './maintenance-ui-utils';
import { useMaintenanceStore } from './useMaintenanceStore';

export type { MaintenanceHandoffPayload };

export interface MaintenanceBoardViewProps {
  readonly api: SpacefoldDeskApi;
  readonly isActive?: boolean;
  readonly onHandoffToAi: (payload: MaintenanceHandoffPayload) => void | Promise<void>;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
  readonly onBadgeCountChange?: (count: number) => void;
}

function DualColumnSkeleton(): ReactElement {
  return (
    <div
      data-testid="maintenance-loading-skeleton"
      className="flex flex-1 min-h-0 overflow-hidden"
    >
      <div className="flex flex-[62] flex-col border-r border-[var(--sf-border-subtle)] bg-[var(--sf-im-backdrop)] p-5 space-y-3">
        <div className="h-4 w-32 sf-orb-pulse rounded-md bg-sf-recessed" />
        {[0, 1, 2, 3, 4].map((idx) => (
          <div
            key={idx}
            className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-3.5 space-y-2"
          >
            <div className="h-3.5 w-3/5 sf-orb-pulse rounded bg-sf-elevated" />
            <div className="h-3 w-4/5 sf-orb-pulse rounded bg-sf-elevated" />
          </div>
        ))}
      </div>
      <div className="flex flex-[38] min-w-[330px] max-w-[540px] flex-col bg-sf-surface p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="h-4 w-28 sf-orb-pulse rounded-md bg-sf-recessed" />
          <div className="h-7 w-24 sf-orb-pulse rounded-lg bg-sf-recessed" />
        </div>
        <div className="h-1 w-full sf-orb-pulse rounded-full bg-sf-recessed" />
        {[0, 1, 2].map((idx) => (
          <div
            key={idx}
            className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-3.5 space-y-2"
          >
            <div className="h-3.5 w-2/3 sf-orb-pulse rounded bg-sf-elevated" />
            <div className="h-3 w-1/3 sf-orb-pulse rounded bg-sf-elevated" />
          </div>
        ))}
      </div>
    </div>
  );
}

export const MaintenanceBoardView = memo(function MaintenanceBoardView({
  api,
  isActive = true,
  onHandoffToAi,
  onOpenExternalUrl,
  onNotify,
  onBadgeCountChange,
}: MaintenanceBoardViewProps): ReactElement {
  const store = useMaintenanceStore({
    api,
    isActive,
    onNotify,
    onBadgeCountChange,
  });

  const [statusFilter, setStatusFilter] = useState<BacklogStatusFilter>('open');
  const [sortMode, setSortMode] = useState<BacklogSortMode>('priority');
  const [categoryFilter, setCategoryFilter] = useState<MaintenanceCategory | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [projectModalMode, setProjectModalMode] = useState<'create' | 'edit' | null>(null);
  const [importModalTab, setImportModalTab] = useState<MaintenanceImportModalTab | null>(null);
  const [deepAuditModalOpen, setDeepAuditModalOpen] = useState<boolean>(false);
  const [progressModalOpen, setProgressModalOpen] = useState<boolean>(false);
  const [openImportAfterCreate, setOpenImportAfterCreate] = useState<boolean>(false);
  const [dismissedSyncErrorKey, setDismissedSyncErrorKey] = useState<string | null>(null);

  const {
    createProject,
    updateProject,
    selectProject,
    refreshSnapshot,
    triggerSync,
    cancelSync,
    loadSyncProgress,
    loadOpenApiStatus,
    dismissErrorBanner,
    errorBanner,
    selectedProject,
    openApiStatus,
  } = store;

  const selectedProjectRef = useRef(selectedProject);
  selectedProjectRef.current = selectedProject;
  const openApiStatusRef = useRef(openApiStatus);
  openApiStatusRef.current = openApiStatus;

  const projectItems = useMemo(() => {
    if (!store.snapshot || !store.selectedProject) {
      return [];
    }
    return store.snapshot.items.filter((item) => item.projectId === store.selectedProject!.id);
  }, [store.selectedProject, store.snapshot]);

  const projectTodayItems = useMemo(() => {
    if (!store.snapshot || !store.selectedProject) {
      return [];
    }
    return store.snapshot.todayItems.filter(
      (item) => item.projectId === store.selectedProject!.id,
    );
  }, [store.selectedProject, store.snapshot]);

  const projectCarryoverItems = useMemo(() => {
    if (!store.snapshot || !store.selectedProject) {
      return [];
    }
    return store.snapshot.carryoverItems.filter(
      (item) => item.projectId === store.selectedProject!.id,
    );
  }, [store.selectedProject, store.snapshot]);

  const filterCounts = useMemo<BacklogFilterCounts>(() => {
    let open = 0;
    let p0 = 0;
    let suspectedFixed = 0;
    let done = 0;
    let ignored = 0;
    for (const item of projectItems) {
      if (item.status === 'done') {
        done += 1;
        continue;
      }
      if (item.status === 'ignored') {
        ignored += 1;
        continue;
      }
      open += 1;
      if (item.priority === 'P0') {
        p0 += 1;
      }
      if (item.resolutionHint === 'suspected_fixed') {
        suspectedFixed += 1;
      }
    }
    return {
      open,
      p0,
      suspected_fixed: suspectedFixed,
      done,
      ignored,
    };
  }, [projectItems]);

  const filteredBacklogItems = useMemo(() => {
    const query = deferredSearchQuery.trim().toLowerCase();
    const matched = projectItems.filter((item) => {
      switch (statusFilter) {
        case 'open':
          if (item.status === 'done' || item.status === 'ignored') return false;
          break;
        case 'p0':
          if (item.status === 'done' || item.status === 'ignored' || item.priority !== 'P0') {
            return false;
          }
          break;
        case 'suspected_fixed':
          if (
            item.status === 'done' ||
            item.status === 'ignored' ||
            item.resolutionHint !== 'suspected_fixed'
          ) {
            return false;
          }
          break;
        case 'done':
          if (item.status !== 'done') return false;
          break;
        case 'ignored':
          if (item.status !== 'ignored') return false;
          break;
      }

      if (categoryFilter && item.category !== categoryFilter) {
        return false;
      }

      if (query.length > 0) {
        const haystack = [
          item.title,
          item.standupLine,
          item.summary,
          item.notes ?? '',
          item.conflictNote ?? '',
          item.externalIssueKey ?? '',
          item.sourceKind,
          SOURCE_KIND_LABELS[item.sourceKind],
          ...item.files,
          ...item.tags,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(query)) {
          return false;
        }
      }
      return true;
    });
    return sortBacklogItems(matched, sortMode);
  }, [categoryFilter, deferredSearchQuery, projectItems, sortMode, statusFilter]);

  const hasActiveFilter =
    statusFilter !== 'open' || categoryFilter !== null || searchQuery.trim().length > 0;

  const handleClearFilters = useCallback((): void => {
    setStatusFilter('open');
    setCategoryFilter(null);
    setSearchQuery('');
  }, []);

  const handleOpenAddProjectModal = useCallback((): void => {
    setOpenImportAfterCreate(false);
    setProjectModalMode('create');
  }, []);

  const handleOpenImportFromEmpty = useCallback((): void => {
    setOpenImportAfterCreate(true);
    setProjectModalMode('create');
  }, []);

  const handleOpenSettingsModal = useCallback((): void => {
    setOpenImportAfterCreate(false);
    setProjectModalMode('edit');
  }, []);

  const handleCloseProjectModal = useCallback((): void => {
    setProjectModalMode(null);
    setOpenImportAfterCreate(false);
  }, []);

  const handleOpenImportModal = useCallback((): void => {
    void loadOpenApiStatus();
    setImportModalTab('import');
  }, [loadOpenApiStatus]);

  const handleOpenOpenApiModal = useCallback((): void => {
    void loadOpenApiStatus();
    setImportModalTab('open_api');
  }, [loadOpenApiStatus]);

  const handleCloseImportModal = useCallback((): void => {
    setImportModalTab(null);
  }, []);

  const handleCreateProject = useCallback(
    async (input: Parameters<typeof createProject>[0]) => {
      const created = await createProject(input);
      if (created && openImportAfterCreate) {
        setOpenImportAfterCreate(false);
        setImportModalTab('import');
      }
      return created;
    },
    [createProject, openImportAfterCreate],
  );

  const handleSelectProject = useCallback(
    (projectId: string): void => {
      setProgressModalOpen(false);
      setDeepAuditModalOpen(false);
      void selectProject(projectId);
    },
    [selectProject],
  );

  const handleRetryLoad = useCallback((): void => {
    void refreshSnapshot();
  }, [refreshSnapshot]);

  const handleTriggerSync = useCallback((): void => {
    const currentProject = selectedProjectRef.current;
    if (currentProject) {
      void triggerSync(currentProject.id, 'incremental');
    }
  }, [triggerSync]);

  const handleTriggerDeepSync = useCallback((): void => {
    if (!selectedProjectRef.current) {
      return;
    }
    setProgressModalOpen(false);
    setDeepAuditModalOpen(true);
  }, []);

  const handleCloseDeepAuditModal = useCallback((): void => {
    setDeepAuditModalOpen(false);
  }, []);

  const handleSubmitDeepAudit = useCallback(
    async (options: {
      readonly focusOverride: string | null;
      readonly saveAsProjectFocus: boolean;
      readonly aiRunnerOverride: Exclude<MaintenanceAiRunner, 'none'> | null;
      readonly auditLens: MaintenanceDeepAuditLens;
    }): Promise<boolean> => {
      const currentProject = selectedProjectRef.current;
      if (!currentProject) {
        return false;
      }
      const needProjectPatch =
        options.aiRunnerOverride !== null ||
        (options.saveAsProjectFocus && Boolean(options.focusOverride));
      if (needProjectPatch) {
        const updated = await updateProject({
          projectId: currentProject.id,
          ...(options.aiRunnerOverride !== null ? { aiRunner: options.aiRunnerOverride } : {}),
          ...(options.saveAsProjectFocus && options.focusOverride
            ? { reviewFocus: options.focusOverride }
            : {}),
        });
        if (!updated) {
          return false;
        }
      }
      const started = await triggerSync(currentProject.id, 'deep', {
        focusOverride: options.focusOverride,
        auditLens: options.auditLens,
      });
      if (started) {
        setProgressModalOpen(true);
      }
      return started;
    },
    [triggerSync, updateProject],
  );

  const handleOpenSyncProgress = useCallback((): void => {
    const currentProject = selectedProjectRef.current;
    if (currentProject) {
      void loadSyncProgress(currentProject.id);
    }
    setDeepAuditModalOpen(false);
    setProgressModalOpen(true);
  }, [loadSyncProgress]);

  const handleCloseSyncProgress = useCallback((): void => {
    setProgressModalOpen(false);
  }, []);

  const handleContinueDeepAudit = useCallback(
    async (options: {
      readonly continueFromRunId: string;
      readonly focusOverride: string | null;
      readonly auditLens: MaintenanceDeepAuditLens;
      readonly aiRunnerOverride: Exclude<MaintenanceAiRunner, 'none'> | null;
    }): Promise<boolean> => {
      const currentProject = selectedProjectRef.current;
      if (!currentProject) {
        return false;
      }
      if (options.aiRunnerOverride !== null) {
        const updated = await updateProject({
          projectId: currentProject.id,
          aiRunner: options.aiRunnerOverride,
        });
        if (!updated) {
          return false;
        }
      }
      return triggerSync(currentProject.id, 'deep', {
        focusOverride: options.focusOverride,
        auditLens: options.auditLens,
        continueFromRunId: options.continueFromRunId,
      });
    },
    [triggerSync, updateProject],
  );

  const handleCancelSync = useCallback((): void => {
    const currentProject = selectedProjectRef.current;
    if (currentProject) {
      void cancelSync(currentProject.id);
    }
  }, [cancelSync]);

  const handleHandoffItemToAi = useCallback(
    (item: MaintenanceItem): void => {
      const currentProject = selectedProjectRef.current;
      const apiStatus = openApiStatusRef.current;
      const prompt = buildMaintenanceHandoffPrompt(currentProject, item, {
        openApiRunning: apiStatus?.running ?? false,
        discoveryFilePath: apiStatus?.discoveryFilePath,
      });
      void onHandoffToAi({
        project: currentProject,
        item,
        prompt,
      });
    },
    [onHandoffToAi],
  );

  const projectSyncErrorKey =
    selectedProject &&
    selectedProject.lastSyncStatus === 'error' &&
    selectedProject.lastSyncError
      ? `${selectedProject.id}:${selectedProject.lastSyncError}`
      : null;

  const visibleSyncError =
    errorBanner ??
    (projectSyncErrorKey && projectSyncErrorKey !== dismissedSyncErrorKey
      ? selectedProject?.lastSyncError ?? null
      : null);

  const handleDismissBanner = useCallback((): void => {
    if (errorBanner) {
      dismissErrorBanner();
    } else if (projectSyncErrorKey) {
      setDismissedSyncErrorKey(projectSyncErrorKey);
    }
  }, [dismissErrorBanner, errorBanner, projectSyncErrorKey]);

  const projects = store.snapshot?.projects ?? [];
  const todayDate = store.snapshot?.todayDate ?? getLocalIsoDate();
  const syncBusy = selectedProject
    ? store.busyKeys.has(`sync:${selectedProject.id}`) ||
      store.busyKeys.has(`cancelSync:${selectedProject.id}`)
    : false;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--sf-im-backdrop)]">
      {/* Top Toolbar */}
      <MaintenanceTopBar
        projects={projects}
        selectedProject={selectedProject}
        statusFilter={statusFilter}
        categoryFilter={categoryFilter}
        searchQuery={searchQuery}
        counts={filterCounts}
        syncing={store.isSelectedProjectSyncing}
        syncBusy={syncBusy}
        syncProgress={store.selectedProjectSyncProgress}
        openApiRunning={openApiStatus?.running ?? false}
        onSelectProject={handleSelectProject}
        onSelectStatusFilter={setStatusFilter}
        onSelectCategoryFilter={setCategoryFilter}
        onChangeSearchQuery={setSearchQuery}
        onTriggerSync={handleTriggerSync}
        onTriggerDeepSync={handleTriggerDeepSync}
        onCancelSync={handleCancelSync}
        onOpenSyncProgress={handleOpenSyncProgress}
        onOpenImportModal={handleOpenImportModal}
        onOpenOpenApiModal={handleOpenOpenApiModal}
        onOpenAddProjectModal={handleOpenAddProjectModal}
        onOpenSettingsModal={handleOpenSettingsModal}
      />

      {/* Non-destructive Dismissible Sync / Load Error Banner */}
      {visibleSyncError && store.snapshot ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-5 py-2 text-xs text-sf-crimson"
        >
          <div className="flex min-w-0 items-center gap-2">
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span className="truncate">{visibleSyncError}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {store.errorBanner ? (
              <SpacefoldButton
                variant="secondary"
                size="xs"
                onClick={handleRetryLoad}
              >
                重新加载
              </SpacefoldButton>
            ) : selectedProject ? (
              <SpacefoldButton
                variant="secondary"
                size="xs"
                onClick={handleTriggerSync}
              >
                重试同步
              </SpacefoldButton>
            ) : (
              <SpacefoldButton
                variant="secondary"
                size="xs"
                onClick={handleRetryLoad}
              >
                重新加载
              </SpacefoldButton>
            )}
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="closeX"
              aria-label="关闭错误提示"
              onClick={handleDismissBanner}
            />
          </div>
        </div>
      ) : null}

      {/* Main Content Area: Full 4 States (Loading skeleton / Load error / 0-project bare empty / Normal 2-column) */}
      {store.loading && !store.snapshot ? (
        <DualColumnSkeleton />
      ) : !store.snapshot && store.errorBanner ? (
        <div className="flex flex-1 min-h-0 flex-col items-center justify-center bg-[var(--sf-im-backdrop)] px-6">
          <EmptyErrorState
            kind="error"
            variant="bare"
            glyph="warning"
            title="加载维护看板失败"
            description={store.errorBanner}
            actions={
              <SpacefoldButton
                variant="primary"
                size="sm"
                icon="orbitalSync"
                onClick={handleRetryLoad}
              >
                重新加载
              </SpacefoldButton>
            }
          />
        </div>
      ) : projects.length === 0 ? (
        <div className="flex flex-1 min-h-0 flex-col items-center justify-center bg-[var(--sf-im-backdrop)] px-6">
          <EmptyErrorState
            kind="empty"
            variant="bare"
            glyph="maintenanceBoard"
            title="还没有接入维护仓库"
            description="添加任意本地 Git 仓库即可自动追踪代码演进、核销已解决项、检测协作冲突，并一键生成今日早会安排。"
            actions={
              <>
                <SpacefoldButton
                  variant="primary"
                  size="sm"
                  icon="plus"
                  onClick={handleOpenAddProjectModal}
                >
                  添加 Git 仓库
                </SpacefoldButton>
                <SpacefoldButton
                  variant="secondary"
                  size="sm"
                  icon="fileUpload"
                  onClick={handleOpenImportFromEmpty}
                >
                  导入 JSON 清单
                </SpacefoldButton>
              </>
            }
          />
        </div>
      ) : selectedProject ? (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          <MaintenanceBacklogPane
            projectId={selectedProject.id}
            items={filteredBacklogItems}
            totalProjectItemsCount={projectItems.length}
            todayDate={todayDate}
            statusFilter={statusFilter}
            sortMode={sortMode}
            hasActiveFilter={hasActiveFilter}
            busyKeys={store.busyKeys}
            onChangeSortMode={setSortMode}
            onClearFilters={handleClearFilters}
            onCreateItem={store.createQuickItem}
            onAddToToday={store.addToToday}
            onIgnoreItem={store.ignoreItem}
            onConfirmSuspectedFixed={store.confirmSuspectedFixed}
            onBatchConfirmSuspectedFixed={store.batchConfirmSuspectedFixed}
            onMarkItemDone={store.markItemDone}
            onReopenItem={store.reopenItem}
            onClearConflictNote={store.clearConflictNote}
            onUpdateStandupLine={store.updateItemStandupLine}
            onUpdateItemDetails={store.updateItemDetails}
            onUpdateNotes={store.updateItemNotes}
            onDeleteItem={store.deleteItem}
            onOpenRepoFile={store.openRepoFile}
            onOpenExternalUrl={onOpenExternalUrl}
            onHandoffToAi={handleHandoffItemToAi}
            onOpenImportModal={handleOpenImportModal}
          />

          <MaintenanceTodayPane
            projectId={selectedProject.id}
            projectName={selectedProject.name}
            todayDate={todayDate}
            todayItems={projectTodayItems}
            allProjectItems={projectItems}
            carryoverItems={projectCarryoverItems}
            busyKeys={store.busyKeys}
            onToggleDone={store.toggleTodayDone}
            onToggleInProgress={store.toggleInProgress}
            onReorderToday={store.reorderToday}
            onReturnToBacklog={store.returnToBacklog}
            onCarryover={store.handleCarryover}
            onCreateQuickItem={store.createQuickItem}
            onCopyStandup={store.copyStandup}
            onCopyPlainText={store.copyPlainText}
            onUpdateStandupLine={store.updateItemStandupLine}
            onOpenRepoFile={store.openRepoFile}
            onOpenExternalUrl={onOpenExternalUrl}
            onHandoffToAi={handleHandoffItemToAi}
          />
        </div>
      ) : null}

      {/* Add / Edit Project & Sync Settings Modal */}
      {projectModalMode ? (
        <MaintenanceProjectModal
          api={api}
          mode={projectModalMode}
          project={projectModalMode === 'edit' ? selectedProject : null}
          hasLinearApiKey={store.snapshot?.hasLinearApiKey ?? false}
          linearAuthStatus={store.linearAuthStatus}
          busy={
            store.busyKeys.has('project:save') ||
            (selectedProject ? store.busyKeys.has(`project:delete:${selectedProject.id}`) : false)
          }
          linearKeyBusy={store.busyKeys.has('linear:key')}
          linearOAuthBusy={store.busyKeys.has('linear:oauth')}
          syncBusy={syncBusy}
          onCreateProject={handleCreateProject}
          onUpdateProject={store.updateProject}
          onDeleteProject={store.deleteProject}
          onSetLinearKey={store.setLinearKey}
          onStartLinearOAuth={store.startLinearOAuth}
          onCancelLinearOAuth={store.cancelLinearOAuth}
          onDisconnectLinear={store.disconnectLinear}
          onListLinearTeams={store.listLinearTeams}
          onTriggerSync={store.triggerSync}
          onLoadSyncRuns={store.loadSyncRuns}
          onClose={handleCloseProjectModal}
        />
      ) : null}

      {/* JSON Import & Open API Modal */}
      {importModalTab && (selectedProject || importModalTab === 'open_api') ? (
        <MaintenanceImportModal
          project={selectedProject}
          initialTab={importModalTab}
          busy={store.busyKeys.has('import:json')}
          previewBusy={store.busyKeys.has('import:preview')}
          exportBusy={store.busyKeys.has('export:json')}
          openApiStatus={openApiStatus}
          openApiBusy={
            store.busyKeys.has('openapi:toggle') ||
            store.busyKeys.has('openapi:rotate') ||
            store.busyKeys.has('openapi:agy-mcp')
          }
          onImportJsonFile={store.importJsonFile}
          onImportJsonText={store.importJsonText}
          onExportJson={store.exportProjectJson}
          onCopyPlainText={store.copyPlainText}
          onSetOpenApiEnabled={store.setOpenApiEnabled}
          onRotateOpenApiToken={store.rotateOpenApiToken}
          onSyncAntigravityMcp={store.syncAntigravityMcp}
          onClose={handleCloseImportModal}
        />
      ) : null}

      {/* Deep Audit Direction Modal */}
      {deepAuditModalOpen && selectedProject ? (
        <MaintenanceDeepAuditModal
          project={selectedProject}
          busy={syncBusy || store.busyKeys.has('project:save')}
          onSubmit={handleSubmitDeepAudit}
          onClose={handleCloseDeepAuditModal}
        />
      ) : null}

      {/* Live Sync Progress & Iterative Continuation Modal */}
      {progressModalOpen && selectedProject ? (
        <MaintenanceSyncProgressModal
          project={selectedProject}
          progress={store.selectedProjectSyncProgress}
          syncing={store.isSelectedProjectSyncing}
          allProjectItems={projectItems}
          todayDate={todayDate}
          busyKeys={store.busyKeys}
          onClose={handleCloseSyncProgress}
          onCancelSync={handleCancelSync}
          onAddToToday={store.addToToday}
          onIgnoreItem={store.ignoreItem}
          onContinueDeepAudit={handleContinueDeepAudit}
        />
      ) : null}
    </div>
  );
});
