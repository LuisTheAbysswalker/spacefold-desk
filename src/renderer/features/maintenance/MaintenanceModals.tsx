import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from 'react';
import type {
  MaintenanceAiRunner,
  MaintenanceCreateProjectInput,
  MaintenanceDeepAuditLens,
  MaintenanceImportDedupMode,
  MaintenanceImportResult,
  MaintenanceLinearAuthResult,
  MaintenanceLinearAuthStatus,
  MaintenanceLinearTeam,
  MaintenanceOpenApiStatus,
  MaintenanceSyncMode,
  MaintenanceSyncRun,
  MaintenanceTrackerType,
  MaintenanceUpdateProjectInput,
  ProjectSummary,
} from '../../../shared/maintenance-types';
import type { SlackAgyConfigInput, SpacefoldDeskApi } from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldModal,
  StatusPill,
} from '../../components/ui';
import { AgyModelEffortPicker } from '../slack/AgyModelEffortPicker';
import {
  AI_RUNNER_OPTIONS,
  TRACKER_OPTIONS,
  buildAgentJsonFormatPrompt,
  buildAntigravitySyncPrompt,
  buildMcpHttpConfigSnippet,
  buildMcpStdioConfigSnippet,
  buildOpenApiCurlSnippet,
  encodeAgyModelAndEffort,
  formatIsoRelativeTime,
  parseAgyModelAndEffort,
} from './maintenance-ui-utils';

export interface MaintenanceProjectModalProps {
  readonly api: SpacefoldDeskApi;
  readonly mode: 'create' | 'edit';
  readonly project: ProjectSummary | null;
  readonly hasLinearApiKey: boolean;
  readonly linearAuthStatus: MaintenanceLinearAuthStatus;
  readonly busy: boolean;
  readonly linearKeyBusy: boolean;
  readonly linearOAuthBusy: boolean;
  readonly syncBusy: boolean;
  readonly onCreateProject: (input: MaintenanceCreateProjectInput) => Promise<ProjectSummary | null>;
  readonly onUpdateProject: (input: MaintenanceUpdateProjectInput) => Promise<ProjectSummary | null>;
  readonly onDeleteProject: (projectId: string, projectName: string) => Promise<boolean>;
  readonly onSetLinearKey: (apiKey: string | null) => Promise<boolean>;
  readonly onStartLinearOAuth: () => Promise<MaintenanceLinearAuthResult>;
  readonly onCancelLinearOAuth: () => Promise<void>;
  readonly onDisconnectLinear: () => Promise<boolean>;
  readonly onListLinearTeams: () => Promise<{
    readonly ok: boolean;
    readonly teams: readonly MaintenanceLinearTeam[];
    readonly message?: string;
  }>;
  readonly onTriggerSync: (projectId: string, mode: MaintenanceSyncMode) => Promise<boolean>;
  readonly onLoadSyncRuns: (projectId: string) => Promise<readonly MaintenanceSyncRun[]>;
  readonly onClose: () => void;
}

type ProjectModalTab = 'settings' | 'history';

const SUGGESTED_CRON_TIMES: readonly string[] = [
  '08:30',
  '18:00',
  '13:30',
  '21:00',
  '10:30',
  '15:30',
  '20:00',
  '07:30',
  '12:00',
  '16:30',
  '22:00',
  '09:30',
];

const WEEKDAY_OPTIONS = [
  { day: 1, short: '一', full: '周一' },
  { day: 2, short: '二', full: '周二' },
  { day: 3, short: '三', full: '周三' },
  { day: 4, short: '四', full: '周四' },
  { day: 5, short: '五', full: '周五' },
  { day: 6, short: '六', full: '周六' },
  { day: 0, short: '日', full: '周日' },
] as const;

const DEFAULT_WORKDAYS: readonly number[] = [1, 2, 3, 4, 5];
const ALL_WEEKDAYS: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

interface EditableCronSlot {
  readonly id: number;
  readonly value: string;
}

function pickNextCronSlotValue(existing: readonly string[]): string {
  for (const candidate of SUGGESTED_CRON_TIMES) {
    if (!existing.includes(candidate)) {
      return candidate;
    }
  }
  for (let h = 0; h < 24; h += 1) {
    const candidate = `${String(h).padStart(2, '0')}:00`;
    if (!existing.includes(candidate)) {
      return candidate;
    }
  }
  return '09:00';
}

function isExactWorkdays(days: readonly number[]): boolean {
  const unique = new Set(days);
  return unique.size === 5 && [1, 2, 3, 4, 5].every((d) => unique.has(d));
}

function formatSyncDaysSummary(days: readonly number[]): string {
  const set = new Set(days);
  if (set.size === 7) return '每天';
  if (isExactWorkdays(days)) return '工作日（周一至周五）';
  if (set.size === 2 && set.has(0) && set.has(6)) return '仅周末（周六、周日）';
  const hasMonToFri = [1, 2, 3, 4, 5].every((d) => set.has(d));
  if (hasMonToFri) {
    const extras: string[] = [];
    if (set.has(6)) extras.push('周六');
    if (set.has(0)) extras.push('周日');
    return extras.length > 0 ? `周一至周五、${extras.join('、')}` : '工作日（周一至周五）';
  }
  return WEEKDAY_OPTIONS.filter((opt) => set.has(opt.day))
    .map((opt) => opt.full)
    .join('、');
}

function deriveSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 64);
}

function syncRunStatusTone(
  status: MaintenanceSyncRun['status'],
): 'emerald' | 'crimson' | 'amber' | 'neutral' {
  switch (status) {
    case 'ok':
      return 'emerald';
    case 'error':
      return 'crimson';
    case 'running':
      return 'amber';
    case 'canceled':
      return 'neutral';
  }
}

function syncRunStatusLabel(status: MaintenanceSyncRun['status']): string {
  switch (status) {
    case 'ok':
      return '成功';
    case 'error':
      return '失败';
    case 'running':
      return '运行中';
    case 'canceled':
      return '已取消';
  }
}

function syncModeLabel(mode: MaintenanceSyncRun['mode']): string {
  switch (mode) {
    case 'incremental':
      return '增量同步';
    case 'verify_only':
      return '仅核销验证';
    case 'deep':
      return '全仓深挖';
  }
}

export const MaintenanceProjectModal = memo(function MaintenanceProjectModal({
  api,
  mode,
  project,
  hasLinearApiKey,
  linearAuthStatus,
  busy,
  linearKeyBusy,
  linearOAuthBusy,
  syncBusy,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onSetLinearKey,
  onStartLinearOAuth,
  onCancelLinearOAuth,
  onDisconnectLinear,
  onListLinearTeams,
  onTriggerSync,
  onLoadSyncRuns,
  onClose,
}: MaintenanceProjectModalProps): ReactElement {
  const isEdit = mode === 'edit' && project !== null;
  const [activeTab, setActiveTab] = useState<ProjectModalTab>('settings');
  const [name, setName] = useState<string>(isEdit ? project.name : '');
  const [slug, setSlug] = useState<string>(isEdit ? project.slug : '');
  const [repoPath, setRepoPath] = useState<string>(isEdit ? project.repoPath : '');
  const [defaultBranch, setDefaultBranch] = useState<string>(
    isEdit ? project.defaultBranch : 'main',
  );
  const [syncEnabled, setSyncEnabled] = useState<boolean>(isEdit ? project.syncEnabled : true);
  const nextSlotIdRef = useRef<number>(1);
  const [cronSlots, setCronSlots] = useState<EditableCronSlot[]>(() => {
    const initial = isEdit
      ? Array.from(
          new Set(
            project.syncCronTimes.length > 0 ? project.syncCronTimes : [project.syncCronTime],
          ),
        ).sort()
      : ['08:30'];
    return initial.map((value) => ({ id: nextSlotIdRef.current++, value }));
  });
  const [syncDaysOfWeek, setSyncDaysOfWeek] = useState<number[]>(() => {
    if (isEdit) {
      if (project.syncDaysOfWeek && project.syncDaysOfWeek.length > 0) {
        return Array.from(new Set(project.syncDaysOfWeek)).sort((a, b) => a - b);
      }
      return project.syncWeekdaysOnly ? [...DEFAULT_WORKDAYS] : [...ALL_WEEKDAYS];
    }
    return [...DEFAULT_WORKDAYS];
  });
  const [cronDayHint, setCronDayHint] = useState<string | null>(null);

  const hasDuplicateCronSlots =
    new Set(cronSlots.map((slot) => slot.value.trim())).size < cronSlots.length;

  const handleAddCronSlot = useCallback((): void => {
    setValidationError(null);
    setCronSlots((prev) => {
      if (prev.length >= 12) return prev;
      const nextVal = pickNextCronSlotValue(prev.map((slot) => slot.value));
      return [...prev, { id: nextSlotIdRef.current++, value: nextVal }];
    });
  }, []);

  const handleChangeCronSlot = useCallback((slotId: number, nextValue: string): void => {
    setValidationError(null);
    setCronSlots((prev) =>
      prev.map((slot) => (slot.id === slotId ? { ...slot, value: nextValue } : slot)),
    );
  }, []);

  const handleRemoveCronSlot = useCallback((slotId: number): void => {
    setCronSlots((prev) => {
      if (prev.length <= 1) return prev;
      return prev.filter((slot) => slot.id !== slotId);
    });
  }, []);

  const handleToggleSyncDay = useCallback((day: number): void => {
    setValidationError(null);
    setSyncDaysOfWeek((prev) => {
      if (prev.includes(day)) {
        if (prev.length <= 1) {
          setCronDayHint('至少保留 1 天；如需暂停请取消勾选「启用定时」');
          return prev;
        }
        setCronDayHint(null);
        return prev.filter((d) => d !== day);
      }
      setCronDayHint(null);
      return [...prev, day].sort((a, b) => a - b);
    });
  }, []);
  const [aiRunner, setAiRunner] = useState<MaintenanceAiRunner>(
    isEdit ? project.aiRunner : 'none',
  );
  const [modelByRunner, setModelByRunner] = useState<Partial<Record<MaintenanceAiRunner, string>>>(
    () => (isEdit && project.aiModel ? { [project.aiRunner]: project.aiModel } : {}),
  );
  const aiModel = modelByRunner[aiRunner] ?? '';
  const setAiModel = useCallback(
    (nextModel: string): void => {
      setModelByRunner((prev) => ({ ...prev, [aiRunner]: nextModel }));
    },
    [aiRunner],
  );
  const [reviewFocus, setReviewFocus] = useState<string>(
    isEdit ? (project.reviewFocus ?? '') : '',
  );
  const [trackerType, setTrackerType] = useState<MaintenanceTrackerType>(
    isEdit ? project.trackerType : 'none',
  );
  const [trackerTeamKey, setTrackerTeamKey] = useState<string>(
    isEdit ? (project.trackerTeamKey ?? '') : '',
  );
  const [linearKeyInput, setLinearKeyInput] = useState<string>('');
  const [showManualLinearKey, setShowManualLinearKey] = useState<boolean>(
    linearAuthStatus.mode === 'api_key',
  );
  const [linearTeams, setLinearTeams] = useState<readonly MaintenanceLinearTeam[]>([]);
  const [loadingLinearTeams, setLoadingLinearTeams] = useState<boolean>(false);
  const [linearTeamsError, setLinearTeamsError] = useState<string | null>(null);
  const skipNextAutoTeamFetchRef = useRef<boolean>(false);
  const teamsReqSeqRef = useRef<number>(0);
  const validationErrorRef = useRef<HTMLDivElement | null>(null);
  const modalMountedRef = useRef<boolean>(true);
  useEffect(() => {
    modalMountedRef.current = true;
    return () => {
      modalMountedRef.current = false;
    };
  }, []);
  const linearConnected = linearAuthStatus.connected || hasLinearApiKey;
  const isLinearOAuthPending = linearOAuthBusy || linearAuthStatus.pendingOAuth;
  const isLinearOAuthPendingRef = useRef<boolean>(isLinearOAuthPending);
  isLinearOAuthPendingRef.current = isLinearOAuthPending;
  const [pickingDir, setPickingDir] = useState<boolean>(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);

  const [runs, setRuns] = useState<readonly MaintenanceSyncRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState<boolean>(false);
  const editProjectId = isEdit ? project.id : null;

  const handleRequestClose = useCallback((): void => {
    if (isLinearOAuthPendingRef.current) {
      void onCancelLinearOAuth();
    }
    onClose();
  }, [onCancelLinearOAuth, onClose]);

  useEffect(() => {
    if (validationError && validationErrorRef.current) {
      validationErrorRef.current.scrollIntoView?.({ block: 'nearest' });
    }
  }, [validationError]);

  useEffect(() => {
    if (!editProjectId || activeTab !== 'history') {
      return;
    }
    let active = true;
    setLoadingRuns(true);
    void onLoadSyncRuns(editProjectId).then((list) => {
      if (active && modalMountedRef.current) {
        setRuns(list);
        setLoadingRuns(false);
      }
    });
    return () => {
      active = false;
    };
  }, [activeTab, editProjectId, onLoadSyncRuns]);

  const handlePickRepoDir = useCallback(async (): Promise<void> => {
    if (pickingDir) {
      return;
    }
    setPickingDir(true);
    setValidationError(null);
    try {
      const picked = await api.maintenance.pickRepoDir();
      if (!modalMountedRef.current) return;
      if (!picked.canceled) {
        setRepoPath(picked.repoPath);
        if (!name.trim()) {
          setName(picked.name);
        }
        if (!slug.trim()) {
          setSlug(deriveSlug(picked.name));
        }
        setDefaultBranch(picked.defaultBranch || 'main');
        if (!isEdit && picked.suggestedTrackerType !== 'none') {
          setTrackerType(picked.suggestedTrackerType);
        }
        if (!picked.isGitRepo) {
          setValidationError('所选目录未检测到 .git 仓库，仍可添加但自动 Git 同步将跳过。');
        }
      }
    } finally {
      if (modalMountedRef.current) {
        setPickingDir(false);
      }
    }
  }, [api.maintenance, isEdit, name, pickingDir, slug]);

  const parsedAgy = parseAgyModelAndEffort(aiModel);
  const handleAgyModelChange = useCallback((input: SlackAgyConfigInput): void => {
    setModelByRunner((prev) => ({
      ...prev,
      agy: encodeAgyModelAndEffort(input.model, input.effort),
    }));
  }, []);

  const loadLinearTeamsList = useCallback(async (): Promise<void> => {
    const reqSeq = ++teamsReqSeqRef.current;
    setLoadingLinearTeams(true);
    setLinearTeamsError(null);
    const res = await onListLinearTeams();
    if (!modalMountedRef.current || teamsReqSeqRef.current !== reqSeq) return;
    setLoadingLinearTeams(false);
    if (res.ok) {
      setLinearTeams(res.teams);
      setLinearTeamsError(res.message ?? null);
    } else {
      setLinearTeamsError(res.message ?? '拉取 Linear 团队失败');
    }
  }, [onListLinearTeams]);

  useEffect(() => {
    if (!linearConnected) {
      teamsReqSeqRef.current += 1;
      setLinearTeams([]);
      setLinearTeamsError(null);
      setLoadingLinearTeams(false);
      return;
    }
    if (trackerType !== 'linear') {
      return;
    }
    if (skipNextAutoTeamFetchRef.current) {
      skipNextAutoTeamFetchRef.current = false;
      return;
    }
    const reqSeq = ++teamsReqSeqRef.current;
    setLoadingLinearTeams(true);
    setLinearTeamsError(null);
    void onListLinearTeams().then((res) => {
      if (!modalMountedRef.current || teamsReqSeqRef.current !== reqSeq) return;
      setLoadingLinearTeams(false);
      if (res.ok) {
        setLinearTeams(res.teams);
        setLinearTeamsError(res.message ?? null);
      } else {
        setLinearTeamsError(res.message ?? '拉取 Linear 团队失败');
      }
    });
    return () => {
      teamsReqSeqRef.current += 1;
    };
  }, [linearConnected, onListLinearTeams, trackerType]);

  const handleStartOAuthLogin = useCallback(async (): Promise<void> => {
    setLinearTeamsError(null);
    const res = await onStartLinearOAuth();
    if (!modalMountedRef.current) return;
    if (res.ok && res.teams && res.teams.length > 0) {
      skipNextAutoTeamFetchRef.current = true;
      teamsReqSeqRef.current += 1;
      setLinearTeams(res.teams);
      if (!trackerTeamKey.trim() && res.teams.length === 1 && res.teams[0]) {
        setTrackerTeamKey(res.teams[0].key);
      }
    }
  }, [onStartLinearOAuth, trackerTeamKey]);

  const handleDisconnectLinear = useCallback(async (): Promise<void> => {
    const ok = await onDisconnectLinear();
    if (!modalMountedRef.current) return;
    if (ok) {
      teamsReqSeqRef.current += 1;
      setLinearTeams([]);
      setLinearTeamsError(null);
      setLinearKeyInput('');
    }
  }, [onDisconnectLinear]);

  const handleSaveLinearKey = useCallback(async (): Promise<void> => {
    const trimmed = linearKeyInput.trim();
    if (!trimmed) {
      return;
    }
    const wasConnected = linearConnected;
    const ok = await onSetLinearKey(trimmed);
    if (!modalMountedRef.current) return;
    if (ok) {
      setLinearKeyInput('');
      if (wasConnected) {
        void loadLinearTeamsList();
      }
    }
  }, [linearConnected, linearKeyInput, loadLinearTeamsList, onSetLinearKey]);

  const handleClearLinearKey = useCallback(async (): Promise<void> => {
    const ok = await onSetLinearKey(null);
    if (!modalMountedRef.current) return;
    if (ok) {
      teamsReqSeqRef.current += 1;
      setLinearTeams([]);
      setLinearTeamsError(null);
    }
  }, [onSetLinearKey]);

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      const trimmedName = name.trim();
      const trimmedPath = repoPath.trim();
      const trimmedBranch = defaultBranch.trim() || 'main';
      if (!trimmedName) {
        setValidationError('请填写仓库显示名称');
        return;
      }
      if (!trimmedPath) {
        setValidationError('请选择或填写本地 Git 仓库路径');
        return;
      }
      const nextSlotList = cronSlots.map((slot) => slot.value.trim());
      if (
        nextSlotList.length === 0 ||
        nextSlotList.some((slot) => !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(slot))
      ) {
        setValidationError('请至少配置一个 HH:MM 格式的定时同步时间（如 08:30）');
        return;
      }
      if (syncDaysOfWeek.length === 0) {
        setValidationError('请至少选择一个定时同步运行日期');
        return;
      }
      const normalizedCronTimes = Array.from(new Set(nextSlotList)).sort();
      const normalizedDaysOfWeek = Array.from(new Set(syncDaysOfWeek)).sort((a, b) => a - b);
      const derivedWeekdaysOnly = isExactWorkdays(normalizedDaysOfWeek);
      setValidationError(null);

      const normalizedModel =
        aiRunner === 'none'
          ? null
          : aiRunner === 'agy'
            ? aiModel.trim() || encodeAgyModelAndEffort(parsedAgy.model, parsedAgy.effort)
            : aiModel.trim() || null;

      if (isEdit) {
        const updated = await onUpdateProject({
          projectId: project.id,
          name: trimmedName,
          repoPath: trimmedPath,
          defaultBranch: trimmedBranch,
          trackerType,
          trackerTeamKey: trackerType === 'linear' ? trackerTeamKey.trim() || null : null,
          aiRunner,
          aiModel: normalizedModel,
          reviewFocus: reviewFocus.trim() || null,
          syncEnabled,
          syncCronTime: normalizedCronTimes[0],
          syncCronTimes: normalizedCronTimes,
          syncWeekdaysOnly: derivedWeekdaysOnly,
          syncDaysOfWeek: normalizedDaysOfWeek,
        });
        if (updated && modalMountedRef.current) {
          handleRequestClose();
        }
      } else {
        const cleanSlug = slug.trim() ? deriveSlug(slug) : deriveSlug(trimmedName);
        const created = await onCreateProject({
          name: trimmedName,
          repoPath: trimmedPath,
          slug: cleanSlug || undefined,
          defaultBranch: trimmedBranch,
          trackerType,
          trackerTeamKey: trackerType === 'linear' ? trackerTeamKey.trim() || null : null,
          aiRunner,
          aiModel: normalizedModel,
          reviewFocus: reviewFocus.trim() || null,
          syncEnabled,
          syncCronTime: normalizedCronTimes[0],
          syncCronTimes: normalizedCronTimes,
          syncWeekdaysOnly: derivedWeekdaysOnly,
          syncDaysOfWeek: normalizedDaysOfWeek,
        });
        if (created && modalMountedRef.current) {
          handleRequestClose();
        }
      }
    },
    [
      aiModel,
      aiRunner,
      cronSlots,
      defaultBranch,
      handleRequestClose,
      isEdit,
      name,
      onCreateProject,
      onUpdateProject,
      parsedAgy.effort,
      parsedAgy.model,
      project,
      repoPath,
      reviewFocus,
      slug,
      syncDaysOfWeek,
      syncEnabled,
      trackerTeamKey,
      trackerType,
    ],
  );

  const handleConfirmDeleteProject = useCallback(async (): Promise<void> => {
    if (!isEdit) {
      return;
    }
    const ok = await onDeleteProject(project.id, project.name);
    if (ok && modalMountedRef.current) {
      handleRequestClose();
    }
  }, [handleRequestClose, isEdit, onDeleteProject, project]);

  const handleTriggerDeepAudit = useCallback(async (): Promise<void> => {
    if (!isEdit) {
      return;
    }
    if (project.aiRunner === 'none') {
      setActiveTab('settings');
      setValidationError('请先选择 AI 审阅工具（agy / codex / claude）并保存，再启动全仓深挖');
      return;
    }
    const ok = await onTriggerSync(project.id, 'deep');
    if (ok && modalMountedRef.current) {
      const nextRuns = await onLoadSyncRuns(project.id);
      if (modalMountedRef.current) {
        setRuns(nextRuns);
      }
    }
  }, [isEdit, onLoadSyncRuns, onTriggerSync, project]);

  return (
    <SpacefoldModal
      title={isEdit ? `同步与仓库设置 · ${project.name}` : '添加本地 Git 仓库'}
      subtitle={
        isEdit
          ? '配置定时同步、AI 审阅工具、自定义关注点与外部工单冲突检测'
          : '只读 Git 探测，绝不切换分支或修改工作区文件'
      }
      busy={busy}
      maxWidthClass="max-w-2xl"
      onClose={handleRequestClose}
      footer={
        activeTab === 'settings' ? (
          <div className="flex w-full items-center justify-between gap-2">
            <div>
              {isEdit ? (
                confirmDelete ? (
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-sf-crimson">确认移除仓库及任务？</span>
                    <SpacefoldButton
                      variant="danger"
                      size="xs"
                      loading={busy}
                      onClick={() => void handleConfirmDeleteProject()}
                    >
                      确认移除
                    </SpacefoldButton>
                    <SpacefoldButton
                      variant="ghost"
                      size="xs"
                      disabled={busy}
                      onClick={() => setConfirmDelete(false)}
                    >
                      取消
                    </SpacefoldButton>
                  </div>
                ) : (
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    icon="trash"
                    disabled={busy}
                    onClick={() => setConfirmDelete(true)}
                  >
                    移除仓库
                  </SpacefoldButton>
                )
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={handleRequestClose}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                type="submit"
                form="maintenance-project-form"
                variant="primary"
                size="sm"
                loading={busy}
              >
                {isEdit ? '保存设置' : '添加仓库'}
              </SpacefoldButton>
            </div>
          </div>
        ) : (
          <div className="flex w-full items-center justify-between gap-2">
            {isEdit ? (
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="sparkle"
                loading={syncBusy}
                onClick={() => void handleTriggerDeepAudit()}
              >
                全仓深挖
              </SpacefoldButton>
            ) : (
              <span />
            )}
            <SpacefoldButton variant="primary" size="sm" onClick={handleRequestClose}>
              完成
            </SpacefoldButton>
          </div>
        )
      }
    >
      {isEdit ? (
        <div
          role="tablist"
          aria-label="仓库设置分页"
          className="mb-4 flex items-center gap-1 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'settings'}
            onClick={() => setActiveTab('settings')}
            className={`flex-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === 'settings'
                ? 'bg-sf-elevated text-sf-text shadow-sm'
                : 'text-sf-muted hover:text-sf-text'
            }`}
          >
            基础与同步设置
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'history'}
            onClick={() => setActiveTab('history')}
            className={`flex-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === 'history'
                ? 'bg-sf-elevated text-sf-text shadow-sm'
                : 'text-sf-muted hover:text-sf-text'
            }`}
          >
            同步运行历史
          </button>
        </div>
      ) : null}

      {activeTab === 'settings' ? (
        <form
          id="maintenance-project-form"
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-4"
        >
          {validationError ? (
            <div
              ref={validationErrorRef}
              role="alert"
              className="rounded-xl border border-sf-amber/30 bg-[var(--sf-amber-soft)] px-3 py-2 text-xs text-sf-amber"
            >
              {validationError}
            </div>
          ) : null}

          {/* Repo directory picker */}
          <div className="space-y-1.5">
            <label htmlFor="maint-repo-path" className="block text-xs font-medium text-sf-text">
              本地 Git 仓库目录
            </label>
            <div className="flex items-center gap-2">
              <input
                id="maint-repo-path"
                type="text"
                value={repoPath}
                onChange={(e) => setRepoPath(e.target.value)}
                placeholder="/path/to/your-repository"
                className="sf-input h-8 flex-1 rounded-xl px-3 font-mono text-xs"
              />
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="stellarVault"
                loading={pickingDir}
                onClick={() => void handlePickRepoDir()}
              >
                选择目录
              </SpacefoldButton>
            </div>
          </div>

          {/* Name, Slug & Branch */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label htmlFor="maint-repo-name" className="block text-xs font-medium text-sf-text">
                仓库名称
              </label>
              <input
                id="maint-repo-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 my-service"
                className="sf-input h-8 w-full rounded-xl px-3 text-xs"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="maint-repo-branch" className="block text-xs font-medium text-sf-text">
                默认跟踪分支
              </label>
              <input
                id="maint-repo-branch"
                type="text"
                value={defaultBranch}
                onChange={(e) => setDefaultBranch(e.target.value)}
                placeholder="main"
                className="sf-input h-8 w-full rounded-xl px-3 font-mono text-xs"
              />
            </div>
            {!isEdit ? (
              <div className="space-y-1.5">
                <label htmlFor="maint-repo-slug" className="block text-xs font-medium text-sf-text">
                  标识 Slug（可选）
                </label>
                <input
                  id="maint-repo-slug"
                  type="text"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="自动生成"
                  className="sf-input h-8 w-full rounded-xl px-3 font-mono text-xs"
                />
              </div>
            ) : (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-sf-muted">标识 Slug</span>
                <div className="flex h-8 items-center rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 font-mono text-xs text-sf-muted">
                  {project.slug}
                </div>
              </div>
            )}
          </div>

          {/* Cron Schedule */}
          <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-sf-text">定时增量同步</p>
                <p className="mt-0.5 text-[11px] text-sf-muted">
                  按选定日期与时间点静默执行只读 git fetch、提交核销检测与可选工单冲突扫描
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-sf-text">
                <input
                  type="checkbox"
                  checked={syncEnabled}
                  onChange={(e) => setSyncEnabled(e.target.checked)}
                  className="h-4 w-4 rounded accent-current"
                />
                <span>启用定时</span>
              </label>
            </div>

            <div className="space-y-3">
              {/* Flexible editable trigger time slots */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-medium text-sf-text">触发时间</span>
                    <span className="text-[10.5px] text-sf-muted">
                      已设 {cronSlots.length}/12 个
                    </span>
                  </div>
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    icon="plus"
                    disabled={!syncEnabled || cronSlots.length >= 12}
                    onClick={handleAddCronSlot}
                  >
                    添加时间
                  </SpacefoldButton>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {cronSlots.map((slot, index) => (
                    <div
                      key={slot.id}
                      className={`inline-flex items-center gap-1 rounded-lg border border-[var(--sf-border)] bg-sf-elevated py-0.5 pl-2 pr-1 transition-colors focus-within:border-[var(--sf-border-strong)] ${
                        syncEnabled ? '' : 'opacity-50'
                      }`}
                    >
                      <input
                        type="time"
                        aria-label={`触发时间 ${index + 1}`}
                        value={slot.value}
                        disabled={!syncEnabled}
                        onChange={(e) => handleChangeCronSlot(slot.id, e.target.value)}
                        className="h-6 bg-transparent font-mono text-xs text-sf-text focus:outline-none disabled:cursor-not-allowed"
                      />
                      {cronSlots.length > 1 ? (
                        <button
                          type="button"
                          disabled={!syncEnabled}
                          aria-label={`移除定时 ${slot.value || index + 1}`}
                          onClick={() => handleRemoveCronSlot(slot.id)}
                          className="rounded p-1 text-sf-muted transition-colors hover:text-sf-text disabled:cursor-not-allowed"
                        >
                          <CosmicIcon glyph="closeX" size={11} />
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>

                {hasDuplicateCronSlots ? (
                  <p role="status" className="text-[10.5px] text-sf-amber">
                    存在重复时间点，保存时将自动合并去重
                  </p>
                ) : null}
              </div>

              {/* Flexible day-of-week multi-select (Mon-Sun) */}
              <div className="space-y-2 border-t border-[var(--sf-border-subtle)] pt-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-sf-text">运行日期</span>
                  <span className="text-[10.5px] text-sf-muted">
                    {formatSyncDaysSummary(syncDaysOfWeek)}
                  </span>
                </div>

                <div
                  role="group"
                  aria-label="定时运行日期"
                  className="grid grid-cols-7 gap-1.5"
                >
                  {WEEKDAY_OPTIONS.map((opt) => {
                    const selected = syncDaysOfWeek.includes(opt.day);
                    return (
                      <button
                        key={opt.day}
                        type="button"
                        aria-label={opt.full}
                        aria-pressed={selected}
                        disabled={!syncEnabled}
                        onClick={() => handleToggleSyncDay(opt.day)}
                        className={`h-7 rounded-lg border text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                          selected
                            ? 'border-transparent bg-sf-accent font-semibold text-sf-on-accent shadow-sm'
                            : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
                        }`}
                      >
                        {opt.short}
                      </button>
                    );
                  })}
                </div>

                {cronDayHint ? (
                  <p role="status" className="text-[10.5px] text-sf-amber">
                    {cronDayHint}
                  </p>
                ) : null}
              </div>
            </div>
          </div>

          {/* AI Runner & Model/Effort */}
          <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5 space-y-3">
            <div>
              <p className="text-xs font-semibold text-sf-text">增量 AI 审阅引擎</p>
              <p className="mt-0.5 text-[11px] text-sf-muted">
                仅审阅上次同步后的新增 commit diff；选择「关闭 AI」可零 Token 纯规则运行
              </p>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {AI_RUNNER_OPTIONS.map((opt) => {
                const selected = aiRunner === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setAiRunner(opt.id)}
                    className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-colors ${
                      selected
                        ? 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text'
                        : 'border-[var(--sf-border-subtle)] bg-transparent text-sf-muted hover:border-[var(--sf-border)] hover:text-sf-text'
                    }`}
                  >
                    <span className="text-xs font-medium">{opt.label}</span>
                    <span className="mt-0.5 text-[10.5px] leading-snug text-sf-muted">
                      {opt.desc}
                    </span>
                  </button>
                );
              })}
            </div>

            {aiRunner === 'agy' ? (
              <div className="pt-1">
                <AgyModelEffortPicker
                  variant="cards"
                  model={parsedAgy.model}
                  effort={parsedAgy.effort}
                  onChange={handleAgyModelChange}
                />
              </div>
            ) : aiRunner !== 'none' ? (
              <div className="space-y-1">
                <label htmlFor="maint-ai-model" className="block text-[11px] text-sf-muted">
                  自定义模型名称（可选）
                </label>
                <input
                  id="maint-ai-model"
                  type="text"
                  value={aiModel}
                  onChange={(e) => setAiModel(e.target.value)}
                  placeholder="留空使用 CLI 默认模型"
                  className="sf-input h-8 w-full rounded-xl px-3 font-mono text-xs"
                />
              </div>
            ) : null}

            <div className="space-y-1">
              <label htmlFor="maint-review-focus" className="block text-[11px] text-sf-muted">
                项目级审阅关注点 Prompt（可选）
              </label>
              <textarea
                id="maint-review-focus"
                rows={2}
                value={reviewFocus}
                onChange={(e) => setReviewFocus(e.target.value)}
                placeholder="例如：优先关注鉴权边界、并发锁、数据库迁移安全性与高频接口性能"
                className="sf-input w-full resize-y rounded-xl px-3 py-2 text-xs"
              />
            </div>
          </div>

          {/* Pluggable External Issue Tracker */}
          <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5 space-y-3">
            <div>
              <p className="text-xs font-semibold text-sf-text">外部工单 / PR 冲突检测</p>
              <p className="mt-0.5 text-[11px] text-sf-muted">
                发现池任务与团队开放 PR 或活跃工单重叠时自动标出协作提示
              </p>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {TRACKER_OPTIONS.map((opt) => {
                const selected = trackerType === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setTrackerType(opt.id)}
                    className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-colors ${
                      selected
                        ? 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text'
                        : 'border-[var(--sf-border-subtle)] bg-transparent text-sf-muted hover:border-[var(--sf-border)] hover:text-sf-text'
                    }`}
                  >
                    <span className="text-xs font-medium">{opt.label}</span>
                    <span className="mt-0.5 text-[10.5px] leading-snug text-sf-muted">
                      {opt.desc}
                    </span>
                  </button>
                );
              })}
            </div>

            {trackerType === 'linear' ? (
              <div className="space-y-3 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-elevated p-3">
                {/* Primary OAuth 2.1 DCR + PKCE Login */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-medium text-sf-text">Linear 账号授权</span>
                      <StatusPill
                        tone={linearConnected ? 'emerald' : 'neutral'}
                        size="sm"
                        indicator="dot"
                      >
                        {linearConnected
                          ? linearAuthStatus.mode === 'oauth'
                            ? '已授权 · OAuth'
                            : '已配置 · API Key'
                          : '未连接'}
                      </StatusPill>
                    </div>
                    <p className="mt-0.5 text-[11px] text-sf-muted">
                      {linearConnected
                        ? [linearAuthStatus.workspaceName, linearAuthStatus.accountLabel]
                            .filter(Boolean)
                            .join(' · ') || '令牌经系统 safeStorage 加密保存，仅请求只读权限'
                        : '点击通过系统浏览器一键授权（OAuth 2.1 + PKCE，仅只读权限，无需手动复制 Key）'}
                    </p>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {isLinearOAuthPending ? (
                      <>
                        <SpacefoldButton
                          variant="secondary"
                          size="xs"
                          loading
                          disabled
                        >
                          等待浏览器授权…
                        </SpacefoldButton>
                        <SpacefoldButton
                          variant="ghost"
                          size="xs"
                          onClick={() => void onCancelLinearOAuth()}
                        >
                          取消
                        </SpacefoldButton>
                      </>
                    ) : linearConnected ? (
                      <>
                        <SpacefoldButton
                          variant="secondary"
                          size="xs"
                          icon="orbitalSync"
                          loading={loadingLinearTeams}
                          disabled={linearKeyBusy}
                          onClick={() => void loadLinearTeamsList()}
                        >
                          刷新团队
                        </SpacefoldButton>
                        <SpacefoldButton
                          variant="ghost"
                          size="xs"
                          disabled={linearKeyBusy}
                          onClick={() => void handleDisconnectLinear()}
                        >
                          断开连接
                        </SpacefoldButton>
                      </>
                    ) : (
                      <SpacefoldButton
                        variant="primary"
                        size="xs"
                        icon="externalLink"
                        disabled={linearKeyBusy}
                        onClick={() => void handleStartOAuthLogin()}
                      >
                        使用浏览器登录 Linear
                      </SpacefoldButton>
                    )}
                  </div>
                </div>

                {/* Team Selector (dropdown when teams fetched + manual fallback) */}
                <div className="space-y-1.5 border-t border-[var(--sf-border-subtle)] pt-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="maint-linear-team"
                      className="block text-[11px] font-medium text-sf-text"
                    >
                      Linear 团队（Team Key）
                    </label>
                    {loadingLinearTeams ? (
                      <span className="text-[10.5px] text-sf-muted">正在加载团队列表…</span>
                    ) : linearTeams.length > 0 ? (
                      <span className="text-[10.5px] text-sf-muted">
                        已获取 {linearTeams.length} 个团队
                      </span>
                    ) : null}
                  </div>

                  {linearTeams.length > 0 ? (
                    <select
                      id="maint-linear-team"
                      value={trackerTeamKey}
                      onChange={(e) => setTrackerTeamKey(e.target.value)}
                      className="sf-input h-8 w-full rounded-xl px-3 text-xs"
                    >
                      <option value="">请选择要关联的 Linear 团队…</option>
                      {trackerTeamKey &&
                      !linearTeams.some((team) => team.key === trackerTeamKey) ? (
                        <option value={trackerTeamKey}>{trackerTeamKey}（当前已填）</option>
                      ) : null}
                      {linearTeams.map((team) => (
                        <option key={team.id} value={team.key}>
                          {team.key} — {team.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="maint-linear-team"
                      type="text"
                      value={trackerTeamKey}
                      onChange={(e) => setTrackerTeamKey(e.target.value)}
                      placeholder={
                        linearConnected
                          ? '例如 ENG 或 CORE（也可点右上角刷新团队）'
                          : '登录后自动下拉选择，或手动输入如 ENG'
                      }
                      className="sf-input h-8 w-full rounded-xl px-3 font-mono text-xs"
                    />
                  )}
                  {linearTeamsError ? (
                    <p className="text-[10.5px] text-sf-amber">{linearTeamsError}</p>
                  ) : null}
                </div>

                {/* Collapsible Advanced Fallback: Personal API Key */}
                <div className="border-t border-[var(--sf-border-subtle)] pt-2">
                  <button
                    type="button"
                    onClick={() => setShowManualLinearKey((prev) => !prev)}
                    className="inline-flex items-center gap-1 text-[11px] text-sf-muted transition-colors hover:text-sf-text"
                  >
                    <span>{showManualLinearKey ? '▾' : '▸'}</span>
                    <span>高级：改用 Personal API Key（无浏览器环境兜底）</span>
                  </button>

                  {showManualLinearKey ? (
                    <div className="mt-2 space-y-1.5">
                      <label
                        htmlFor="maint-linear-key"
                        className="block text-[10.5px] text-sf-muted"
                      >
                        Linear API Key（经系统 safeStorage 加密保存，绝不回显明文）
                      </label>
                      <div className="flex items-center gap-2">
                        <input
                          id="maint-linear-key"
                          type="password"
                          autoComplete="off"
                          value={linearKeyInput}
                          onChange={(e) => setLinearKeyInput(e.target.value)}
                          placeholder={
                            linearConnected ? '输入新 Key 以切换覆盖…' : '输入 lin_api_... 个人密钥'
                          }
                          className="sf-input h-8 flex-1 rounded-xl px-3 font-mono text-xs"
                        />
                        <SpacefoldButton
                          variant="secondary"
                          size="xs"
                          loading={linearKeyBusy}
                          disabled={linearKeyInput.trim().length === 0 || isLinearOAuthPending}
                          onClick={() => void handleSaveLinearKey()}
                        >
                          保存密钥
                        </SpacefoldButton>
                        {linearConnected ? (
                          <SpacefoldButton
                            variant="ghost"
                            size="xs"
                            disabled={linearKeyBusy || isLinearOAuthPending}
                            onClick={() => void handleClearLinearKey()}
                          >
                            清除
                          </SpacefoldButton>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </form>
      ) : (
        <div className="space-y-3">
          {loadingRuns ? (
            <EmptyErrorState
              kind="loading"
              variant="bare"
              size="sm"
              title="正在加载同步记录…"
            />
          ) : runs.length === 0 ? (
            <EmptyErrorState
              kind="empty"
              variant="bare"
              size="sm"
              glyph="orbitalSync"
              title="暂无同步运行记录"
              description="点击顶部「立即同步」或「全仓深挖」执行首次同步扫描。"
            />
          ) : (
            <div className="space-y-2">
              {runs.map((run) => (
                <div
                  key={run.id}
                  className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3.5 py-2.5 text-xs space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <StatusPill
                        tone={syncRunStatusTone(run.status)}
                        size="sm"
                        indicator="dot"
                      >
                        {syncRunStatusLabel(run.status)}
                      </StatusPill>
                      <span className="font-medium text-sf-text">{syncModeLabel(run.mode)}</span>
                      {run.toCommit ? (
                        <span className="font-mono text-[10.5px] text-sf-muted">
                          {run.fromCommit ? `${run.fromCommit.slice(0, 7)}..` : ''}
                          {run.toCommit.slice(0, 7)}
                        </span>
                      ) : null}
                    </div>
                    <span className="text-[11px] text-sf-muted">
                      {formatIsoRelativeTime(run.startedAt)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-sf-muted sf-tabular">
                    <span>扫描提交 {run.commitsScanned}</span>
                    <span>新增发现 {run.itemsAdded}</span>
                    <span>疑似已解决 {run.itemsSuspectedFixed}</span>
                    <span>冲突提示 {run.conflictsFound}</span>
                  </div>

                  {run.errorMessage ? (
                    <p className="text-[11px] text-sf-crimson">{run.errorMessage}</p>
                  ) : null}
                  {run.warnings.length > 0 ? (
                    <p className="text-[11px] text-sf-amber">{run.warnings.join(' · ')}</p>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </SpacefoldModal>
  );
});

export type MaintenanceImportModalTab = 'import' | 'open_api';

export interface MaintenanceImportModalProps {
  readonly project: ProjectSummary | null;
  readonly initialTab?: MaintenanceImportModalTab;
  readonly busy: boolean;
  readonly previewBusy?: boolean;
  readonly exportBusy?: boolean;
  readonly openApiStatus?: MaintenanceOpenApiStatus | null;
  readonly openApiBusy?: boolean;
  readonly onImportJsonFile: (
    projectId: string,
    options?: {
      readonly dedupMode?: MaintenanceImportDedupMode;
      readonly addToToday?: boolean;
    },
  ) => Promise<MaintenanceImportResult>;
  readonly onImportJsonText: (
    projectId: string,
    rawJson: string,
    options?: {
      readonly dedupMode?: MaintenanceImportDedupMode;
      readonly dryRun?: boolean;
      readonly addToToday?: boolean;
    },
  ) => Promise<MaintenanceImportResult>;
  readonly onExportJson?: (projectId: string, includeClosed: boolean) => Promise<boolean>;
  readonly onCopyPlainText?: (text: string, successMessage: string) => Promise<boolean>;
  readonly onSetOpenApiEnabled?: (enabled: boolean) => Promise<boolean>;
  readonly onRotateOpenApiToken?: () => Promise<boolean>;
  readonly onSyncAntigravityMcp?: (action: 'install' | 'uninstall') => Promise<boolean>;
  readonly onClose: () => void;
}

const SAMPLE_SCHEMA_HINT = `[
  {
    "title": "为 Webhook 入口补充幂等键去重",
    "standupLine": "保障外部回调幂等处理，避免重试引发重复记账",
    "summary": "- **现状与证据**：入口缺少幂等键去重\\n- **缺口或风险**：并发重试可能双写\\n- **建议方案**：补充唯一键约束",
    "category": "reliability",
    "priority": "P1",
    "effort": "M",
    "files": ["src/server/webhook.ts"],
    "tags": ["idempotency"]
  }
]`;

function skippedReasonLabel(reason: string): string {
  switch (reason) {
    case 'protected_status':
      return '已有进度保护（已完成/已忽略/今日）';
    case 'semantic_duplicate':
      return '与现有条目语义重复';
    case 'batch_duplicate':
      return '批次内重复';
    default:
      return '格式无效';
  }
}

export const MaintenanceImportModal = memo(function MaintenanceImportModal({
  project,
  initialTab = 'import',
  busy,
  previewBusy = false,
  exportBusy = false,
  openApiStatus = null,
  openApiBusy = false,
  onImportJsonFile,
  onImportJsonText,
  onExportJson,
  onCopyPlainText,
  onSetOpenApiEnabled,
  onRotateOpenApiToken,
  onSyncAntigravityMcp,
  onClose,
}: MaintenanceImportModalProps): ReactElement {
  const [activeTab, setActiveTab] = useState<MaintenanceImportModalTab>(
    project ? initialTab : 'open_api',
  );
  const [rawJson, setRawJson] = useState<string>('');
  const [semanticDedup, setSemanticDedup] = useState<boolean>(true);
  const [addToToday, setAddToToday] = useState<boolean>(false);
  const [previewResult, setPreviewResult] = useState<
    Extract<MaintenanceImportResult, { ok: true }> | null
  >(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [tokenRevealed, setTokenRevealed] = useState<boolean>(false);
  const [mcpConfigMode, setMcpConfigMode] = useState<'stdio' | 'http'>('stdio');
  const [confirmRotateToken, setConfirmRotateToken] = useState<boolean>(false);

  const importMountedRef = useRef<boolean>(true);
  useEffect(() => {
    importMountedRef.current = true;
    return () => {
      importMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setActiveTab(project ? initialTab : 'open_api');
  }, [initialTab, project]);

  // Reset preview whenever JSON or options change
  useEffect(() => {
    setPreviewResult(null);
  }, [rawJson, semanticDedup, addToToday]);

  const buildImportOptions = useCallback(
    (dryRun: boolean) => {
      const dedupMode: MaintenanceImportDedupMode | undefined = semanticDedup
        ? undefined
        : 'fingerprint';
      if (!dryRun && dedupMode === undefined && !addToToday) {
        return undefined;
      }
      return {
        ...(dedupMode !== undefined ? { dedupMode } : {}),
        ...(dryRun ? { dryRun: true } : {}),
        ...(addToToday ? { addToToday: true } : {}),
      };
    },
    [addToToday, semanticDedup],
  );

  const handlePickFile = useCallback(async (): Promise<void> => {
    if (!project) return;
    setErrorText(null);
    const fileOpts = buildImportOptions(false);
    const res = fileOpts
      ? await onImportJsonFile(project.id, {
          dedupMode: fileOpts.dedupMode,
          addToToday: fileOpts.addToToday,
        })
      : await onImportJsonFile(project.id);
    if (!importMountedRef.current) return;
    if (res.ok) {
      onClose();
    } else if (!res.canceled) {
      setErrorText(res.message);
    }
  }, [buildImportOptions, onClose, onImportJsonFile, project]);

  const handlePreviewPaste = useCallback(async (): Promise<void> => {
    if (!project) return;
    const trimmed = rawJson.trim();
    if (!trimmed) {
      setErrorText('请先粘贴要预览的 JSON 清单内容');
      return;
    }
    setErrorText(null);
    const res = await onImportJsonText(project.id, trimmed, buildImportOptions(true));
    if (!importMountedRef.current) return;
    if (res.ok) {
      setPreviewResult(res);
    } else {
      setPreviewResult(null);
      setErrorText(res.message);
    }
  }, [buildImportOptions, onImportJsonText, project, rawJson]);

  const handleImportPaste = useCallback(async (): Promise<void> => {
    if (!project) return;
    const trimmed = rawJson.trim();
    if (!trimmed) {
      setErrorText('请粘贴有效的 JSON 清单数组或对象');
      return;
    }
    setErrorText(null);
    const opts = buildImportOptions(false);
    const res = opts
      ? await onImportJsonText(project.id, trimmed, opts)
      : await onImportJsonText(project.id, trimmed);
    if (!importMountedRef.current) return;
    if (res.ok) {
      onClose();
    } else {
      setErrorText(res.message);
    }
  }, [buildImportOptions, onClose, onImportJsonText, project, rawJson]);

  const handleRotateToken = useCallback(async (): Promise<void> => {
    if (!onRotateOpenApiToken) return;
    const ok = await onRotateOpenApiToken();
    if (ok && importMountedRef.current) {
      setConfirmRotateToken(false);
    }
  }, [onRotateOpenApiToken]);

  const mcpSnippetDisplay =
    mcpConfigMode === 'stdio'
      ? buildMcpStdioConfigSnippet(
          openApiStatus?.mcpBridgeScriptPath ?? null,
          openApiStatus?.nodeExecutablePath ?? null,
        )
      : buildMcpHttpConfigSnippet(openApiStatus, false);

  const mcpSnippetForCopy =
    mcpConfigMode === 'stdio'
      ? buildMcpStdioConfigSnippet(
          openApiStatus?.mcpBridgeScriptPath ?? null,
          openApiStatus?.nodeExecutablePath ?? null,
        )
      : buildMcpHttpConfigSnippet(openApiStatus, true);

  const agyPrompt = buildAntigravitySyncPrompt(project, openApiStatus);
  const curlSnippet = buildOpenApiCurlSnippet(project, openApiStatus);
  const agyMcpState = openApiStatus?.antigravityMcpState ?? 'not_installed';

  return (
    <SpacefoldModal
      title={project ? `导入与外部接入 · ${project.name}` : '本机开放接口 · Antigravity 接入'}
      subtitle={
        activeTab === 'import' && project
          ? '增量合并外部扫描结果：自动指纹 + 语义去重，绝不覆盖已完成、已忽略或已润色的早会口径'
          : '本机 127.0.0.1 开放 REST API 与原生 MCP 服务，支持在 Antigravity / Claude / Codex 中一键同步问题'
      }
      busy={busy || openApiBusy}
      maxWidthClass="max-w-2xl"
      onClose={onClose}
      footer={
        activeTab === 'import' && project ? (
          <>
            <SpacefoldButton variant="ghost" size="sm" disabled={busy || previewBusy} onClick={onClose}>
              取消
            </SpacefoldButton>
            <SpacefoldButton
              variant="secondary"
              size="sm"
              loading={previewBusy}
              disabled={busy || rawJson.trim().length === 0}
              onClick={() => void handlePreviewPaste()}
            >
              预览变更
            </SpacefoldButton>
            <SpacefoldButton
              variant="primary"
              size="sm"
              icon="fileUpload"
              loading={busy}
              disabled={previewBusy || rawJson.trim().length === 0}
              onClick={() => void handleImportPaste()}
            >
              导入粘贴的 JSON
            </SpacefoldButton>
          </>
        ) : (
          <SpacefoldButton variant="primary" size="sm" onClick={onClose}>
            完成
          </SpacefoldButton>
        )
      }
    >
      {project ? (
        <div
          role="tablist"
          aria-label="导入与开放接口分页"
          className="mb-4 flex items-center gap-1 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'import'}
            onClick={() => setActiveTab('import')}
            className={`flex-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === 'import'
                ? 'bg-sf-elevated text-sf-text shadow-sm'
                : 'text-sf-muted hover:text-sf-text'
            }`}
          >
            增量导入 JSON
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'open_api'}
            onClick={() => setActiveTab('open_api')}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === 'open_api'
                ? 'bg-sf-elevated text-sf-text shadow-sm'
                : 'text-sf-muted hover:text-sf-text'
            }`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${
                openApiStatus?.running ? 'bg-sf-emerald' : 'bg-sf-muted/60'
              }`}
            />
            <span>开放接口 · Antigravity 接入</span>
          </button>
        </div>
      ) : null}

      {activeTab === 'import' && project ? (
        <div className="space-y-4">
          {errorText ? (
            <div className="rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson">
              {errorText}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-4 py-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-sf-text">从本地文件导入 / 导出备份</p>
              <p className="mt-0.5 text-[11px] text-sf-muted">
                读取任意 .json 清单增量合并，或导出当前仓库开放任务 JSON
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="stellarVault"
                loading={busy}
                onClick={() => void handlePickFile()}
              >
                选择本地 JSON 文件
              </SpacefoldButton>
              {onExportJson ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="holoCopy"
                  loading={exportBusy}
                  onClick={() => void onExportJson(project.id, false)}
                >
                  导出当前清单
                </SpacefoldButton>
              ) : null}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="maint-json-paste" className="block text-xs font-medium text-sf-text">
                或直接粘贴 JSON 清单内容
              </label>
              {onCopyPlainText ? (
                <button
                  type="button"
                  onClick={() =>
                    void onCopyPlainText(
                      buildAgentJsonFormatPrompt(),
                      '已复制 Agent JSON 输出格式提示词',
                    )
                  }
                  className="text-[11px] text-sf-muted transition-colors hover:text-sf-text"
                >
                  复制 Agent 输出格式提示词
                </button>
              ) : null}
            </div>
            <textarea
              id="maint-json-paste"
              rows={7}
              value={rawJson}
              onChange={(e) => setRawJson(e.target.value)}
              placeholder={SAMPLE_SCHEMA_HINT}
              className="sf-input w-full resize-y rounded-xl p-3 font-mono text-[11.5px] leading-relaxed"
            />
            <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-sf-text">
                  <input
                    type="checkbox"
                    checked={semanticDedup}
                    onChange={(e) => setSemanticDedup(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-current"
                  />
                  <span>智能语义去重</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-sf-text">
                  <input
                    type="checkbox"
                    checked={addToToday}
                    onChange={(e) => setAddToToday(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-current"
                  />
                  <span>新增项直接加入今日</span>
                </label>
              </div>
              <span className="text-[11px] text-sf-muted">
                自动兼容 ```json 代码块、单条对象及 findings/issues 包装
              </span>
            </div>
          </div>

          {previewResult ? (
            <div
              data-testid="import-preview-panel"
              className="rounded-xl border border-[var(--sf-border-strong)] bg-sf-recessed p-3.5 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-sf-text">增量合并预览（尚未写入）</span>
                <div className="flex items-center gap-2 text-[11px] sf-tabular">
                  <span className="rounded-md bg-[var(--sf-emerald-soft)] px-2 py-0.5 font-medium text-sf-emerald">
                    新增 +{previewResult.added}
                  </span>
                  <span className="rounded-md bg-sf-elevated px-2 py-0.5 text-sf-text">
                    更新 {previewResult.updated}
                  </span>
                  <span className="rounded-md bg-sf-elevated px-2 py-0.5 text-sf-muted">
                    跳过 {previewResult.skipped}
                  </span>
                </div>
              </div>

              {previewResult.previewItems && previewResult.previewItems.length > 0 ? (
                <ul className="max-h-32 space-y-1 overflow-y-auto">
                  {previewResult.previewItems.slice(0, 12).map((item, idx) => (
                    <li
                      key={`${item.title}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded-lg bg-sf-elevated px-2.5 py-1.5 text-[11.5px]"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="font-mono text-[10px] font-semibold text-sf-muted">
                          {item.priority}
                        </span>
                        <span className="truncate text-sf-text">{item.title}</span>
                      </div>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
                          item.action === 'add'
                            ? 'bg-[var(--sf-emerald-soft)] text-sf-emerald'
                            : 'bg-sf-recessed text-sf-muted'
                        }`}
                      >
                        {item.action === 'add' ? '新增' : '更新'}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}

              {previewResult.skippedItems && previewResult.skippedItems.length > 0 ? (
                <div className="space-y-1 border-t border-[var(--sf-border-subtle)] pt-2">
                  <p className="text-[10.5px] font-medium text-sf-muted">
                    已跳过（{previewResult.skippedItems.length}）
                  </p>
                  <ul className="max-h-24 space-y-1 overflow-y-auto">
                    {previewResult.skippedItems.slice(0, 10).map((skip, idx) => (
                      <li
                        key={`${skip.title}-${idx}`}
                        className="flex items-center justify-between gap-2 text-[11px] text-sf-muted"
                      >
                        <span className="truncate">{skip.title}</span>
                        <span className="shrink-0 text-[10.5px]">
                          {skippedReasonLabel(skip.reason)}
                          {skip.matchedTitle ? ` · ${skip.matchedTitle.slice(0, 24)}` : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-4">
          {/* Local Open API Status & Security Controls */}
          <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-sf-text">本机开放接口 & MCP 服务</span>
                  <StatusPill
                    tone={openApiStatus?.running ? 'emerald' : openApiStatus?.error ? 'crimson' : 'neutral'}
                    size="sm"
                    indicator="dot"
                  >
                    {openApiStatus?.running
                      ? `运行中 · 127.0.0.1:${openApiStatus.port}`
                      : openApiStatus?.error
                        ? '启动异常'
                        : '已停用'}
                  </StatusPill>
                </div>
                <p className="text-[11px] text-sf-muted">
                  仅监听本机回环 127.0.0.1 · Bearer Token 鉴权 · 自动拒绝浏览器跨域与隧道转发头
                </p>
              </div>
              {onSetOpenApiEnabled ? (
                <SpacefoldButton
                  variant={openApiStatus?.enabled ? 'secondary' : 'primary'}
                  size="xs"
                  loading={openApiBusy}
                  onClick={() => void onSetOpenApiEnabled(!(openApiStatus?.enabled ?? false))}
                >
                  {openApiStatus?.enabled ? '停用接口' : '启用接口'}
                </SpacefoldButton>
              ) : null}
            </div>

            {openApiStatus?.error ? (
              <p className="rounded-lg border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-2.5 py-1.5 text-[11px] text-sf-crimson">
                {openApiStatus.error}
              </p>
            ) : null}

            {/* Token + Discovery file row */}
            <div className="space-y-2 border-t border-[var(--sf-border-subtle)] pt-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <span className="block text-[10.5px] font-medium text-sf-muted">
                    Bearer Token（安全加密存储）
                  </span>
                  <code className="mt-0.5 block truncate font-mono text-[11.5px] text-sf-text">
                    {tokenRevealed
                      ? openApiStatus?.token ?? '尚未生成'
                      : openApiStatus?.tokenMasked ?? '尚未生成'}
                  </code>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    disabled={!openApiStatus?.token}
                    onClick={() => setTokenRevealed((prev) => !prev)}
                  >
                    {tokenRevealed ? '隐藏' : '显示'}
                  </SpacefoldButton>
                  {onCopyPlainText && openApiStatus?.token ? (
                    <SpacefoldButton
                      variant="secondary"
                      size="xs"
                      icon="holoCopy"
                      onClick={() =>
                        void onCopyPlainText(
                          openApiStatus.token!,
                          '已复制开放接口 Bearer Token',
                        )
                      }
                    >
                      复制 Token
                    </SpacefoldButton>
                  ) : null}
                  {onRotateOpenApiToken ? (
                    confirmRotateToken ? (
                      <>
                        <SpacefoldButton
                          variant="danger"
                          size="xs"
                          loading={openApiBusy}
                          onClick={() => void handleRotateToken()}
                        >
                          确认重置
                        </SpacefoldButton>
                        <SpacefoldButton
                          variant="ghost"
                          size="xs"
                          disabled={openApiBusy}
                          onClick={() => setConfirmRotateToken(false)}
                        >
                          取消
                        </SpacefoldButton>
                      </>
                    ) : (
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        disabled={openApiBusy}
                        onClick={() => setConfirmRotateToken(true)}
                      >
                        重置
                      </SpacefoldButton>
                    )
                  ) : null}
                </div>
              </div>

              {openApiStatus?.discoveryFilePath ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-sf-muted">
                  <span className="truncate font-mono">
                    发现文件：{openApiStatus.discoveryFilePath}（0600 仅本机当前用户可读）
                  </span>
                </div>
              ) : null}
            </div>
          </div>

          {/* 1. Native MCP Config (One-Click Antigravity Install + Stdio / Streamable HTTP) */}
          <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-sf-text">
                  1. Antigravity / MCP 接入（原生工具直推与结项回写）
                </p>
                <p className="mt-0.5 text-[11px] text-sf-muted">
                  暴露 7 个工具：查仓库、查列表、查单条、语义去重增量入库、更新进度/结项、取早会、触发同步
                </p>
              </div>
              {onCopyPlainText ? (
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="holoCopy"
                  onClick={() =>
                    void onCopyPlainText(
                      mcpSnippetForCopy,
                      mcpConfigMode === 'stdio'
                        ? '已复制 Stdio MCP 配置（自动读取最新端口与 Token）'
                        : '已复制 HTTP Streamable MCP 配置（含当前 Token）',
                    )
                  }
                >
                  复制 MCP 配置
                </SpacefoldButton>
              ) : null}
            </div>

            {openApiStatus?.antigravityMcpConfigPath && onSyncAntigravityMcp ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-elevated px-3 py-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11.5px] font-medium text-sf-text">
                      Antigravity 一键注册 MCP
                    </span>
                    <StatusPill
                      tone={
                        agyMcpState === 'installed'
                          ? 'emerald'
                          : agyMcpState === 'outdated'
                            ? 'amber'
                            : agyMcpState === 'config_error'
                              ? 'crimson'
                              : 'neutral'
                      }
                      size="sm"
                      indicator="dot"
                    >
                      {agyMcpState === 'installed'
                        ? '已接入'
                        : agyMcpState === 'outdated'
                          ? '路径需更新'
                          : agyMcpState === 'config_error'
                            ? '配置文件异常'
                            : '未接入'}
                    </StatusPill>
                  </div>
                  <p className="truncate font-mono text-[10.5px] text-sf-muted">
                    {openApiStatus.antigravityMcpError || openApiStatus.antigravityMcpConfigPath}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {agyMcpState === 'installed' ? (
                    <SpacefoldButton
                      variant="ghost"
                      size="xs"
                      loading={openApiBusy}
                      onClick={() => void onSyncAntigravityMcp('uninstall')}
                    >
                      移除接入
                    </SpacefoldButton>
                  ) : (
                    <SpacefoldButton
                      variant="primary"
                      size="xs"
                      loading={openApiBusy}
                      disabled={
                        agyMcpState === 'config_error' || !openApiStatus.mcpBridgeScriptPath
                      }
                      onClick={() => void onSyncAntigravityMcp('install')}
                    >
                      {agyMcpState === 'outdated' ? '一键更新路径' : '一键写入 Antigravity MCP'}
                    </SpacefoldButton>
                  )}
                </div>
              </div>
            ) : null}

            <div className="flex items-center gap-1.5" role="group" aria-label="MCP 接入方式">
              <button
                type="button"
                aria-pressed={mcpConfigMode === 'stdio'}
                onClick={() => setMcpConfigMode('stdio')}
                className={`rounded-lg border px-2.5 py-1 text-[11px] transition-colors ${
                  mcpConfigMode === 'stdio'
                    ? 'border-transparent bg-sf-accent font-medium text-sf-on-accent'
                    : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:text-sf-text'
                }`}
              >
                Stdio 自动发现（推荐）
              </button>
              <button
                type="button"
                aria-pressed={mcpConfigMode === 'http'}
                onClick={() => setMcpConfigMode('http')}
                className={`rounded-lg border px-2.5 py-1 text-[11px] transition-colors ${
                  mcpConfigMode === 'http'
                    ? 'border-transparent bg-sf-accent font-medium text-sf-on-accent'
                    : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:text-sf-text'
                }`}
              >
                Streamable HTTP (/mcp)
              </button>
            </div>

            <pre className="max-h-36 overflow-auto rounded-xl border border-[var(--sf-border-subtle)] bg-sf-elevated p-2.5 font-mono text-[10.5px] leading-relaxed text-sf-text/90">
              {mcpSnippetDisplay}
            </pre>
          </div>

          {/* 2. One-click Antigravity Conversation Sync Prompt */}
          <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-sf-text">
                  2. Antigravity 对话一键同步指令
                </p>
                <p className="mt-0.5 text-[11px] text-sf-muted">
                  在 Antigravity 排查出问题后直接粘贴，自动匹配当前仓库并生成产品口径入库
                </p>
              </div>
              {onCopyPlainText ? (
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="clipboard"
                  onClick={() =>
                    void onCopyPlainText(
                      agyPrompt,
                      project
                        ? `已复制「${project.name}」的 Antigravity 同步指令`
                        : '已复制 Antigravity 同步指令',
                    )
                  }
                >
                  复制同步指令
                </SpacefoldButton>
              ) : null}
            </div>
            <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--sf-border-subtle)] bg-sf-elevated p-2.5 font-sans text-[11px] leading-relaxed text-sf-text/85">
              {agyPrompt}
            </pre>
          </div>

          {/* 3. Terminal / Script REST API curl example */}
          <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-sf-text">
                  3. REST 开放接口（脚本 / CI / Hook 推送）
                </p>
                <p className="mt-0.5 text-[11px] text-sf-muted">
                  支持 <code className="font-mono">POST /api/v1/open/maintenance/ingest</code> 按{' '}
                  <code className="font-mono">repoPath</code> 自动匹配仓库（含子目录）
                </p>
              </div>
              {onCopyPlainText ? (
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="holoCopy"
                  onClick={() =>
                    void onCopyPlainText(curlSnippet, '已复制 REST API curl 推送示例')
                  }
                >
                  复制 curl 示例
                </SpacefoldButton>
              ) : null}
            </div>
            <pre className="max-h-36 overflow-auto rounded-xl border border-[var(--sf-border-subtle)] bg-sf-elevated p-2.5 font-mono text-[10.5px] leading-relaxed text-sf-text/85">
              {curlSnippet}
            </pre>
          </div>
        </div>
      )}
    </SpacefoldModal>
  );
});

const DEEP_AUDIT_LENSES: ReadonlyArray<{
  readonly id: MaintenanceDeepAuditLens;
  readonly label: string;
  readonly desc: string;
}> = [
  {
    id: 'balanced',
    label: '综合深挖',
    desc: '兼顾线上缺陷排查与高价值功能增强',
  },
  {
    id: 'enhancements',
    label: '功能增强',
    desc: '深挖浅层集成能力补齐、同类模块对齐与运维诊断升级',
  },
  {
    id: 'defects',
    label: '缺陷排查',
    desc: '聚焦安全权限、并发竞态、超时兜底与性能成本隐患',
  },
];

const DEEP_AUDIT_DIRECTION_TAGS = [
  '能力补齐与生态深度',
  '同类模块能力对齐',
  '安全与权限越权',
  '稳定性与并发竞态',
  '性能、索引与调用成本',
  '错误处理与边界兜底',
  '用户工作流与体验',
  '测试缺口与可维护性',
] as const;

const DEEP_AUDIT_RUNNERS: ReadonlyArray<{
  readonly id: Exclude<MaintenanceAiRunner, 'none'>;
  readonly label: string;
}> = [
  { id: 'agy', label: 'Antigravity (agy)' },
  { id: 'codex', label: 'Codex CLI' },
  { id: 'claude', label: 'Claude Code' },
];

export interface MaintenanceDeepAuditModalProps {
  readonly project: ProjectSummary;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (options: {
    readonly focusOverride: string | null;
    readonly saveAsProjectFocus: boolean;
    readonly aiRunnerOverride: Exclude<MaintenanceAiRunner, 'none'> | null;
    readonly auditLens: MaintenanceDeepAuditLens;
  }) => Promise<boolean>;
}

export const MaintenanceDeepAuditModal = memo(function MaintenanceDeepAuditModal({
  project,
  busy,
  onClose,
  onSubmit,
}: MaintenanceDeepAuditModalProps): ReactElement {
  const [selectedRunner, setSelectedRunner] = useState<Exclude<MaintenanceAiRunner, 'none'>>(
    project.aiRunner === 'none' ? 'agy' : project.aiRunner,
  );
  const [selectedLens, setSelectedLens] = useState<MaintenanceDeepAuditLens>('balanced');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [customDirection, setCustomDirection] = useState<string>('');
  const [saveAsProjectFocus, setSaveAsProjectFocus] = useState<boolean>(false);

  const toggleTag = useCallback((tag: string): void => {
    setSelectedTags((prev) =>
      prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag],
    );
  }, []);

  const combinedFocus = (() => {
    const parts: string[] = [];
    if (selectedTags.length > 0) {
      parts.push(`重点审阅维度：${selectedTags.join('、')}`);
    }
    const trimmedCustom = customDirection.trim();
    if (trimmedCustom.length > 0) {
      parts.push(trimmedCustom);
    }
    return parts.join('\n').trim();
  })();

  const handleConfirm = useCallback(async (): Promise<void> => {
    if (busy) return;
    const runnerChanged = selectedRunner !== project.aiRunner;
    const ok = await onSubmit({
      focusOverride: combinedFocus.length > 0 ? combinedFocus : null,
      saveAsProjectFocus: saveAsProjectFocus && combinedFocus.length > 0,
      aiRunnerOverride: runnerChanged ? selectedRunner : null,
      auditLens: selectedLens,
    });
    if (ok) {
      onClose();
    }
  }, [
    busy,
    combinedFocus,
    onClose,
    onSubmit,
    project.aiRunner,
    saveAsProjectFocus,
    selectedLens,
    selectedRunner,
  ]);

  const activeLensSpec =
    DEEP_AUDIT_LENSES.find((item) => item.id === selectedLens) ?? DEEP_AUDIT_LENSES[0]!;
  const runnerSubtitle =
    selectedRunner === project.aiRunner && project.aiModel
      ? `将调用本机 ${selectedRunner}（${project.aiModel}）在只读沙盒内审阅仓库源码`
      : `将调用本机 ${selectedRunner} 在只读沙盒内审阅仓库源码`;

  return (
    <SpacefoldModal
      title={`全仓深挖 · ${project.name}`}
      subtitle={runnerSubtitle}
      busy={busy}
      maxWidthClass="max-w-lg"
      onClose={onClose}
      footer={
        <>
          <SpacefoldButton variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </SpacefoldButton>
          <SpacefoldButton
            variant="primary"
            size="sm"
            icon="sparkle"
            loading={busy}
            onClick={() => void handleConfirm()}
          >
            开始深挖
          </SpacefoldButton>
        </>
      }
    >
      <div className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-sf-text">深挖模式</span>
            <span className="text-[10.5px] text-sf-muted">{activeLensSpec.desc}</span>
          </div>
          <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="深挖模式">
            {DEEP_AUDIT_LENSES.map((opt) => {
              const active = selectedLens === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedLens(opt.id)}
                  className={`rounded-lg border px-2.5 py-1.5 text-[11.5px] transition-colors ${
                    active
                      ? 'border-transparent bg-sf-accent font-medium text-sf-on-accent shadow-sm'
                      : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-sf-text">AI 审阅工具</span>
            {project.aiRunner === 'none' ? (
              <span className="text-[10.5px] text-sf-amber">
                当前未开启，确认后将自动保存并启动
              </span>
            ) : null}
          </div>
          <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="深挖 AI 审阅工具">
            {DEEP_AUDIT_RUNNERS.map((opt) => {
              const active = selectedRunner === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedRunner(opt.id)}
                  className={`rounded-lg border px-2.5 py-1.5 text-[11.5px] transition-colors ${
                    active
                      ? 'border-transparent bg-sf-accent font-medium text-sf-on-accent shadow-sm'
                      : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-sf-text">关注维度（可选叠加）</span>
            {selectedTags.length > 0 ? (
              <button
                type="button"
                onClick={() => setSelectedTags([])}
                className="text-[11px] text-sf-muted transition-colors hover:text-sf-text"
              >
                清空已选
              </button>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="深挖关注维度">
            {DEEP_AUDIT_DIRECTION_TAGS.map((tag) => {
              const active = selectedTags.includes(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleTag(tag)}
                  className={`rounded-lg border px-2.5 py-1 text-[11.5px] transition-colors ${
                    active
                      ? 'border-transparent bg-sf-accent font-medium text-sf-on-accent shadow-sm'
                      : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
                  }`}
                >
                  {tag}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="maint-deep-focus" className="block text-xs font-medium text-sf-text">
            本次深挖方向 / 指定模块或目录（可选）
          </label>
          <textarea
            id="maint-deep-focus"
            rows={3}
            maxLength={1800}
            value={customDirection}
            onChange={(e) => setCustomDirection(e.target.value)}
            placeholder="例如：重点深挖核心连接器除基础读写外还能补哪些诊断、索引分析或平台管理能力；或排查 packages/api 的并发锁与超时边界；留空则按所选模式全仓巡检"
            className="sf-input w-full resize-y rounded-xl px-3 py-2 text-xs leading-relaxed"
          />
          <p className="text-[11px] text-sf-muted">
            会自动注入仓库架构图谱、同类模块对照、近期演进热区及已完成/已忽略历史，并在入库前核验真实文件路径与语义去重。
          </p>
        </div>

        {project.reviewFocus ? (
          <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2">
            <p className="text-[10.5px] font-medium text-sf-muted">已生效的项目级长期关注点</p>
            <p className="mt-0.5 line-clamp-2 text-[11.5px] text-sf-text/85">
              {project.reviewFocus}
            </p>
          </div>
        ) : null}

        {combinedFocus.length > 0 ? (
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-sf-text">
            <input
              type="checkbox"
              checked={saveAsProjectFocus}
              onChange={(e) => setSaveAsProjectFocus(e.target.checked)}
              className="h-3.5 w-3.5 rounded accent-current"
            />
            <span>同时保存为该仓库的长期审阅关注点</span>
          </label>
        ) : null}
      </div>
    </SpacefoldModal>
  );
});
