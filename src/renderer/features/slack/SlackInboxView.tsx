import { memo, useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  DEFAULT_SLACK_SYNC_HOURS,
  clampAgyEffortForModel,
  formatSlackSyncHoursLabel,
  normalizeSlackAssistContextMessages,
  stripAgyEffortSuffix,
  type AgyEffortLevel,
  type SlackSyncHours,
} from '../../../shared/constants';
import { parseGitHubLink, type ParsedGitHubLink } from '../../../shared/github-link';
import {
  findMatchingSlackTodoByPermalink,
  parseSlackPermalink,
  type ParsedSlackPermalink,
} from '../../../shared/slack-permalink';
import type {
  DeskPreferences,
  SlackAgyConfigInput,
  SlackDoctorResult,
  SlackListenerState,
  SlackPermalinkPreview,
  SlackPreferencesPatch,
  SlackPushEvent,
  SlackTodoCounts,
  SlackTodoItem,
  SlackTodoStatus,
  SpacefoldDeskApi,
} from '../../../shared/types';
import { SpacefoldButton, SpacefoldModal, type StatusTone } from '../../components/ui';
import { createClientId, getErrorMessage } from '../../lib/bridge';
import { isEditableKeyboardTarget } from '../../lib/shortcuts';
import { useLocalStorageFlag } from '../../lib/useLocalStorageFlag';
import { GitHubLinkDetailDrawer } from '../messages/GitHubLinkDetailDrawer';
import { SlackDoctorPanel } from './SlackDoctorPanel';
import { SlackEmptyPane } from './SlackEmptyPane';
import { SlackInboxTopBar } from './SlackInboxTopBar';
import { SlackMessageThread, type SlackThreadSummaryState } from './SlackMessageThread';
import { SlackPermalinkThreadDrawer } from './SlackPermalinkThreadDrawer';
import { SlackReactionBar } from './SlackReactionBar';
import { SlackReplyComposer } from './SlackReplyComposer';
import { SlackTodoSidebar } from './SlackTodoSidebar';
import {
  applyComposerAssistStream,
  applyRemoteDraftUpdate,
  clearAllPendingDraftSaves,
  createSlackComposerDraftCache,
  hydrateComposerDraftsFromServer,
  type SlackComposerDraftCache,
} from './hooks/useSlackComposer';
import { useSlackInboxActions } from './hooks/useSlackInboxActions';
import { useSlackInboxData } from './hooks/useSlackInboxData';
import {
  EMPTY_REACTION_LIST,
  formatChannelDisplayName,
  type SlackActivePopover,
  type SlackInboxNotifyAction,
  type SlackInboxNotifyOptions,
  type TodoChannelGroup,
} from './slack-ui-utils';

export type { SlackInboxNotifyAction, SlackInboxNotifyOptions };

const SLACK_SIDEBAR_COLLAPSED_STORAGE_KEY = 'spacefold-desk:slack-sidebar-collapsed';

export interface SlackInboxViewProps {
  readonly api: SpacefoldDeskApi;
  readonly isActive?: boolean;
  readonly listenerState: SlackListenerState;
  readonly localImDisconnected?: boolean;
  readonly startingLocalIm?: boolean;
  readonly onStartLocalIm?: () => void;
  readonly preferences?: DeskPreferences;
  readonly slackSyncHours?: SlackSyncHours;
  readonly slackAgyModel?: string;
  readonly slackAgyEffort?: AgyEffortLevel;
  readonly focusTodoId: number | null;
  readonly onClearFocusTodo: () => void;
  readonly onCountsUpdated: (counts: SlackTodoCounts) => void;
  readonly onListenerStateUpdated: (state: SlackListenerState) => void;
  readonly onChangeSlackSyncHours?: (hours: SlackSyncHours) => Promise<void> | void;
  readonly onChangeSlackAgyConfig?: (input: SlackAgyConfigInput) => Promise<void> | void;
  readonly onUpdateSlackSettings?: (patch: SlackPreferencesPatch) => Promise<void> | void;
  readonly onDoctorReport?: (report: SlackDoctorResult, checkedAt: number) => void;
  readonly onNotify: (
    message: string,
    tone: StatusTone,
    options?: SlackInboxNotifyOptions,
  ) => void;
  readonly onOpenSettings?: () => void;
}

interface PendingBatchGroupAction {
  readonly group: TodoChannelGroup;
  readonly targetStatus: 'done' | 'ignored';
}

export const SlackInboxView = memo(function SlackInboxView({
  api,
  isActive = true,
  listenerState,
  localImDisconnected = false,
  startingLocalIm = false,
  onStartLocalIm,
  preferences,
  slackSyncHours,
  slackAgyModel,
  slackAgyEffort,
  focusTodoId,
  onClearFocusTodo,
  onCountsUpdated,
  onListenerStateUpdated,
  onChangeSlackSyncHours,
  onChangeSlackAgyConfig,
  onUpdateSlackSettings,
  onDoctorReport,
  onNotify,
  onOpenSettings,
}: SlackInboxViewProps): ReactElement {
  const [sidebarCollapsed, setSidebarCollapsed] = useLocalStorageFlag(
    SLACK_SIDEBAR_COLLAPSED_STORAGE_KEY,
    false,
  );
  const handleToggleSidebar = useCallback((): void => {
    setSidebarCollapsed((prev) => !prev);
  }, [setSidebarCollapsed]);

  // Uncontrolled fallback state; controlled props always take precedence without sync effects
  const [localSyncHours, setLocalSyncHours] = useState<SlackSyncHours>(
    slackSyncHours ?? preferences?.slackSyncHours ?? DEFAULT_SLACK_SYNC_HOURS,
  );
  const activeSyncHours: SlackSyncHours =
    slackSyncHours ?? preferences?.slackSyncHours ?? localSyncHours;
  const activeSyncLabel = formatSlackSyncHoursLabel(activeSyncHours);

  const resolvedModelProp = slackAgyModel ?? preferences?.slackAgyModel;
  const resolvedEffortProp = slackAgyEffort ?? preferences?.slackAgyEffort;
  const [localAgyModel, setLocalAgyModel] = useState<string>(
    stripAgyEffortSuffix(resolvedModelProp ?? DEFAULT_SLACK_AGY_MODEL),
  );
  const [localAgyEffort, setLocalAgyEffort] = useState<AgyEffortLevel>(
    clampAgyEffortForModel(
      resolvedModelProp ?? DEFAULT_SLACK_AGY_MODEL,
      resolvedEffortProp ?? DEFAULT_SLACK_AGY_EFFORT,
    ),
  );
  const activeAgyModel = stripAgyEffortSuffix(resolvedModelProp ?? localAgyModel);
  const activeAgyEffort = clampAgyEffortForModel(
    activeAgyModel,
    resolvedEffortProp ?? localAgyEffort,
  );

  const [localMutedChannelIds, setLocalMutedChannelIds] = useState<readonly string[]>([]);
  const [localMutedChannelNames, setLocalMutedChannelNames] = useState<
    Readonly<Record<string, string>>
  >({});
  const [localMutedBotIds, setLocalMutedBotIds] = useState<readonly string[]>([]);
  const mutedChannelIds = preferences?.slackMutedChannelIds ?? localMutedChannelIds;
  const mutedChannelNames = preferences?.slackMutedChannelNames ?? localMutedChannelNames;
  const mutedBotIds = preferences?.slackMutedBotIds ?? localMutedBotIds;

  const [activePopover, setActivePopover] = useState<SlackActivePopover>('none');
  const [isReplySubmitting, setIsReplySubmitting] = useState<boolean>(false);
  const [pendingBatchAction, setPendingBatchAction] = useState<PendingBatchGroupAction | null>(
    null,
  );
  const [summaryByTodoId, setSummaryByTodoId] = useState<
    Readonly<Record<number, SlackThreadSummaryState>>
  >({});
  const summaryByTodoIdRef = useRef(summaryByTodoId);
  summaryByTodoIdRef.current = summaryByTodoId;
  const previousSummaryByTodoIdRef = useRef<Record<number, SlackThreadSummaryState | undefined>>(
    {},
  );
  const summaryRequestIdsRef = useRef<Record<number, string>>({});
  const draftCacheRef = useRef<SlackComposerDraftCache>(createSlackComposerDraftCache());
  const [composerAssistBusy, setComposerAssistBusy] = useState<boolean>(
    () => draftCacheRef.current.assistInFlight !== null,
  );
  const sidebarSearchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const cache = draftCacheRef.current;
    const syncAssistBusy = (): void => {
      setComposerAssistBusy(cache.assistInFlight !== null);
    };
    syncAssistBusy();
    cache.listeners.add(syncAssistBusy);
    return () => {
      cache.listeners.delete(syncAssistBusy);
    };
  }, []);

  const data = useSlackInboxData({
    api,
    listenerStatus: listenerState.status,
    focusTodoId,
    onClearFocusTodo,
    onCountsUpdated,
    onListenerStateUpdated,
    onNotify,
  });

  const handleLocalAgyUpdated = useCallback((model: string, effort: AgyEffortLevel): void => {
    setLocalAgyModel(model);
    setLocalAgyEffort(effort);
  }, []);

  const actions = useSlackInboxActions({
    api,
    activeSyncHours,
    isReplySubmitting,
    applyCounts: data.applyCounts,
    beginLocalMutation: data.beginLocalMutation,
    endLocalMutation: data.endLocalMutation,
    invalidateTodoContext: data.invalidateTodoContext,
    loadContext: data.loadContext,
    loadFrequentReactions: data.loadFrequentReactions,
    onSetActivePopover: setActivePopover,
    onLocalAgyUpdated: handleLocalAgyUpdated,
    onChangeSlackAgyConfig,
    onDoctorReport,
    onNotify,
  });

  useEffect(() => {
    setActivePopover('none');
  }, [data.effectiveSelectedId]);

  // Hydrate SQLite persisted drafts on mount (cross-device sync with Mobile Companion)
  useEffect(() => {
    let active = true;
    void api
      .listSlackDrafts()
      .then((res) => {
        if (!active || !res.ok) {
          return;
        }
        hydrateComposerDraftsFromServer(draftCacheRef.current, res.drafts);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api]);

  // Listen to draft_updated & assist_stream events across all todos (even when composer is unmounted)
  useEffect(() => {
    const unsubscribe = api.onSlackEvent((event: SlackPushEvent) => {
      if (event.type === 'draft_updated') {
        applyRemoteDraftUpdate(draftCacheRef.current, event.todoId, event.draft);
        return;
      }
      if (event.type === 'assist_stream') {
        if (event.action === 'summarize') {
          const expectedReqId = summaryRequestIdsRef.current[event.todoId];
          if (!expectedReqId || (event.requestId && event.requestId !== expectedReqId)) {
            return;
          }
          setSummaryByTodoId((prev) => {
            const current = prev[event.todoId];
            return {
              ...prev,
              [event.todoId]: {
                status: event.done ? 'ready' : 'streaming',
                text: event.fullText,
                collapsed: current?.collapsed ?? false,
                requestId: event.requestId ?? expectedReqId,
              },
            };
          });
        } else {
          applyComposerAssistStream(draftCacheRef.current, event);
        }
      }
    });
    return unsubscribe;
  }, [api]);

  useEffect(() => {
    const cache = draftCacheRef.current;
    return () => {
      clearAllPendingDraftSaves(cache);
      void api.cancelSlackReplyAssist().catch(() => undefined);
    };
  }, [api]);

  const selectAdjacentTodoRef = useRef(data.selectAdjacentTodo);
  selectAdjacentTodoRef.current = data.selectAdjacentTodo;
  const activePopoverRef = useRef(activePopover);
  activePopoverRef.current = activePopover;
  useEffect(() => {
    if (!isActive || actions.doctorModalOpen || pendingBatchAction !== null) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (document.querySelector('[aria-modal="true"]')) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        if (event.key.toLowerCase() === 'f') {
          const input = sidebarSearchInputRef.current;
          if (input) {
            event.preventDefault();
            input.focus();
            input.select();
          }
        }
        return;
      }
      if (
        activePopoverRef.current !== 'none' ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      if (
        isEditableKeyboardTarget(event.target) ||
        isEditableKeyboardTarget(document.activeElement)
      ) {
        return;
      }
      if (event.key === '/') {
        const input = sidebarSearchInputRef.current;
        if (input) {
          event.preventDefault();
          input.focus();
          input.select();
        }
        return;
      }
      if (event.key === 'j' || event.key === 'ArrowDown') {
        if (selectAdjacentTodoRef.current('next')) {
          event.preventDefault();
        }
      } else if (event.key === 'k' || event.key === 'ArrowUp') {
        if (selectAdjacentTodoRef.current('prev')) {
          event.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [actions.doctorModalOpen, isActive, pendingBatchAction]);

  const handleSelectSyncHours = useCallback(
    async (hours: SlackSyncHours): Promise<void> => {
      setLocalSyncHours(hours);
      if (onChangeSlackSyncHours) {
        await onChangeSlackSyncHours(hours);
      }
    },
    [onChangeSlackSyncHours],
  );

  const handleRetryLoad = useCallback((): void => {
    void data.refreshCurrentFilter();
  }, [data.refreshCurrentFilter]);

  const handleCollapseContext = useCallback((): void => {
    data.setContextExpanded(false);
  }, [data.setContextExpanded]);

  const [slackDrawerTarget, setSlackDrawerTarget] = useState<ParsedSlackPermalink | null>(null);
  const [githubDrawerTarget, setGithubDrawerTarget] = useState<ParsedGitHubLink | null>(null);
  const handleCloseSlackDrawer = useCallback((): void => {
    setSlackDrawerTarget(null);
  }, []);
  const handleCloseGitHubDrawer = useCallback((): void => {
    setGithubDrawerTarget(null);
  }, []);
  const slackRawItemsRef = useRef(data.rawItems);
  slackRawItemsRef.current = data.rawItems;

  const handleJumpToSlackTodo = useCallback(
    (todoId: number, status: SlackTodoStatus): void => {
      setSlackDrawerTarget(null);
      setGithubDrawerTarget(null);
      void data.focusTodoById(todoId, {
        expandContext: true,
        preferredStatus: status,
      });
    },
    [data.focusTodoById],
  );

  const handleOpenSlackPermalinkInApp = useCallback(
    (rawUrl: string, preview?: SlackPermalinkPreview): void => {
      const parsed = parseSlackPermalink(rawUrl);
      if (!parsed) {
        actions.handleOpenPermalink(rawUrl);
        return;
      }
      if (preview && preview.matchingTodoId !== null && preview.matchingTodoStatus !== null) {
        handleJumpToSlackTodo(preview.matchingTodoId, preview.matchingTodoStatus);
        return;
      }
      const localHit = findMatchingSlackTodoByPermalink(slackRawItemsRef.current, parsed);
      if (localHit) {
        handleJumpToSlackTodo(localHit.id, localHit.status);
        return;
      }
      setGithubDrawerTarget(null);
      setSlackDrawerTarget(parsed);
    },
    [actions.handleOpenPermalink, handleJumpToSlackTodo],
  );

  const handleOpenGitHubLinkInApp = useCallback(
    (rawUrl: string): void => {
      const parsed = parseGitHubLink(rawUrl);
      if (!parsed) {
        actions.handleOpenPermalink(rawUrl);
        return;
      }
      setSlackDrawerTarget(null);
      setGithubDrawerTarget(parsed);
    },
    [actions.handleOpenPermalink],
  );

  const handleOpenGitHubDrawerInlineUrl = useCallback(
    (url: string): void => {
      if (parseSlackPermalink(url)) {
        handleOpenSlackPermalinkInApp(url);
        return;
      }
      if (parseGitHubLink(url)) {
        handleOpenGitHubLinkInApp(url);
        return;
      }
      actions.handleOpenPermalink(url);
    },
    [actions.handleOpenPermalink, handleOpenGitHubLinkInApp, handleOpenSlackPermalinkInApp],
  );

  const handleRefreshContext = useCallback(
    (todoId: number): void => {
      void data.loadContext(todoId, { force: true });
    },
    [data.loadContext],
  );

  const handleRefreshReactions = useCallback((): void => {
    void data.loadFrequentReactions(true);
  }, [data.loadFrequentReactions]);

  const handleRefreshMentionTargets = useCallback((): void => {
    void data.loadMentionTargets(true);
  }, [data.loadMentionTargets]);

  const handleTriggerDoctor = useCallback((): void => {
    void actions.handleRunDoctor();
  }, [actions.handleRunDoctor]);

  const handleTriggerSync = useCallback((): void => {
    void actions.handleSync();
  }, [actions.handleSync]);

  const handleTriggerRestartListener = useCallback((): void => {
    void actions.handleRestartListener();
  }, [actions.handleRestartListener]);

  const handleRequestBatchGroupAction = useCallback(
    (group: TodoChannelGroup, targetStatus: 'done' | 'ignored'): void => {
      setPendingBatchAction({ group, targetStatus });
    },
    [],
  );

  const handleConfirmBatchGroupAction = useCallback(async (): Promise<void> => {
    if (!pendingBatchAction) {
      return;
    }
    const { group, targetStatus } = pendingBatchAction;
    const ok = await actions.handleBatchStatusUpdate(group.items, targetStatus, group.label);
    if (ok) {
      setPendingBatchAction(null);
    }
  }, [actions, pendingBatchAction]);

  const applySlackSettingsPatch = useCallback(
    async (patch: SlackPreferencesPatch): Promise<void> => {
      if (onUpdateSlackSettings) {
        await onUpdateSlackSettings(patch);
        return;
      }
      const next = await api.updateSlackSettings(patch);
      setLocalMutedChannelIds(next.slackMutedChannelIds);
      setLocalMutedChannelNames(next.slackMutedChannelNames);
      setLocalMutedBotIds(next.slackMutedBotIds);
    },
    [api, onUpdateSlackSettings],
  );

  const handleMuteChannel = useCallback(
    (channelId: string, channelName: string): void => {
      const cleanName = channelName.trim().replace(/^#+/, '') || channelId;
      const nextIds = mutedChannelIds.includes(channelId)
        ? [...mutedChannelIds]
        : [...mutedChannelIds, channelId];
      const nextNames = { ...mutedChannelNames, [channelId]: cleanName };
      void applySlackSettingsPatch({
        slackMutedChannelIds: nextIds,
        slackMutedChannelNames: nextNames,
      })
        .then(() => {
          onNotify(
            `已静音 ${formatChannelDisplayName(cleanName)}，后续消息将不再进入收件箱（可在设置随时解除）`,
            'emerald',
          );
        })
        .catch((error: unknown) => {
          onNotify(getErrorMessage(error, '静音频道失败'), 'crimson');
        });
    },
    [applySlackSettingsPatch, mutedChannelIds, mutedChannelNames, onNotify],
  );

  const handleMuteBot = useCallback(
    (botId: string, botLabel: string): void => {
      const trimmedId = botId.trim();
      if (!trimmedId) {
        return;
      }
      const nextIds = mutedBotIds.includes(trimmedId)
        ? [...mutedBotIds]
        : [...mutedBotIds, trimmedId];
      void applySlackSettingsPatch({ slackMutedBotIds: nextIds })
        .then(() => {
          onNotify(`已屏蔽 Bot ${botLabel}（${trimmedId}），可在设置随时解除`, 'emerald');
        })
        .catch((error: unknown) => {
          onNotify(getErrorMessage(error, '屏蔽 Bot 失败'), 'crimson');
        });
    },
    [applySlackSettingsPatch, mutedBotIds, onNotify],
  );

  const ensureContextForTodo = data.ensureContextForTodo;
  const handleTriggerSummary = useCallback(
    async (todo: SlackTodoItem): Promise<void> => {
      if (draftCacheRef.current.assistInFlight !== null) {
        return;
      }
      if (Object.values(summaryByTodoIdRef.current).some((s) => s.status === 'streaming')) {
        return;
      }
      const requestId = createClientId('agy-sum');
      summaryRequestIdsRef.current[todo.id] = requestId;
      const existingSummary = summaryByTodoIdRef.current[todo.id];
      previousSummaryByTodoIdRef.current[todo.id] =
        existingSummary?.status === 'ready' ? existingSummary : undefined;
      setSummaryByTodoId((prev) => ({
        ...prev,
        [todo.id]: {
          status: 'streaming',
          text: '',
          collapsed: false,
          requestId,
        },
      }));
      try {
        const ctxResult = await ensureContextForTodo(todo.id);
        if (summaryRequestIdsRef.current[todo.id] !== requestId) {
          return;
        }
        const contextMessages = normalizeSlackAssistContextMessages(ctxResult.messages);
        const res = await api.assistSlackReply({
          todoId: todo.id,
          action: 'summarize',
          draftText: '',
          contextMessages,
          requestId,
        });
        if (summaryRequestIdsRef.current[todo.id] !== requestId) {
          return;
        }
        delete summaryRequestIdsRef.current[todo.id];
        if (res.ok) {
          delete previousSummaryByTodoIdRef.current[todo.id];
          setSummaryByTodoId((prev) => ({
            ...prev,
            [todo.id]: {
              status: 'ready',
              text: res.text,
              collapsed: false,
              requestId,
            },
          }));
        } else {
          setSummaryByTodoId((prev) => ({
            ...prev,
            [todo.id]: {
              status: 'error',
              text: prev[todo.id]?.text ?? '',
              errorMessage: res.message,
              collapsed: false,
              requestId,
            },
          }));
          onNotify(res.message, res.message.includes('已取消') ? 'neutral' : 'crimson');
        }
      } catch (error: unknown) {
        if (summaryRequestIdsRef.current[todo.id] !== requestId) {
          return;
        }
        delete summaryRequestIdsRef.current[todo.id];
        const message = getErrorMessage(error, '生成线程摘要失败');
        setSummaryByTodoId((prev) => ({
          ...prev,
          [todo.id]: {
            status: 'error',
            text: prev[todo.id]?.text ?? '',
            errorMessage: message,
            collapsed: false,
            requestId,
          },
        }));
        onNotify(message, 'crimson');
      }
    },
    [api, ensureContextForTodo, onNotify],
  );

  const handleCancelSummary = useCallback(
    (todoId: number): void => {
      delete summaryRequestIdsRef.current[todoId];
      const priorSummary = previousSummaryByTodoIdRef.current[todoId];
      delete previousSummaryByTodoIdRef.current[todoId];
      setSummaryByTodoId((prev) => {
        if (!(todoId in prev)) {
          return prev;
        }
        if (priorSummary) {
          return { ...prev, [todoId]: priorSummary };
        }
        const next = { ...prev };
        delete next[todoId];
        return next;
      });
      void api.cancelSlackReplyAssist().catch(() => undefined);
    },
    [api],
  );

  const isAnySummaryBusy = Object.values(summaryByTodoId).some((s) => s.status === 'streaming');
  const isAnyAgyBusy = composerAssistBusy || isAnySummaryBusy;

  const handleToggleSummaryCollapse = useCallback((todoId: number): void => {
    setSummaryByTodoId((prev) => {
      const current = prev[todoId];
      if (!current) {
        return prev;
      }
      return {
        ...prev,
        [todoId]: { ...current, collapsed: !current.collapsed },
      };
    });
  }, []);

  const selectedSessionReactions =
    data.effectiveSelectedId !== null
      ? actions.sessionReactionsByTodoId[data.effectiveSelectedId] ?? EMPTY_REACTION_LIST
      : EMPTY_REACTION_LIST;
  const selectedRemovedReactions =
    data.effectiveSelectedId !== null
      ? actions.removedReactionsByTodoId[data.effectiveSelectedId] ?? EMPTY_REACTION_LIST
      : EMPTY_REACTION_LIST;
  const selectedSummaryState =
    data.effectiveSelectedId !== null ? summaryByTodoId[data.effectiveSelectedId] : undefined;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <SlackInboxTopBar
        listenerStatus={listenerState.status}
        localImDisconnected={localImDisconnected}
        startingLocalIm={startingLocalIm}
        onStartLocalIm={onStartLocalIm}
        activeFilter={data.activeFilter}
        counts={data.counts}
        activeSyncHours={activeSyncHours}
        loading={data.listState.status === 'loading'}
        syncing={actions.syncing}
        restartingListener={actions.restartingListener}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={handleToggleSidebar}
        onSelectFilter={data.setActiveFilter}
        onChangeSyncHours={handleSelectSyncHours}
        onSync={handleTriggerSync}
        onRestartListener={handleTriggerRestartListener}
        onRunDoctor={handleTriggerDoctor}
        onOpenSettings={onOpenSettings}
      />

      {/* Main Split Workspace */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {!sidebarCollapsed ? (
          <SlackTodoSidebar
            listenerState={listenerState}
            localImDisconnected={localImDisconnected}
            startingLocalIm={startingLocalIm}
            onStartLocalIm={onStartLocalIm}
            activeFilter={data.activeFilter}
            listState={data.listState}
            rawItems={data.rawItems}
            filteredItems={data.filteredItems}
            channelGroups={data.channelGroups}
            flatSortedItems={data.flatSortedItems}
            groupByChannel={data.groupByChannel}
            collapsedGroupKeys={data.collapsedGroupKeys}
            effectiveSelectedId={data.effectiveSelectedId}
            searchQuery={data.searchQuery}
            sourceFilter={data.sourceFilter}
            hasActiveSearchFilter={data.hasActiveSearchFilter}
            searchInputRef={sidebarSearchInputRef}
            batchUpdating={actions.batchUpdating}
            customEmojiMap={data.customEmojiMap}
            onChangeSearchQuery={data.setSearchQuery}
            onChangeSourceFilter={data.setSourceFilter}
            onResetSearchFilter={data.resetSearchFilter}
            onSetGroupByChannel={data.setGroupByChannel}
            onToggleChannelGroup={data.toggleChannelGroup}
            onRequestBatchGroupAction={handleRequestBatchGroupAction}
            onSelectTodo={data.selectTodo}
            onRetryLoad={handleRetryLoad}
            onRunDoctor={handleTriggerDoctor}
          />
        ) : null}

        {/* Right Pane: Full-Bleed Slack-Native Workspace */}
        <main className="flex flex-1 min-h-0 flex-col overflow-hidden bg-sf-surface">
          {!data.selectedTodo ? (
            <SlackEmptyPane
              listState={data.listState}
              rawItemsCount={data.rawItems.length}
              hasActiveSearchFilter={data.hasActiveSearchFilter}
              activeFilter={data.activeFilter}
              listenerState={listenerState}
              localImDisconnected={localImDisconnected}
              startingLocalIm={startingLocalIm}
              onStartLocalIm={onStartLocalIm}
              counts={data.counts}
              syncing={actions.syncing}
              restartingListener={actions.restartingListener}
              activeSyncLabel={activeSyncLabel}
              onSync={handleTriggerSync}
              onRestartListener={handleTriggerRestartListener}
              onSelectFilter={data.setActiveFilter}
              onResetSearchFilter={data.resetSearchFilter}
              onRunDoctor={handleTriggerDoctor}
              onOpenSettings={onOpenSettings}
            />
          ) : (
            <div className="flex h-full w-full min-h-0 flex-col">
              <SlackMessageThread
                api={api}
                todo={data.selectedTodo}
                aggregatedTodos={data.selectedAggregatedTodos}
                autoExpandContext={data.autoExpandContext}
                contextExpanded={data.contextExpanded}
                contextState={data.contextState}
                cachedContext={data.selectedCachedContext}
                sessionReactions={selectedSessionReactions}
                removedReactions={selectedRemovedReactions}
                submittingReaction={actions.submittingReaction}
                reactionOptions={data.reactionOptions}
                customEmojiMap={data.customEmojiMap}
                mutedChannelIds={mutedChannelIds}
                mutedBotIds={mutedBotIds}
                summaryState={selectedSummaryState}
                agyBusy={isAnyAgyBusy}
                onOpenUrl={actions.handleOpenPermalink}
                onOpenSlackPermalink={handleOpenSlackPermalinkInApp}
                onOpenGitHubLink={handleOpenGitHubLinkInApp}
                onSelectTodo={data.selectTodo}
                onToggleContext={data.handleToggleContext}
                onCollapseContext={handleCollapseContext}
                onRefreshContext={handleRefreshContext}
                onToggleReaction={actions.handleToggleReaction}
                onMuteChannel={handleMuteChannel}
                onMuteBot={handleMuteBot}
                onTriggerSummary={handleTriggerSummary}
                onCancelSummary={handleCancelSummary}
                onToggleSummaryCollapse={handleToggleSummaryCollapse}
              />

              {/* Bottom Docked Zone: Unified Flat Reactions / Triage Strip + Slack Reply Composer */}
              <div className="shrink-0 border-t border-[var(--sf-border-subtle)] px-5 pb-4 pt-2.5 space-y-2.5">
                <SlackReactionBar
                  todo={data.selectedTodo}
                  reactionOptions={data.reactionOptions}
                  customEmojiMap={data.customEmojiMap}
                  hasCustomEmojiImages={data.hasCustomEmojiImages}
                  loadingReactions={data.loadingReactions}
                  submittingReaction={actions.submittingReaction}
                  submittingReply={isReplySubmitting}
                  updatingStatus={actions.updatingStatus}
                  activePopover={activePopover}
                  isAggregatedCluster={(data.selectedAggregatedTodos?.length ?? 0) > 1}
                  aggregatedCount={data.selectedAggregatedTodos?.length ?? 1}
                  onSetActivePopover={setActivePopover}
                  onReact={actions.handleExplicitReaction}
                  onRefreshReactions={handleRefreshReactions}
                  onUpdateStatus={(todo, nextStatus, until) =>
                    void actions.handleStatusUpdate(
                      todo,
                      nextStatus,
                      until,
                      data.selectedAggregatedTodos,
                    )
                  }
                />

                <SlackReplyComposer
                  api={api}
                  todo={data.selectedTodo}
                  cachedContextMessages={data.selectedTodoContextMessages}
                  customEmojiMap={data.customEmojiMap}
                  mentionTargets={data.mentionTargets}
                  mentionDirectoryCounts={data.mentionDirectoryCounts}
                  loadingMentionTargets={data.loadingMentionTargets}
                  activeAgyModel={activeAgyModel}
                  activeAgyEffort={activeAgyEffort}
                  savingAgyConfig={actions.savingAgyConfig}
                  externalAgyBusy={isAnySummaryBusy}
                  activePopover={activePopover}
                  draftCacheRef={draftCacheRef}
                  onSetActivePopover={setActivePopover}
                  onUpdateAgyConfig={actions.handleUpdateAgyModelEffort}
                  onOpenSettings={onOpenSettings}
                  onRefreshMentionTargets={handleRefreshMentionTargets}
                  ensureContextForTodo={data.ensureContextForTodo}
                  onOpenUrl={actions.handleOpenPermalink}
                  onBeginLocalMutation={data.beginLocalMutation}
                  onEndLocalMutation={data.endLocalMutation}
                  onReplySuccess={actions.handleReplySuccess}
                  onSubmittingChange={setIsReplySubmitting}
                  onNotify={onNotify}
                />
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Channel Group Batch Status Confirmation Modal */}
      {pendingBatchAction ? (
        <SpacefoldModal
          title={
            pendingBatchAction.targetStatus === 'done'
              ? '确认整组标为已完成？'
              : '确认整组忽略？'
          }
          subtitle={`${pendingBatchAction.group.label} · 共 ${pendingBatchAction.group.items.length} 条待办`}
          busy={actions.batchUpdating}
          onClose={() => {
            if (!actions.batchUpdating) {
              setPendingBatchAction(null);
            }
          }}
          maxWidthClass="max-w-md"
          footer={
            <>
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={actions.batchUpdating}
                onClick={() => setPendingBatchAction(null)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                variant={pendingBatchAction.targetStatus === 'done' ? 'primary' : 'danger'}
                size="sm"
                icon={pendingBatchAction.targetStatus === 'done' ? 'checkMark' : 'closeX'}
                loading={actions.batchUpdating}
                onClick={() => void handleConfirmBatchGroupAction()}
              >
                {pendingBatchAction.targetStatus === 'done' ? '确认整组完成' : '确认整组忽略'}
              </SpacefoldButton>
            </>
          }
        >
          <p className="text-xs leading-relaxed text-sf-muted">
            将{' '}
            <strong className="font-medium text-sf-text">
              {pendingBatchAction.group.label}
            </strong>{' '}
            中的{' '}
            <strong className="font-medium text-sf-text sf-tabular">
              {pendingBatchAction.group.items.length}
            </strong>{' '}
            条待办批量标记为「
            {pendingBatchAction.targetStatus === 'done' ? '已完成' : '已忽略'}
            」。操作完成后可通过右下角提示栏中的「撤销」一键恢复原状态。
          </p>
        </SpacefoldModal>
      ) : null}

      {slackDrawerTarget ? (
        <SlackPermalinkThreadDrawer
          api={api}
          target={slackDrawerTarget}
          customEmojiMap={data.customEmojiMap}
          onClose={handleCloseSlackDrawer}
          onNavigatePermalink={handleOpenSlackPermalinkInApp}
          onOpenGitHubLink={handleOpenGitHubLinkInApp}
          onJumpToTodo={handleJumpToSlackTodo}
          onOpenExternalUrl={actions.handleOpenPermalink}
          onNotify={onNotify}
        />
      ) : null}

      {githubDrawerTarget ? (
        <GitHubLinkDetailDrawer
          api={api}
          target={githubDrawerTarget}
          onClose={handleCloseGitHubDrawer}
          onOpenUrl={handleOpenGitHubDrawerInlineUrl}
          onOpenExternalUrl={actions.handleOpenPermalink}
        />
      ) : null}

      {/* Doctor Diagnostics Modal */}
      {actions.doctorModalOpen ? (
        <SpacefoldModal
          title="Slack 收件箱自检（Doctor）"
          subtitle="核验本地配置、SQLite WAL、User Auth 与 Socket Mode 通道"
          onClose={() => actions.setDoctorModalOpen(false)}
          maxWidthClass="max-w-xl"
          footer={
            <SpacefoldButton
              variant="secondary"
              size="sm"
              onClick={() => actions.setDoctorModalOpen(false)}
            >
              关闭
            </SpacefoldButton>
          }
        >
          <SlackDoctorPanel state={actions.doctorState} onRunDoctor={actions.handleRunDoctor} />
        </SpacefoldModal>
      ) : null}
    </div>
  );
});
