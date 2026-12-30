import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import {
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  DEFAULT_SLACK_SYNC_HOURS,
  SLACK_SYNC_HOUR_OPTIONS,
  clampAgyEffortForModel,
  formatSlackSyncHoursLabel,
  normalizeSlackAssistContextMessages,
  stripAgyEffortSuffix,
  type AgyEffortLevel,
  type SlackSyncHours,
} from '../../../shared/constants';
import {
  LocalImManagedChannelIdSchema,
  type LocalImChat,
  type LocalImFolder,
  type LocalImManagedSlackChannel,
  type LocalImPushEvent,
  type LocalImSearchResultItem,
  type LocalImSlackHandoffTarget,
} from '../../../shared/local-im-types';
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
import {
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldModal,
  type StatusTone,
} from '../../components/ui';
import { createClientId, getErrorMessage } from '../../lib/bridge';
import { isEditableKeyboardTarget } from '../../lib/shortcuts';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import type { ImAttachmentImage } from '../im/ImAttachmentGallery';
import { ImChannelPane } from '../im/ImChannelPane';
import { ImChatList, type ImChatListSlackIntegration } from '../im/ImChatList';
import { ImComposer } from '../im/ImComposer';
import { ImContextHeader } from '../im/ImContextHeader';
import { ImCreateModal, type ImCreateModalMode } from '../im/ImCreateModal';
import {
  ImFilePreviewModal,
  ImImageLightboxModal,
  type ImFilePreviewTarget,
} from '../im/ImFilePreviewModal';
import { ImMessageStream } from '../im/ImMessageStream';
import { ImOfflineWorkspace } from '../im/ImOfflineWorkspace';
import { ImRecoveryBanner } from '../im/ImRecoveryBanner';
import { useImViewActions } from '../im/useImViewActions';
import { useLocalImStore, type ImFocusTarget } from '../im/useLocalImStore';
import { SlackDoctorPanel } from '../slack/SlackDoctorPanel';
import { SlackEmptyPane } from '../slack/SlackEmptyPane';
import { SlackMessageThread, type SlackThreadSummaryState } from '../slack/SlackMessageThread';
import { SlackPermalinkThreadDrawer } from '../slack/SlackPermalinkThreadDrawer';
import { GitHubLinkDetailDrawer } from './GitHubLinkDetailDrawer';
import { SlackReactionBar } from '../slack/SlackReactionBar';
import { SlackReplyComposer } from '../slack/SlackReplyComposer';
import { SlackTodoSidebar } from '../slack/SlackTodoSidebar';
import {
  applyComposerAssistStream,
  applyRemoteDraftUpdate,
  clearAllPendingDraftSaves,
  createSlackComposerDraftCache,
  hydrateComposerDraftsFromServer,
  type SlackComposerDraftCache,
} from '../slack/hooks/useSlackComposer';
import { useSlackInboxActions } from '../slack/hooks/useSlackInboxActions';
import { useSlackInboxData } from '../slack/hooks/useSlackInboxData';
import {
  EMPTY_REACTION_LIST,
  FILTER_TABS,
  formatChannelDisplayName,
  type SlackActivePopover,
  type SlackInboxNotifyOptions,
  type TodoChannelGroup,
} from '../slack/slack-ui-utils';

export type UnifiedMessagesPaneKind = 'im' | 'slack';

export interface UnifiedMessagesViewProps {
  readonly api: SpacefoldDeskApi;
  readonly isActive?: boolean;
  // Slack props
  readonly listenerState: SlackListenerState;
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
  readonly onOpenSlackSettings?: () => void;
  // Agent IM props
  readonly imFocusTarget: ImFocusTarget | null;
  readonly onClearImFocusTarget: () => void;
  readonly onImUnreadTotalChange?: (total: number) => void;
  readonly onOpenGeneralSettings?: () => void;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly onNotify: (
    message: string,
    tone: StatusTone,
    options?: SlackInboxNotifyOptions,
  ) => void;
}

interface PendingBatchGroupAction {
  readonly group: TodoChannelGroup;
  readonly targetStatus: 'done' | 'ignored';
}

const HANDOFF_TARGET_LABELS: Readonly<Record<LocalImSlackHandoffTarget, string>> = {
  assistant: '主助手',
  engineering: '工程交付',
  automation: '自动化中心',
};

export const UnifiedMessagesView = memo(function UnifiedMessagesView({
  api,
  isActive = true,
  listenerState,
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
  onOpenSlackSettings,
  imFocusTarget,
  onClearImFocusTarget,
  onImUnreadTotalChange,
  onOpenGeneralSettings,
  onOpenExternalUrl,
  onNotify,
}: UnifiedMessagesViewProps): ReactElement {
  const [sidebarMode, setSidebarMode] = useState<'im' | 'slack'>(() =>
    focusTodoId !== null ? 'slack' : 'im',
  );
  const [activePaneKind, setActivePaneKind] = useState<UnifiedMessagesPaneKind>(() =>
    focusTodoId !== null ? 'slack' : 'im',
  );

  // -------------------------------------------------------------------------
  // 1. Agent IM Store & Modals
  // -------------------------------------------------------------------------

  const notifySimple = useCallback(
    (message: string, tone: StatusTone): void => {
      onNotify(message, tone);
    },
    [onNotify],
  );

  const imStore = useLocalImStore({
    api,
    isActive: isActive && activePaneKind === 'im',
    focusTarget: imFocusTarget,
    onClearFocusTarget: onClearImFocusTarget,
    onUnreadTotalChange: onImUnreadTotalChange,
    onNotify: notifySimple,
  });

  const [createModalMode, setCreateModalMode] = useState<ImCreateModalMode | null>(null);
  const [pendingDeleteChat, setPendingDeleteChat] = useState<LocalImChat | null>(null);
  const [deletingChat, setDeletingChat] = useState(false);
  const [filePreviewTarget, setFilePreviewTarget] = useState<ImFilePreviewTarget | null>(null);
  const [lightboxImage, setLightboxImage] = useState<ImAttachmentImage | null>(null);
  const [slackDrawerTarget, setSlackDrawerTarget] = useState<ParsedSlackPermalink | null>(null);
  const [githubDrawerTarget, setGithubDrawerTarget] = useState<ParsedGitHubLink | null>(null);
  const [syncHoursMenuOpen, setSyncHoursMenuOpen] = useState<boolean>(false);
  const syncHoursMenuRef = useRef<HTMLDivElement | null>(null);
  const closeSyncHoursMenu = useCallback((): void => {
    setSyncHoursMenuOpen(false);
  }, []);
  useDismissableLayer({
    open: syncHoursMenuOpen,
    containerRef: syncHoursMenuRef,
    onDismiss: closeSyncHoursMenu,
  });

  const imSearchInputRef = useRef<HTMLInputElement | null>(null);
  const slackSearchInputRef = useRef<HTMLInputElement | null>(null);

  const isImDisconnected = imStore.status === null || !imStore.status.connected;
  const selectedChatRef = useRef(imStore.selectedChat);
  selectedChatRef.current = imStore.selectedChat;
  const imChatsRef = useRef(imStore.chats);
  imChatsRef.current = imStore.chats;

  const imActions = useImViewActions({
    api,
    activeFolder: imStore.activeFolder,
    chats: imStore.chats,
    selectedChat: imStore.selectedChat,
    selectedChatId: imStore.selectedChatId,
    selectedTopic: imStore.selectedTopic,
    selectedTopicId: imStore.selectedTopicId,
    isDisconnected: isImDisconnected,
    composerCacheRef: imStore.composerCacheRef,
    setActiveFolder: imStore.setActiveFolder,
    handleSelectChat: imStore.handleSelectChat,
    handleSendAction: imStore.handleSendAction,
    handleSendMessage: imStore.handleSendMessage,
    handleTogglePinChat: imStore.handleTogglePinChat,
    handleToggleMuteChat: imStore.handleToggleMuteChat,
    handlePatchTopic: imStore.handlePatchTopic,
    onOpenExternalUrl,
    onNotify: notifySimple,
  });

  // -------------------------------------------------------------------------
  // 2. Managed Slack Channels Cache (synced from local-im-agent)
  // -------------------------------------------------------------------------

  const [managedSlackChannels, setManagedSlackChannels] = useState<
    readonly LocalImManagedSlackChannel[]
  >([]);

  const refreshManagedSlackChannels = useCallback(async (): Promise<void> => {
    if (!api.im?.getManagedSlackChannels) {
      return;
    }
    try {
      const res = await api.im.getManagedSlackChannels();
      if (res.ok) {
        setManagedSlackChannels(res.channels);
      }
    } catch {
      // Non-fatal: keep last known managed channel list
    }
  }, [api.im]);

  useEffect(() => {
    void refreshManagedSlackChannels();
  }, [refreshManagedSlackChannels]);

  useEffect(() => {
    if (!api.im?.onEvent) {
      return undefined;
    }
    return api.im.onEvent((event: LocalImPushEvent) => {
      if (event.type === 'im_status') {
        if (event.status.connected) {
          void refreshManagedSlackChannels();
        } else {
          // Clear stale "自动化托管" badges immediately when IM disconnects
          setManagedSlackChannels([]);
        }
      } else if (
        event.type === 'im_ready' ||
        (event.type === 'im_slack_bridge' && event.event.type === 'managed_channels_changed')
      ) {
        void refreshManagedSlackChannels();
      }
    });
  }, [api.im, refreshManagedSlackChannels]);

  const managedChannelMap = useMemo<ReadonlyMap<string, LocalImManagedSlackChannel>>(() => {
    const map = new Map<string, LocalImManagedSlackChannel>();
    for (const item of managedSlackChannels) {
      if (!map.has(item.channelId)) {
        map.set(item.channelId, item);
      }
    }
    return map;
  }, [managedSlackChannels]);

  // -------------------------------------------------------------------------
  // 3. Slack Inbox State, Draft Cache, AI Assist Stream & Actions
  // -------------------------------------------------------------------------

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

  const slackData = useSlackInboxData({
    api,
    listenerStatus: listenerState.status,
    focusTodoId,
    useFlatNavigationOrder: sidebarMode !== 'slack',
    onClearFocusTodo,
    onCountsUpdated,
    onListenerStateUpdated,
    onNotify: notifySimple,
  });

  // Maintain dedicated pending list so "Slack 待办" in `全部` stays populated even if Slack tab is viewing done/replied
  const [cachedPendingSlackTodos, setCachedPendingSlackTodos] = useState<readonly SlackTodoItem[]>(
    [],
  );

  useEffect(() => {
    if (slackData.activeFilter === 'pending' && slackData.listState.status === 'ready') {
      setCachedPendingSlackTodos(slackData.listState.items);
    }
  }, [slackData.activeFilter, slackData.listState]);

  const pendingSlackTodos =
    slackData.activeFilter === 'pending' && slackData.listState.status === 'ready'
      ? slackData.listState.items
      : cachedPendingSlackTodos;

  const handleLocalAgyUpdated = useCallback((model: string, effort: AgyEffortLevel): void => {
    setLocalAgyModel(model);
    setLocalAgyEffort(effort);
  }, []);

  const slackActions = useSlackInboxActions({
    api,
    activeSyncHours,
    isReplySubmitting,
    applyCounts: slackData.applyCounts,
    beginLocalMutation: slackData.beginLocalMutation,
    endLocalMutation: slackData.endLocalMutation,
    invalidateTodoContext: slackData.invalidateTodoContext,
    loadContext: slackData.loadContext,
    loadFrequentReactions: slackData.loadFrequentReactions,
    onSetActivePopover: setActivePopover,
    onLocalAgyUpdated: handleLocalAgyUpdated,
    onChangeSlackAgyConfig,
    onDoctorReport,
    onNotify,
  });

  useEffect(() => {
    setActivePopover('none');
  }, [slackData.effectiveSelectedId]);

  // Hydrate persisted Slack drafts on mount
  useEffect(() => {
    let active = true;
    void api
      .listSlackDrafts()
      .then((res) => {
        if (!active || !res.ok) return;
        hydrateComposerDraftsFromServer(draftCacheRef.current, res.drafts);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api]);

  // Subscribe to Slack push events (drafts, AI stream, pending cache refresh when on non-pending filter)
  const activeSlackFilterRef = useRef(slackData.activeFilter);
  activeSlackFilterRef.current = slackData.activeFilter;
  useEffect(() => {
    const unsubscribe = api.onSlackEvent((event: SlackPushEvent) => {
      if (event.type === 'todos_updated') {
        if (event.focusTodoId !== undefined) {
          setActivePaneKind('slack');
          if (sidebarModeRef.current === 'im' && activeImFolderRef.current !== 'all') {
            setSidebarMode('slack');
          }
        }
        if (activeSlackFilterRef.current !== 'pending') {
          void api
            .listSlackTodos('pending')
            .then((res) => {
              if (res.ok) {
                setCachedPendingSlackTodos(res.items);
              }
            })
            .catch(() => undefined);
        }
        return;
      }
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

  // Auto-switch right pane (and sync sidebar if hidden by a non-all IM folder) when external focus targets arrive
  const activeImFolderRef = useRef(imStore.activeFolder);
  activeImFolderRef.current = imStore.activeFolder;

  useEffect(() => {
    if (focusTodoId !== null) {
      setActivePaneKind('slack');
      if (sidebarModeRef.current === 'im' && activeImFolderRef.current !== 'all') {
        setSidebarMode('slack');
      }
    }
  }, [focusTodoId]);

  useEffect(() => {
    if (imFocusTarget !== null) {
      setSidebarMode('im');
      setActivePaneKind('im');
    }
  }, [imFocusTarget]);

  // -------------------------------------------------------------------------
  // 4. Unified Keyboard Shortcuts (IME-safe)
  // -------------------------------------------------------------------------

  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const sidebarModeRef = useRef(sidebarMode);
  sidebarModeRef.current = sidebarMode;
  const activePaneKindRef = useRef(activePaneKind);
  activePaneKindRef.current = activePaneKind;
  const selectAdjacentTodoRef = useRef(slackData.selectAdjacentTodo);
  selectAdjacentTodoRef.current = slackData.selectAdjacentTodo;
  const activePopoverRef = useRef(activePopover);
  activePopoverRef.current = activePopover;

  const focusActiveSearch = useCallback((): void => {
    const input =
      sidebarModeRef.current === 'slack'
        ? slackSearchInputRef.current
        : imSearchInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, []);

  useEffect(() => {
    if (!isActive || slackActions.doctorModalOpen || pendingBatchAction !== null) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!isActiveRef.current) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[aria-modal="true"]')) return;

      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        if (event.key.toLowerCase() === 'f') {
          event.preventDefault();
          focusActiveSearch();
        }
        return;
      }

      if (activePaneKindRef.current !== 'slack') {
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
        const input = slackSearchInputRef.current ?? imSearchInputRef.current;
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
  }, [focusActiveSearch, isActive, pendingBatchAction, slackActions.doctorModalOpen]);

  // -------------------------------------------------------------------------
  // 5. Unified Navigation, Slack Handoff & Stable Callbacks
  // -------------------------------------------------------------------------

  const {
    handleDeleteChat,
    handleMarkAllRead,
    handleSelectChat: imSelectChat,
    handleSelectTopic: imSelectTopic,
    handleSelectSearchResult: imSelectSearchResult,
    setActiveFolder: imSetActiveFolder,
    setErrorBanner,
    setFtsMode,
    focusScope: imFocusScope,
  } = imStore;

  const handleSelectFolder = useCallback(
    (folder: LocalImFolder): void => {
      setSidebarMode('im');
      imSetActiveFolder(folder);
    },
    [imSetActiveFolder],
  );

  const handleSelectSlackFolder = useCallback((): void => {
    setSidebarMode('slack');
    setActivePaneKind('slack');
  }, []);

  const handleSelectImChat = useCallback(
    (chatId: string): Promise<void> => {
      const target = imChatsRef.current.find((c) => c.id === chatId);
      if (target?.kind !== 'forum') {
        setActivePaneKind('im');
      }
      return imSelectChat(chatId);
    },
    [imSelectChat],
  );

  const handleSelectImTopic = useCallback(
    (chatId: string, topicId: string): void => {
      setActivePaneKind('im');
      imSelectTopic(chatId, topicId);
    },
    [imSelectTopic],
  );

  const handleSelectImSearchResult = useCallback(
    (item: LocalImSearchResultItem): Promise<void> => {
      setActivePaneKind('im');
      return imSelectSearchResult(item);
    },
    [imSelectSearchResult],
  );

  const { selectTodo: selectSlackTodo, setActiveFilter: setSlackFilter } = slackData;
  const handleSelectSlackTodoFromTree = useCallback(
    (todoId: number): void => {
      if (activeSlackFilterRef.current !== 'pending') {
        setSlackFilter('pending');
      }
      selectSlackTodo(todoId);
      setActivePaneKind('slack');
    },
    [selectSlackTodo, setSlackFilter],
  );

  const handleSelectSlackTodoInFolder = useCallback(
    (todoId: number): void => {
      selectSlackTodo(todoId);
      setActivePaneKind('slack');
    },
    [selectSlackTodo],
  );

  const [handoffBusy, setHandoffBusy] = useState<boolean>(false);
  const handoffInFlightRef = useRef<boolean>(false);
  const ensureContextForTodo = slackData.ensureContextForTodo;
  const selectedTodoContextMessagesRef = useRef(slackData.selectedTodoContextMessages);
  selectedTodoContextMessagesRef.current = slackData.selectedTodoContextMessages;

  const handleHandoffToIm = useCallback(
    async (todo: SlackTodoItem, target: LocalImSlackHandoffTarget): Promise<void> => {
      if (handoffInFlightRef.current) {
        return;
      }
      if (!api.im?.handoffSlackTodo) {
        onNotify('当前版本暂不支持转交 Agent IM', 'crimson');
        return;
      }
      handoffInFlightRef.current = true;
      setHandoffBusy(true);
      try {
        let contextMessages = selectedTodoContextMessagesRef.current;
        if (contextMessages.length === 0) {
          const ctxRes = await ensureContextForTodo(todo.id);
          contextMessages = ctxRes.messages;
        }
        const normalizedContext = normalizeSlackAssistContextMessages(contextMessages);
        const res = await api.im.handoffSlackTodo({
          target,
          channelId: todo.channelId,
          channelName: todo.channelName,
          channelType: todo.channelType,
          ...(todo.threadTs ? { threadTs: todo.threadTs } : {}),
          messageTs: todo.messageTs,
          ...(todo.permalink ? { permalink: todo.permalink } : {}),
          senderName: todo.senderName,
          text: todo.displayText,
          ...(normalizedContext.length > 0 ? { contextMessages: normalizedContext } : {}),
          autoRun: true,
          clientMsgId: createClientId('handoff'),
        });
        if (!res.ok) {
          onNotify(res.message || '转交 Agent IM 失败', 'crimson');
          return;
        }
        const targetLabel = HANDOFF_TARGET_LABELS[target];
        onNotify(
          res.createdTopic
            ? `已转交至 Agent IM（${targetLabel} · 新建专题）`
            : `已转交至 Agent IM（${targetLabel}）`,
          'emerald',
        );
        setSidebarMode('im');
        imSetActiveFolder('all');
        setActivePaneKind('im');
        imFocusScope(res.chatId, res.topicId, res.messageId);
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '转交 Agent IM 失败'), 'crimson');
      } finally {
        handoffInFlightRef.current = false;
        setHandoffBusy(false);
      }
    },
    [api.im, ensureContextForTodo, imFocusScope, imSetActiveFolder, onNotify],
  );

  // IM modal / header callbacks
  const handleMarkAllReadAll = useCallback((): void => {
    void handleMarkAllRead({ folder: 'all' });
  }, [handleMarkAllRead]);

  const handleOpenCreateChatModal = useCallback((): void => {
    setCreateModalMode({ kind: 'chat' });
  }, []);

  const handleOpenCreateTopicModal = useCallback((chat: LocalImChat): void => {
    setCreateModalMode({ kind: 'topic', chatId: chat.id, forumTitle: chat.title });
  }, []);

  const handleCreateTopicForSelected = useCallback((): void => {
    const chat = selectedChatRef.current;
    if (chat) {
      setCreateModalMode({ kind: 'topic', chatId: chat.id, forumTitle: chat.title });
    }
  }, []);

  const handleCloseCreateModal = useCallback((): void => {
    setCreateModalMode(null);
  }, []);

  const handleRequestDeleteChat = useCallback((chat: LocalImChat): void => {
    setPendingDeleteChat(chat);
  }, []);

  const handleDismissErrorBanner = useCallback((): void => {
    setErrorBanner(null);
  }, [setErrorBanner]);

  const handleOpenFileChip = useCallback((fileUrl: string, label: string): void => {
    setFilePreviewTarget({ fileUrl, label });
  }, []);

  const handleCloseFilePreview = useCallback((): void => {
    setFilePreviewTarget(null);
  }, []);

  const handleCloseLightbox = useCallback((): void => {
    setLightboxImage(null);
  }, []);

  const handleCloseSlackDrawer = useCallback((): void => {
    setSlackDrawerTarget(null);
  }, []);

  const handleCloseGitHubDrawer = useCallback((): void => {
    setGithubDrawerTarget(null);
  }, []);

  const slackRawItemsRef = useRef(slackData.rawItems);
  slackRawItemsRef.current = slackData.rawItems;
  const pendingSlackTodosRef = useRef(pendingSlackTodos);
  pendingSlackTodosRef.current = pendingSlackTodos;

  const handleJumpToSlackTodo = useCallback(
    (todoId: number, status: SlackTodoStatus): void => {
      setSlackDrawerTarget(null);
      setGithubDrawerTarget(null);
      setActivePaneKind('slack');
      if (status !== 'pending' || activeImFolderRef.current !== 'all') {
        setSidebarMode('slack');
      }
      void slackData.focusTodoById(todoId, {
        expandContext: true,
        preferredStatus: status,
      });
    },
    [slackData.focusTodoById],
  );

  const handleOpenSlackPermalinkInApp = useCallback(
    (rawUrl: string, preview?: SlackPermalinkPreview): void => {
      const parsed = parseSlackPermalink(rawUrl);
      if (!parsed) {
        imActions.handleOpenUrl(rawUrl);
        return;
      }

      if (preview && preview.matchingTodoId !== null && preview.matchingTodoStatus !== null) {
        handleJumpToSlackTodo(preview.matchingTodoId, preview.matchingTodoStatus);
        return;
      }

      const localHit =
        findMatchingSlackTodoByPermalink(slackRawItemsRef.current, parsed) ??
        findMatchingSlackTodoByPermalink(pendingSlackTodosRef.current, parsed);
      if (localHit) {
        handleJumpToSlackTodo(localHit.id, localHit.status);
        return;
      }

      setGithubDrawerTarget(null);
      setSlackDrawerTarget(parsed);
    },
    [handleJumpToSlackTodo, imActions.handleOpenUrl],
  );

  const handleOpenGitHubLinkInApp = useCallback(
    (rawUrl: string): void => {
      const parsed = parseGitHubLink(rawUrl);
      if (!parsed) {
        imActions.handleOpenUrl(rawUrl);
        return;
      }
      setSlackDrawerTarget(null);
      setGithubDrawerTarget(parsed);
    },
    [imActions.handleOpenUrl],
  );

  const handleOpenImUrlWithSlackIntercept = useCallback(
    (url: string): void => {
      if (parseSlackPermalink(url)) {
        handleOpenSlackPermalinkInApp(url);
        return;
      }
      if (parseGitHubLink(url)) {
        handleOpenGitHubLinkInApp(url);
        return;
      }
      imActions.handleOpenUrl(url);
    },
    [handleOpenGitHubLinkInApp, handleOpenSlackPermalinkInApp, imActions.handleOpenUrl],
  );

  const handleOpenSearch = useCallback((): void => {
    setSidebarMode('im');
    setFtsMode(true);
    window.requestAnimationFrame(() => {
      imSearchInputRef.current?.focus();
      imSearchInputRef.current?.select();
    });
  }, [setFtsMode]);

  const handleConfirmDeleteChat = useCallback(async (): Promise<void> => {
    if (!pendingDeleteChat) return;
    setDeletingChat(true);
    try {
      const ok = await handleDeleteChat(pendingDeleteChat);
      if (ok) setPendingDeleteChat(null);
    } finally {
      setDeletingChat(false);
    }
  }, [handleDeleteChat, pendingDeleteChat]);

  // Slack callbacks
  const handleSelectSyncHours = useCallback(
    async (hours: SlackSyncHours): Promise<void> => {
      setLocalSyncHours(hours);
      if (onChangeSlackSyncHours) {
        await onChangeSlackSyncHours(hours);
      }
    },
    [onChangeSlackSyncHours],
  );

  const handleRetrySlackLoad = useCallback((): void => {
    void slackData.refreshCurrentFilter();
  }, [slackData.refreshCurrentFilter]);

  const handleCollapseContext = useCallback((): void => {
    slackData.setContextExpanded(false);
  }, [slackData.setContextExpanded]);

  const handleRefreshContext = useCallback(
    (todoId: number): void => {
      void slackData.loadContext(todoId, { force: true });
    },
    [slackData.loadContext],
  );

  const handleRefreshReactions = useCallback((): void => {
    void slackData.loadFrequentReactions(true);
  }, [slackData.loadFrequentReactions]);

  const handleRefreshMentionTargets = useCallback((): void => {
    void slackData.loadMentionTargets(true);
  }, [slackData.loadMentionTargets]);

  const handleTriggerDoctor = useCallback((): void => {
    void slackActions.handleRunDoctor();
  }, [slackActions.handleRunDoctor]);

  const handleTriggerSync = useCallback((): void => {
    void slackActions.handleSync();
  }, [slackActions.handleSync]);

  const handleTriggerRestartListener = useCallback((): void => {
    void slackActions.handleRestartListener();
  }, [slackActions.handleRestartListener]);

  const handleRequestBatchGroupAction = useCallback(
    (group: TodoChannelGroup, targetStatus: 'done' | 'ignored'): void => {
      setPendingBatchAction({ group, targetStatus });
    },
    [],
  );

  const handleConfirmBatchGroupAction = useCallback(async (): Promise<void> => {
    if (!pendingBatchAction) return;
    const { group, targetStatus } = pendingBatchAction;
    const ok = await slackActions.handleBatchStatusUpdate(group.items, targetStatus, group.label);
    if (ok) {
      setPendingBatchAction(null);
    }
  }, [pendingBatchAction, slackActions]);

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
      if (!trimmedId) return;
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

  const handleTriggerSummary = useCallback(
    async (todo: SlackTodoItem): Promise<void> => {
      if (draftCacheRef.current.assistInFlight !== null) {
        return;
      }
      if (Object.values(summaryByTodoIdRef.current).some((s) => s.status === 'streaming')) {
        return;
      }
      const requestId = createClientId('ai-sum');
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
        if (!(todoId in prev)) return prev;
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

  const handleToggleSummaryCollapse = useCallback((todoId: number): void => {
    setSummaryByTodoId((prev) => {
      const current = prev[todoId];
      if (!current) return prev;
      return {
        ...prev,
        [todoId]: { ...current, collapsed: !current.collapsed },
      };
    });
  }, []);

  // -------------------------------------------------------------------------
  // 6. Embedded Slack Folder Sidebar Renderer (No double sidebar!)
  // -------------------------------------------------------------------------

  const renderSlackFolderBody = useCallback((): ReactElement => {
    const statusDotClass = isImDisconnected
      ? 'bg-sf-crimson'
      : listenerState.status === 'connected'
        ? 'bg-sf-emerald'
        : listenerState.status === 'connecting' ||
            listenerState.status === 'paused_external_conflict'
          ? 'bg-sf-amber'
          : 'bg-sf-crimson';
    const statusHeadline = isImDisconnected
      ? 'local-im-agent 未连接'
      : listenerState.status === 'connected'
        ? listenerState.team.trim() || listenerState.userLabel.trim() || 'Slack 在线'
        : listenerState.status === 'connecting'
          ? '正在连接 Slack…'
          : listenerState.status === 'paused_external_conflict'
            ? '外部监听冲突'
            : listenerState.status === 'unconfigured'
              ? '未配置 Slack'
              : 'Slack 连接异常';

    return (
      <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
        {/* Streamlined 2-row Slack Header: Single-line 5-tab bar + Compact live status & sync strip */}
        <div className="shrink-0 space-y-2 border-b border-[var(--sf-border-subtle)] px-3 py-2">
          <div
            role="tablist"
            aria-label="Slack 待办分组"
            className="grid grid-cols-5 gap-0.5 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-0.5"
          >
            {FILTER_TABS.map((tab) => {
              const active = slackData.activeFilter === tab.id;
              const badge = slackData.counts[tab.id];
              const emphasizePending = tab.id === 'pending' && badge > 0;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={`${tab.label}（${badge}）`}
                  onClick={() => slackData.setActiveFilter(tab.id)}
                  className={`inline-flex items-center justify-center gap-0.5 rounded-[9px] px-1 py-1 text-[10.5px] leading-none transition-all duration-150 whitespace-nowrap ${
                    active
                      ? 'bg-sf-elevated font-semibold text-sf-text shadow-sm'
                      : 'text-sf-muted hover:text-sf-text'
                  }`}
                >
                  <span>{tab.label}</span>
                  {badge > 0 ? (
                    <span
                      className={`text-[9.5px] leading-none sf-tabular ${
                        emphasizePending
                          ? 'font-bold text-sf-amber'
                          : active
                            ? 'text-sf-text/80'
                            : 'text-sf-muted/80'
                      }`}
                    >
                      {badge > 99 ? '99+' : badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-1.5">
            <div
              className="flex min-w-0 items-center gap-1.5"
              title={
                listenerState.status === 'connected'
                  ? `${listenerState.userLabel} · ${listenerState.team}（实时监听中）`
                  : listenerState.status === 'connecting'
                    ? 'Socket Mode 连接中'
                    : listenerState.message
              }
            >
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass}`}
              />
              <span className="truncate text-[11px] font-medium text-sf-muted">
                {statusHeadline}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <div ref={syncHoursMenuRef} className="relative">
                <button
                  type="button"
                  aria-label="补拉时长"
                  aria-haspopup="menu"
                  aria-expanded={syncHoursMenuOpen}
                  disabled={slackActions.syncing}
                  onClick={() => setSyncHoursMenuOpen((prev) => !prev)}
                  className="inline-flex h-6 cursor-pointer items-center gap-0.5 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2 text-[10.5px] font-medium text-sf-text sf-tabular transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft disabled:opacity-50"
                >
                  <span>{activeSyncLabel}</span>
                  <span aria-hidden="true" className="text-[9px] text-sf-muted">
                    ▾
                  </span>
                </button>
                {syncHoursMenuOpen ? (
                  <div
                    role="menu"
                    aria-label="选择补拉时长"
                    className="sf-popover absolute right-0 top-full z-40 mt-1 w-24 rounded-xl border border-[var(--sf-border-strong)] p-1 shadow-sf-glass"
                  >
                    {SLACK_SYNC_HOUR_OPTIONS.map((hours) => {
                      const selected = hours === activeSyncHours;
                      return (
                        <button
                          key={hours}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          onClick={() => {
                            setSyncHoursMenuOpen(false);
                            void handleSelectSyncHours(hours);
                          }}
                          className={`flex w-full items-center justify-between rounded-lg px-2 py-1 text-[11px] transition sf-tabular ${
                            selected
                              ? 'bg-sf-accent-soft font-semibold text-sf-text'
                              : 'text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                          }`}
                        >
                          <span>{formatSlackSyncHoursLabel(hours)}</span>
                          {selected ? (
                            <span aria-hidden="true" className="text-[10px] text-sf-emerald">
                              ✓
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="orbitalSync"
                loading={slackActions.syncing}
                disabled={isImDisconnected}
                aria-label="同步 Slack"
                title={`补拉最近 ${activeSyncLabel} 消息`}
                onClick={handleTriggerSync}
              />
              {isImDisconnected ? (
                <SpacefoldButton
                  variant="primary"
                  size="xs"
                  icon="pulsarOps"
                  loading={imStore.serviceActionBusy}
                  onClick={() => void imStore.handleStartService()}
                >
                  启动
                </SpacefoldButton>
              ) : listenerState.status === 'paused_external_conflict' ||
                listenerState.status === 'error' ? (
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="orbitalSync"
                  loading={slackActions.restartingListener}
                  onClick={handleTriggerRestartListener}
                >
                  重启
                </SpacefoldButton>
              ) : null}
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="daemonShield"
                aria-label="诊断 Doctor"
                title="Slack Doctor 诊断"
                onClick={handleTriggerDoctor}
              />
              {onOpenSlackSettings ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="stylusEdit"
                  aria-label="Slack 设置"
                  title="Slack 与 AI 设置"
                  onClick={onOpenSlackSettings}
                />
              ) : null}
            </div>
          </div>
        </div>

        <SlackTodoSidebar
          embedded
          customEmojiMap={slackData.customEmojiMap}
          managedChannelMap={managedChannelMap}
          listenerState={listenerState}
          localImDisconnected={isImDisconnected}
          startingLocalIm={imStore.serviceActionBusy}
          onStartLocalIm={imStore.handleStartService}
          activeFilter={slackData.activeFilter}
          listState={slackData.listState}
          rawItems={slackData.rawItems}
          filteredItems={slackData.filteredItems}
          channelGroups={slackData.channelGroups}
          flatSortedItems={slackData.flatSortedItems}
          groupByChannel={slackData.groupByChannel}
          collapsedGroupKeys={slackData.collapsedGroupKeys}
          effectiveSelectedId={slackData.effectiveSelectedId}
          searchQuery={slackData.searchQuery}
          sourceFilter={slackData.sourceFilter}
          hasActiveSearchFilter={slackData.hasActiveSearchFilter}
          searchInputRef={slackSearchInputRef}
          batchUpdating={slackActions.batchUpdating}
          onChangeSearchQuery={slackData.setSearchQuery}
          onChangeSourceFilter={slackData.setSourceFilter}
          onResetSearchFilter={slackData.resetSearchFilter}
          onSetGroupByChannel={slackData.setGroupByChannel}
          onToggleChannelGroup={slackData.toggleChannelGroup}
          onRequestBatchGroupAction={handleRequestBatchGroupAction}
          onSelectTodo={handleSelectSlackTodoInFolder}
          onRetryLoad={handleRetrySlackLoad}
          onRunDoctor={handleTriggerDoctor}
        />
      </div>
    );
  }, [
    activeSyncHours,
    activeSyncLabel,
    handleRequestBatchGroupAction,
    handleRetrySlackLoad,
    handleSelectSlackTodoInFolder,
    handleSelectSyncHours,
    handleTriggerDoctor,
    handleTriggerRestartListener,
    handleTriggerSync,
    imStore.handleStartService,
    imStore.serviceActionBusy,
    isImDisconnected,
    listenerState,
    managedChannelMap,
    onOpenSlackSettings,
    slackActions.batchUpdating,
    slackActions.restartingListener,
    slackActions.syncing,
    slackData.activeFilter,
    slackData.channelGroups,
    slackData.collapsedGroupKeys,
    slackData.counts,
    slackData.customEmojiMap,
    slackData.effectiveSelectedId,
    slackData.filteredItems,
    slackData.flatSortedItems,
    slackData.groupByChannel,
    slackData.hasActiveSearchFilter,
    slackData.listState,
    slackData.rawItems,
    slackData.resetSearchFilter,
    slackData.searchQuery,
    slackData.setActiveFilter,
    slackData.setGroupByChannel,
    slackData.setSearchQuery,
    slackData.setSourceFilter,
    slackData.sourceFilter,
    slackData.toggleChannelGroup,
    syncHoursMenuOpen,
  ]);

  const slackIntegration = useMemo<ImChatListSlackIntegration>(
    () => ({
      isSlackFolderActive: sidebarMode === 'slack',
      isSlackPaneActive: activePaneKind === 'slack',
      onSelectSlackFolder: handleSelectSlackFolder,
      pendingCount: slackData.counts.pending,
      pendingTodos: pendingSlackTodos,
      selectedTodoId: slackData.effectiveSelectedId,
      customEmojiMap: slackData.customEmojiMap,
      managedChannelMap,
      listenerState,
      syncing: slackActions.syncing,
      onSync: handleTriggerSync,
      onSelectTodo: handleSelectSlackTodoFromTree,
      onOpenAllSlack: handleSelectSlackFolder,
      renderSlackFolderBody,
    }),
    [
      activePaneKind,
      handleSelectSlackFolder,
      handleSelectSlackTodoFromTree,
      handleTriggerSync,
      listenerState,
      managedChannelMap,
      pendingSlackTodos,
      renderSlackFolderBody,
      sidebarMode,
      slackActions.syncing,
      slackData.counts.pending,
      slackData.customEmojiMap,
      slackData.effectiveSelectedId,
    ],
  );

  // -------------------------------------------------------------------------
  // 7. Derived Right-Pane View State
  // -------------------------------------------------------------------------

  const parsedManagedChannel =
    imStore.selectedChat?.kind === 'channel'
      ? LocalImManagedChannelIdSchema.safeParse(imStore.selectedChat.id)
      : null;
  const managedChannelId = parsedManagedChannel?.success ? parsedManagedChannel.data : null;

  const imComposerDisabled = isImDisconnected || imStore.selectedTopic?.status === 'closed';
  const imComposerDisabledReason = isImDisconnected
    ? '与本地 Agent IM 引擎断开连接，恢复连接后可继续发送'
    : imStore.selectedTopic?.status === 'closed'
      ? '该专题已关闭，点击顶部「重新打开」后可继续对话'
      : null;
  const showImOfflinePane =
    !imStore.initialLoading && isImDisconnected && imStore.chats.length === 0;
  const showTopRecoveryBanner =
    activePaneKind === 'im' &&
    !imStore.initialLoading &&
    !showImOfflinePane &&
    (isImDisconnected || Boolean(imStore.errorBanner));

  const isAnySummaryBusy = Object.values(summaryByTodoId).some((s) => s.status === 'streaming');
  const isAnyAiBusy = composerAssistBusy || isAnySummaryBusy;

  const selectedSessionReactions =
    slackData.effectiveSelectedId !== null
      ? (slackActions.sessionReactionsByTodoId[slackData.effectiveSelectedId] ??
        EMPTY_REACTION_LIST)
      : EMPTY_REACTION_LIST;
  const selectedRemovedReactions =
    slackData.effectiveSelectedId !== null
      ? (slackActions.removedReactionsByTodoId[slackData.effectiveSelectedId] ??
        EMPTY_REACTION_LIST)
      : EMPTY_REACTION_LIST;
  const selectedSummaryState =
    slackData.effectiveSelectedId !== null
      ? summaryByTodoId[slackData.effectiveSelectedId]
      : undefined;
  const selectedManagedSlackChannel = slackData.selectedTodo
    ? (managedChannelMap.get(slackData.selectedTodo.channelId) ?? null)
    : null;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--sf-im-backdrop)]">
      {showTopRecoveryBanner ? (
        <ImRecoveryBanner
          isDisconnected={isImDisconnected}
          status={imStore.status}
          errorBanner={imStore.errorBanner}
          reconnecting={imStore.reconnecting}
          onReconnect={imStore.handleReconnect}
          onOpenSettings={onOpenGeneralSettings}
          onRetryHydrate={imStore.handleRetryHydrate}
          onDismissError={handleDismissErrorBanner}
        />
      ) : null}

      {/* Unified Full-Bleed 2-Column Workspace (Single Sidebar + Dynamic IM / Slack Detail Pane) */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        <ImChatList
          title="消息中心"
          slackIntegration={slackIntegration}
          activeFolder={imStore.activeFolder}
          folderCounts={imStore.folderCounts}
          status={imStore.status}
          chats={imStore.chats}
          topicsByChatId={imStore.topicsByChatId}
          selectedChatId={imStore.selectedChatId}
          selectedTopicId={imStore.selectedTopicId}
          forumExpandOverrides={imStore.forumExpandOverrides}
          loadingChats={imStore.loadingChats || imStore.initialLoading}
          loadingTopicsChatIds={imStore.loadingTopicsChatIds}
          markAllReadBusy={imStore.markAllReadBusy}
          disconnected={isImDisconnected}
          localDraftTextByScope={imStore.localDraftTextByScope}
          searchQuery={imStore.searchQuery}
          ftsMode={imStore.ftsMode}
          ftsLoading={imStore.ftsLoading}
          ftsResults={imStore.ftsResults}
          ftsError={imStore.ftsError}
          searchInputRef={imSearchInputRef}
          onSelectFolder={handleSelectFolder}
          onMarkAllRead={handleMarkAllReadAll}
          onMarkChatRead={imStore.handleMarkChatRead}
          onMarkTopicRead={imStore.handleMarkTopicRead}
          onOpenCreateModal={handleOpenCreateChatModal}
          onOpenSettings={onOpenGeneralSettings}
          onChangeSearchQuery={imStore.setSearchQuery}
          onToggleFtsMode={imStore.setFtsMode}
          onSelectChat={handleSelectImChat}
          onSelectTopic={handleSelectImTopic}
          onToggleForumExpanded={imStore.handleToggleForumExpanded}
          onSelectSearchResult={handleSelectImSearchResult}
          onOpenCreateTopic={handleOpenCreateTopicModal}
          onTogglePinChat={imStore.handleTogglePinChat}
          onToggleMuteChat={imStore.handleToggleMuteChat}
          onDeleteChat={handleRequestDeleteChat}
          onTogglePinTopic={imStore.handleTogglePinTopic}
          onToggleCloseTopic={imStore.handleToggleCloseTopic}
        />

        <main
          data-active-pane={activePaneKind}
          className="flex flex-1 min-w-0 flex-col overflow-hidden bg-[var(--sf-im-backdrop)]"
        >
          {activePaneKind === 'slack' ? (
            <div className="flex h-full w-full min-h-0 flex-col bg-sf-surface">
              {!slackData.selectedTodo ? (
                <SlackEmptyPane
                  listState={slackData.listState}
                  rawItemsCount={slackData.rawItems.length}
                  hasActiveSearchFilter={slackData.hasActiveSearchFilter}
                  activeFilter={slackData.activeFilter}
                  listenerState={listenerState}
                  localImDisconnected={isImDisconnected}
                  startingLocalIm={imStore.serviceActionBusy}
                  onStartLocalIm={imStore.handleStartService}
                  counts={slackData.counts}
                  syncing={slackActions.syncing}
                  restartingListener={slackActions.restartingListener}
                  activeSyncLabel={activeSyncLabel}
                  onSync={handleTriggerSync}
                  onRestartListener={handleTriggerRestartListener}
                  onSelectFilter={slackData.setActiveFilter}
                  onResetSearchFilter={slackData.resetSearchFilter}
                  onRunDoctor={handleTriggerDoctor}
                  onOpenSettings={onOpenSlackSettings}
                />
              ) : (
                <div className="flex h-full w-full min-h-0 flex-col">
                  <SlackMessageThread
                    api={api}
                    todo={slackData.selectedTodo}
                    aggregatedTodos={slackData.selectedAggregatedTodos}
                    autoExpandContext={slackData.autoExpandContext}
                    contextExpanded={slackData.contextExpanded}
                    contextState={slackData.contextState}
                    cachedContext={slackData.selectedCachedContext}
                    sessionReactions={selectedSessionReactions}
                    removedReactions={selectedRemovedReactions}
                    submittingReaction={slackActions.submittingReaction}
                    reactionOptions={slackData.reactionOptions}
                    customEmojiMap={slackData.customEmojiMap}
                    mutedChannelIds={mutedChannelIds}
                    mutedBotIds={mutedBotIds}
                    managedChannel={selectedManagedSlackChannel}
                    summaryState={selectedSummaryState}
                    agyBusy={isAnyAiBusy}
                    handoffBusy={handoffBusy}
                    imConnected={!isImDisconnected}
                    onOpenUrl={slackActions.handleOpenPermalink}
                    onOpenSlackPermalink={handleOpenSlackPermalinkInApp}
                    onOpenGitHubLink={handleOpenGitHubLinkInApp}
                    onSelectTodo={handleSelectSlackTodoInFolder}
                    onToggleContext={slackData.handleToggleContext}
                    onCollapseContext={handleCollapseContext}
                    onRefreshContext={handleRefreshContext}
                    onToggleReaction={slackActions.handleToggleReaction}
                    onMuteChannel={handleMuteChannel}
                    onMuteBot={handleMuteBot}
                    onTriggerSummary={handleTriggerSummary}
                    onCancelSummary={handleCancelSummary}
                    onToggleSummaryCollapse={handleToggleSummaryCollapse}
                    onHandoffToIm={handleHandoffToIm}
                  />

                  <div className="shrink-0 border-t border-[var(--sf-border-subtle)] px-5 pb-4 pt-2.5 space-y-2.5">
                    <SlackReactionBar
                      todo={slackData.selectedTodo}
                      reactionOptions={slackData.reactionOptions}
                      customEmojiMap={slackData.customEmojiMap}
                      hasCustomEmojiImages={slackData.hasCustomEmojiImages}
                      loadingReactions={slackData.loadingReactions}
                      submittingReaction={slackActions.submittingReaction}
                      submittingReply={isReplySubmitting}
                      updatingStatus={slackActions.updatingStatus}
                      activePopover={activePopover}
                      isAggregatedCluster={(slackData.selectedAggregatedTodos?.length ?? 0) > 1}
                      aggregatedCount={slackData.selectedAggregatedTodos?.length ?? 1}
                      onSetActivePopover={setActivePopover}
                      onReact={slackActions.handleExplicitReaction}
                      onRefreshReactions={handleRefreshReactions}
                      onUpdateStatus={(todo, nextStatus, until) =>
                        void slackActions.handleStatusUpdate(
                          todo,
                          nextStatus,
                          until,
                          slackData.selectedAggregatedTodos,
                        )
                      }
                    />

                    <SlackReplyComposer
                      api={api}
                      todo={slackData.selectedTodo}
                      cachedContextMessages={slackData.selectedTodoContextMessages}
                      customEmojiMap={slackData.customEmojiMap}
                      mentionTargets={slackData.mentionTargets}
                      mentionDirectoryCounts={slackData.mentionDirectoryCounts}
                      loadingMentionTargets={slackData.loadingMentionTargets}
                      activeAgyModel={activeAgyModel}
                      activeAgyEffort={activeAgyEffort}
                      savingAgyConfig={slackActions.savingAgyConfig}
                      externalAgyBusy={isAnySummaryBusy}
                      activePopover={activePopover}
                      draftCacheRef={draftCacheRef}
                      onSetActivePopover={setActivePopover}
                      onUpdateAgyConfig={slackActions.handleUpdateAgyModelEffort}
                      onOpenSettings={onOpenSlackSettings}
                      onRefreshMentionTargets={handleRefreshMentionTargets}
                      ensureContextForTodo={slackData.ensureContextForTodo}
                      onOpenUrl={slackActions.handleOpenPermalink}
                      onBeginLocalMutation={slackData.beginLocalMutation}
                      onEndLocalMutation={slackData.endLocalMutation}
                      onReplySuccess={slackActions.handleReplySuccess}
                      onSubmittingChange={setIsReplySubmitting}
                      onNotify={notifySimple}
                    />
                  </div>
                </div>
              )}
            </div>
          ) : imStore.initialLoading ? (
            <div className="flex flex-1 items-center justify-center px-6">
              <EmptyErrorState
                kind="loading"
                variant="bare"
                title="正在连接本地 Agent IM 引擎…"
                description="正在同步会话目录、未读状态与实时消息流。"
              />
            </div>
          ) : showImOfflinePane ? (
            <ImOfflineWorkspace
              status={imStore.status}
              serviceStatus={imStore.serviceStatus}
              serviceActionBusy={imStore.serviceActionBusy}
              reconnecting={imStore.reconnecting}
              errorBanner={imStore.errorBanner}
              onOpenSettings={onOpenGeneralSettings}
              onStartService={imStore.handleStartService}
              onPickAndStartService={imStore.handlePickAndStartService}
              onPickProjectDir={imStore.handlePickProjectDir}
              onReconnect={imStore.handleReconnect}
              onCopyText={imActions.handleCopyText}
            />
          ) : !imStore.selectedChat ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyErrorState
                kind="empty"
                variant="bare"
                glyph="agentIm"
                title="选择一个会话或 Slack 待办"
                description="左侧可按「全部 / 对话 / 专题 / Slack / 推送」快速切换，或点击「+」创建独立助手与多专题 Forum 群组。"
                actions={
                  <SpacefoldButton
                    variant="primary"
                    size="sm"
                    icon="plus"
                    disabled={isImDisconnected}
                    onClick={handleOpenCreateChatModal}
                  >
                    新建助手或群组
                  </SpacefoldButton>
                }
              />
            </div>
          ) : imStore.selectedChat.kind === 'forum' && !imStore.selectedTopic ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyErrorState
                kind="empty"
                variant="bare"
                glyph="stellarVault"
                title={`「${imStore.selectedChat.title}」暂无选中的专题`}
                description="在左侧专题列表中选择一个专题，或新建专题开始独立上下文协作。"
                actions={
                  <SpacefoldButton
                    variant="primary"
                    size="sm"
                    icon="plus"
                    disabled={isImDisconnected}
                    onClick={handleCreateTopicForSelected}
                  >
                    新建专题
                  </SpacefoldButton>
                }
              />
            </div>
          ) : managedChannelId ? (
            <ImChannelPane
              key={imStore.selectedChat.id}
              api={api}
              chat={imStore.selectedChat}
              channelId={managedChannelId}
              disconnected={isImDisconnected}
              refreshSignal={`${imStore.selectedChat.lastSeq}:${imStore.selectedChat.readSeq}:${imStore.selectedChat.updatedAt}`}
              onTogglePin={imActions.handleHeaderTogglePin}
              onToggleMute={imActions.handleHeaderToggleMute}
              onCopyText={imActions.handleCopyText}
              onOpenUrl={handleOpenImUrlWithSlackIntercept}
              onOpenFileChip={handleOpenFileChip}
              onAskAssistant={imActions.handleAskAssistant}
              onNotify={notifySimple}
            />
          ) : (
            <>
              <ImContextHeader
                chat={imStore.selectedChat}
                topic={imStore.selectedTopic}
                session={imStore.activeSession}
                actionBusy={imStore.actionBusy}
                stopBusy={imStore.stopBusy}
                onSelectModel={imActions.handleSelectModel}
                onSelectEffort={imActions.handleSelectEffort}
                onSetWorkspace={imActions.handleSetWorkspace}
                onStopRun={imActions.handleStopRun}
                onOpenUrl={imActions.handleOpenUrl}
                onToggleArchiveTopic={
                  imStore.selectedTopic ? imActions.handleToggleArchiveSelectedTopic : undefined
                }
                onTogglePin={imActions.handleHeaderTogglePin}
                onToggleMute={imActions.handleHeaderToggleMute}
                onOpenSearch={handleOpenSearch}
              />

              <ImMessageStream
                api={api}
                isActive={isActive && activePaneKind === 'im'}
                chat={imStore.selectedChat}
                topic={imStore.selectedTopic}
                messages={imStore.activeMessages}
                loading={imStore.loadingMessages}
                loadingMore={imStore.loadingEarlier}
                hasMore={imStore.activeHasMore}
                actionBusy={imStore.actionBusy}
                stopBusy={imStore.stopBusy}
                busyApprovalIds={imStore.busyApprovalIds}
                composerDisabled={imComposerDisabled}
                highlightedMessageId={imStore.highlightedMessageId}
                highlightNonce={imStore.highlightNonce}
                reactionEmojis={imStore.status?.reactionEmojis}
                customEmojiMap={slackData.customEmojiMap}
                imageCacheRef={imStore.imageCacheRef}
                onLoadEarlier={imStore.handleLoadEarlier}
                onReply={imStore.handleSetReplyTarget}
                onJumpToMessage={imStore.highlightMessage}
                onCopyText={imActions.handleCopyText}
                onOpenUrl={handleOpenImUrlWithSlackIntercept}
                onOpenExternalUrl={imActions.handleOpenUrl}
                onOpenSlackPermalink={handleOpenSlackPermalinkInApp}
                onOpenGitHubLink={handleOpenGitHubLinkInApp}
                onOpenFileChip={handleOpenFileChip}
                onOpenLightbox={setLightboxImage}
                onApprovalDecision={imActions.handleApprovalDecision}
                onUnifiedApprovalDecision={imActions.handleUnifiedApprovalDecision}
                onPickerSelectModel={imActions.handlePickerSelectModel}
                onPickerSelectEffort={imActions.handlePickerSelectEffort}
                onRetryAction={imActions.handleRetryAction}
                onStopRun={imActions.handleStopRun}
                onQuickPrompt={imActions.handleQuickPrompt}
              />

              <ImComposer
                api={api}
                chat={imStore.selectedChat}
                topic={imStore.selectedTopic}
                disabled={imComposerDisabled}
                disabledReason={imComposerDisabledReason}
                composerCacheRef={imStore.composerCacheRef}
                onSendMessage={imStore.handleSendMessage}
                onNotify={notifySimple}
              />
            </>
          )}
        </main>
      </div>

      {/* Agent IM Modals */}
      {createModalMode ? (
        <ImCreateModal
          mode={createModalMode}
          status={imStore.status}
          busy={imStore.createBusy}
          onCreateChat={imStore.handleCreateChat}
          onCreateTopic={imStore.handleCreateTopic}
          onClose={handleCloseCreateModal}
        />
      ) : null}

      {pendingDeleteChat ? (
        <SpacefoldModal
          title="确认删除该会话？"
          subtitle={pendingDeleteChat.title}
          busy={deletingChat}
          maxWidthClass="max-w-md"
          onClose={() => {
            if (!deletingChat) setPendingDeleteChat(null);
          }}
          footer={
            <>
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={deletingChat}
                onClick={() => setPendingDeleteChat(null)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                variant="danger"
                size="sm"
                icon="trash"
                loading={deletingChat}
                onClick={() => void handleConfirmDeleteChat()}
              >
                确认删除
              </SpacefoldButton>
            </>
          }
        >
          <p className="text-xs leading-relaxed text-sf-muted">
            将永久删除会话{' '}
            <strong className="font-semibold text-sf-text">{pendingDeleteChat.title}</strong>{' '}
            及其本地消息历史记录，此操作不可撤销。
          </p>
        </SpacefoldModal>
      ) : null}

      {filePreviewTarget ? (
        <ImFilePreviewModal
          api={api}
          target={filePreviewTarget}
          onOpenUrl={imActions.handleOpenUrl}
          onOpenFileChip={handleOpenFileChip}
          onCopyText={imActions.handleCopyText}
          onNotify={notifySimple}
          onClose={handleCloseFilePreview}
        />
      ) : null}

      {lightboxImage ? (
        <ImImageLightboxModal image={lightboxImage} onClose={handleCloseLightbox} />
      ) : null}

      {slackDrawerTarget ? (
        <SlackPermalinkThreadDrawer
          api={api}
          target={slackDrawerTarget}
          customEmojiMap={slackData.customEmojiMap}
          onClose={handleCloseSlackDrawer}
          onNavigatePermalink={handleOpenSlackPermalinkInApp}
          onOpenGitHubLink={handleOpenGitHubLinkInApp}
          onJumpToTodo={handleJumpToSlackTodo}
          onOpenExternalUrl={imActions.handleOpenUrl}
          onNotify={notifySimple}
        />
      ) : null}

      {githubDrawerTarget ? (
        <GitHubLinkDetailDrawer
          api={api}
          target={githubDrawerTarget}
          onClose={handleCloseGitHubDrawer}
          onOpenUrl={handleOpenImUrlWithSlackIntercept}
          onOpenExternalUrl={imActions.handleOpenUrl}
          onCopyText={imActions.handleCopyText}
        />
      ) : null}

      {/* Slack Channel Group Batch Status Confirmation Modal */}
      {pendingBatchAction ? (
        <SpacefoldModal
          title={
            pendingBatchAction.targetStatus === 'done'
              ? '确认整组标为已完成？'
              : '确认整组忽略？'
          }
          subtitle={`${pendingBatchAction.group.label} · 共 ${pendingBatchAction.group.items.length} 条待办`}
          busy={slackActions.batchUpdating}
          onClose={() => {
            if (!slackActions.batchUpdating) {
              setPendingBatchAction(null);
            }
          }}
          maxWidthClass="max-w-md"
          footer={
            <>
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={slackActions.batchUpdating}
                onClick={() => setPendingBatchAction(null)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                variant={pendingBatchAction.targetStatus === 'done' ? 'primary' : 'danger'}
                size="sm"
                icon={pendingBatchAction.targetStatus === 'done' ? 'checkMark' : 'closeX'}
                loading={slackActions.batchUpdating}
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

      {/* Slack Doctor Modal */}
      {slackActions.doctorModalOpen ? (
        <SpacefoldModal
          title="Slack 收件箱自检（Doctor）"
          subtitle="核验本地配置、SQLite WAL、User Auth 与 Socket Mode 通道"
          onClose={() => slackActions.setDoctorModalOpen(false)}
          maxWidthClass="max-w-xl"
          footer={
            <SpacefoldButton
              variant="secondary"
              size="sm"
              onClick={() => slackActions.setDoctorModalOpen(false)}
            >
              关闭
            </SpacefoldButton>
          }
        >
          <SlackDoctorPanel
            state={slackActions.doctorState}
            onRunDoctor={slackActions.handleRunDoctor}
          />
        </SpacefoldModal>
      ) : null}
    </div>
  );
});
