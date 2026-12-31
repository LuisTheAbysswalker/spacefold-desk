import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EMPTY_SLACK_COUNTS,
  type SlackContextMessage,
  type SlackListenerState,
  type SlackMentionCandidate,
  type SlackPushEvent,
  type SlackReactionOption,
  type SlackTodoCounts,
  type SlackTodoFilter,
  type SlackTodoItem,
  type SlackTodoStatus,
  type SpacefoldDeskApi,
} from '../../../../shared/types';
import type { StatusTone } from '../../../components/ui';
import { getErrorMessage } from '../../../lib/bridge';
import { assertNever } from '../../../lib/exhaustive';
import { useLocalStorageFlag, type SetLocalStorageFlag } from '../../../lib/useLocalStorageFlag';
import { formatSlackPlainPreview } from '../slack-mrkdwn';
import {
  DEFAULT_REACTION_OPTIONS,
  EMPTY_CONTEXT_MESSAGES,
  aggregateTodosByConversation,
  areTodoCountsEqual,
  groupClustersByChannel,
  groupTodosByChannel,
  isDirectMessage,
  resolveFallbackSelectedTodoId,
  resolveGroupKey,
  shouldAggregateSlackFilter,
  type CachedSlackTodoContext,
  type ContextSliceState,
  type EnsureSlackContextResult,
  type ListSliceState,
  type SelectableSlackEntry,
  type SlackSourceFilter,
  type TodoChannelClusterGroup,
  type TodoChannelGroup,
  type TodoConversationCluster,
} from '../slack-ui-utils';

const SLACK_GROUP_BY_CHANNEL_STORAGE_KEY = 'spacefold.slackGroupByChannel';
const PUSH_DEDUP_WINDOW_MS = 350;

export interface UseSlackInboxDataOptions {
  readonly api: SpacefoldDeskApi;
  readonly listenerStatus: SlackListenerState['status'];
  readonly focusTodoId: number | null;
  /**
   * When true (e.g. unified Messages `全部` sidebar tree where Slack todos are displayed
   * in flat conversation order rather than grouped by channel), adjacent navigation and
   * post-completion selection fallback follow flat `conversationClusters` order.
   */
  readonly useFlatNavigationOrder?: boolean;
  readonly onClearFocusTodo: () => void;
  readonly onCountsUpdated: (counts: SlackTodoCounts) => void;
  readonly onListenerStateUpdated: (state: SlackListenerState) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export interface EndLocalMutationOptions {
  readonly refresh: boolean;
  readonly counts?: SlackTodoCounts;
}

export interface UseSlackInboxDataResult {
  readonly activeFilter: SlackTodoStatus;
  readonly setActiveFilter: (filter: SlackTodoStatus) => void;
  readonly searchQuery: string;
  readonly setSearchQuery: (query: string) => void;
  readonly sourceFilter: SlackSourceFilter;
  readonly setSourceFilter: (filter: SlackSourceFilter) => void;
  readonly hasActiveSearchFilter: boolean;
  readonly resetSearchFilter: () => void;
  readonly counts: SlackTodoCounts;
  readonly applyCounts: (nextCounts: SlackTodoCounts) => void;
  readonly listState: ListSliceState;
  readonly rawItems: readonly SlackTodoItem[];
  readonly filteredItems: readonly SlackTodoItem[];
  readonly channelGroups: readonly TodoChannelGroup[];
  readonly flatSortedItems: readonly SlackTodoItem[];
  readonly conversationClusters: readonly TodoConversationCluster[];
  readonly channelClusterGroups: readonly TodoChannelClusterGroup[];
  readonly selectedAggregatedTodos: readonly SlackTodoItem[] | undefined;
  readonly autoExpandContext: boolean;
  readonly groupByChannel: boolean;
  readonly setGroupByChannel: SetLocalStorageFlag;
  readonly collapsedGroupKeys: ReadonlySet<string>;
  readonly toggleChannelGroup: (groupKey: string) => void;
  readonly selectedTodo: SlackTodoItem | null;
  readonly effectiveSelectedId: number | null;
  readonly selectTodo: (todoId: number) => void;
  readonly focusTodoById: (
    targetId: number,
    options?: {
      readonly expandContext?: boolean;
      readonly preferredStatus?: SlackTodoStatus;
    },
  ) => Promise<void>;
  readonly selectAdjacentTodo: (direction: 'next' | 'prev') => boolean;
  readonly fetchTodos: (
    filter: SlackTodoFilter,
    preferredTodoId?: number | null,
  ) => Promise<readonly SlackTodoItem[]>;
  readonly refreshCurrentFilter: () => Promise<readonly SlackTodoItem[]>;
  readonly beginLocalMutation: () => void;
  readonly endLocalMutation: (options: EndLocalMutationOptions) => Promise<void>;
  readonly contextExpanded: boolean;
  readonly setContextExpanded: (expanded: boolean) => void;
  readonly contextState: ContextSliceState;
  readonly selectedCachedContext: CachedSlackTodoContext | undefined;
  readonly selectedTodoContextMessages: readonly SlackContextMessage[];
  readonly loadContext: (
    todoId: number,
    options?: { readonly force?: boolean },
  ) => Promise<readonly SlackContextMessage[]>;
  readonly ensureContextForTodo: (todoId: number) => Promise<EnsureSlackContextResult>;
  readonly handleToggleContext: (todo: SlackTodoItem) => void;
  readonly invalidateTodoContext: (todoId: number) => void;
  readonly reactionOptions: readonly SlackReactionOption[];
  readonly customEmojiMap: Readonly<Record<string, string>>;
  readonly hasCustomEmojiImages: boolean;
  readonly loadingReactions: boolean;
  readonly loadFrequentReactions: (
    forceRefresh?: boolean,
    options?: { readonly silent?: boolean },
  ) => Promise<void>;
  readonly mentionTargets: readonly SlackMentionCandidate[];
  readonly mentionDirectoryCounts: {
    readonly userCount: number;
    readonly groupCount: number;
  };
  readonly loadingMentionTargets: boolean;
  readonly loadMentionTargets: (forceRefresh?: boolean) => Promise<void>;
}

export function useSlackInboxData({
  api,
  listenerStatus,
  focusTodoId,
  useFlatNavigationOrder = false,
  onClearFocusTodo,
  onCountsUpdated,
  onListenerStateUpdated,
  onNotify,
}: UseSlackInboxDataOptions): UseSlackInboxDataResult {
  const [activeFilter, setActiveFilter] = useState<SlackTodoStatus>('pending');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sourceFilter, setSourceFilter] = useState<SlackSourceFilter>('all');
  const [counts, setCounts] = useState<SlackTodoCounts>(EMPTY_SLACK_COUNTS);
  const [listState, setListState] = useState<ListSliceState>({ status: 'loading' });
  const [groupByChannel, setGroupByChannel] = useLocalStorageFlag(
    SLACK_GROUP_BY_CHANNEL_STORAGE_KEY,
    true,
  );
  const [collapsedGroupKeys, setCollapsedGroupKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedTodoId, setSelectedTodoId] = useState<number | null>(null);
  const pendingExpandTodoIdRef = useRef<number | null>(null);
  const effectiveSelectedIdRef = useRef<number | null>(null);
  const lastCommittedSelectionRef = useRef<{
    readonly filter: SlackTodoStatus;
    readonly entries: readonly SelectableSlackEntry[];
    readonly selectedId: number | null;
  }>({
    filter: 'pending',
    entries: [],
    selectedId: null,
  });
  const loadContextRef = useRef<
    ((todoId: number, options?: { readonly force?: boolean }) => Promise<readonly SlackContextMessage[]>) | null
  >(null);

  const [contextExpanded, setContextExpanded] = useState<boolean>(false);
  const contextExpandedRef = useRef<boolean>(contextExpanded);
  contextExpandedRef.current = contextExpanded;
  const [contextState, setContextState] = useState<ContextSliceState>({ status: 'idle' });
  const [contextCacheByTodoId, setContextCacheByTodoId] = useState<
    Readonly<Record<number, CachedSlackTodoContext>>
  >({});
  const contextCacheRef = useRef(contextCacheByTodoId);
  contextCacheRef.current = contextCacheByTodoId;

  const [reactionOptions, setReactionOptions] = useState<readonly SlackReactionOption[]>(
    DEFAULT_REACTION_OPTIONS,
  );
  const [customEmojiMap, setCustomEmojiMap] = useState<Readonly<Record<string, string>>>({});
  const [hasCustomEmojiImages, setHasCustomEmojiImages] = useState<boolean>(false);
  const [loadingReactions, setLoadingReactions] = useState<boolean>(false);

  const [mentionTargets, setMentionTargets] = useState<readonly SlackMentionCandidate[]>([]);
  const [mentionDirectoryCounts, setMentionDirectoryCounts] = useState<{
    readonly userCount: number;
    readonly groupCount: number;
  }>({ userCount: 0, groupCount: 0 });
  const [loadingMentionTargets, setLoadingMentionTargets] = useState<boolean>(false);

  const loadSeqRef = useRef<number>(0);
  const contextSeqRef = useRef<number>(0);
  const prevListenerStatusRef = useRef<SlackListenerState['status']>(listenerStatus);
  const inFlightContextByTodoIdRef = useRef<
    Map<
      number,
      Promise<
        | {
            readonly ok: true;
            readonly mode: 'thread' | 'channel';
            readonly messages: readonly SlackContextMessage[];
          }
        | { readonly ok: false; readonly message: string }
      >
    >
  >(new Map());
  const reactionsSeqRef = useRef<number>(0);
  const mentionTargetsSeqRef = useRef<number>(0);
  const activeFilterRef = useRef<SlackTodoStatus>(activeFilter);
  activeFilterRef.current = activeFilter;

  const inFlightMutationsRef = useRef<number>(0);
  const sawPushDuringMutationRef = useRef<boolean>(false);
  const recentMutationRefreshRef = useRef<{
    readonly counts: SlackTodoCounts | null;
    readonly at: number;
  } | null>(null);

  const applyCounts = useCallback(
    (nextCounts: SlackTodoCounts): void => {
      setCounts(nextCounts);
      onCountsUpdated(nextCounts);
    },
    [onCountsUpdated],
  );

  const loadFrequentReactions = useCallback(
    async (
      forceRefresh = false,
      options?: { readonly silent?: boolean },
    ): Promise<void> => {
      const silent = options?.silent === true;
      const seq = ++reactionsSeqRef.current;
      setLoadingReactions(true);
      try {
        const res = await api.getSlackFrequentReactions({ forceRefresh });
        if (seq !== reactionsSeqRef.current) {
          return;
        }
        if (res.reactions.length > 0) {
          setReactionOptions(res.reactions);
        }
        if (res.ok) {
          setCustomEmojiMap(res.customEmojis ?? {});
          setHasCustomEmojiImages(res.hasCustomEmojiImages);
          if (forceRefresh && !silent) {
            const frequentCount = res.reactions.filter((item) => item.source === 'frequent').length;
            onNotify(
              frequentCount > 0
                ? `已同步 ${frequentCount} 个个人常用表情（扫描最近 ${res.scannedItems} 条表情回应）`
                : '已完成常用表情同步（暂无历史记录，已展示默认预设）',
              'emerald',
            );
          }
        } else if (forceRefresh && !silent) {
          onNotify(res.message, 'amber');
        }
      } catch (error: unknown) {
        if (seq === reactionsSeqRef.current && forceRefresh && !silent) {
          onNotify(getErrorMessage(error, '加载 Slack 常用表情失败'), 'crimson');
        }
      } finally {
        if (seq === reactionsSeqRef.current) {
          setLoadingReactions(false);
        }
      }
    },
    [api, onNotify],
  );

  useEffect(() => {
    if (listenerStatus === 'unconfigured' || listenerStatus === 'error') {
      return;
    }
    void loadFrequentReactions(false);
  }, [listenerStatus, loadFrequentReactions]);

  const loadMentionTargets = useCallback(
    async (forceRefresh = false): Promise<void> => {
      const seq = ++mentionTargetsSeqRef.current;
      setLoadingMentionTargets(true);
      try {
        const res = await api.listSlackMentionTargets({ forceRefresh });
        if (seq !== mentionTargetsSeqRef.current) {
          return;
        }
        if (res.ok) {
          setMentionTargets(res.candidates);
          setMentionDirectoryCounts({
            userCount: res.userCount,
            groupCount: res.groupCount,
          });
          if (forceRefresh) {
            onNotify(
              `已同步工作区通讯录（${res.userCount} 名成员 · ${res.groupCount} 个群组）`,
              'emerald',
            );
          }
        } else if (forceRefresh) {
          onNotify(res.message, 'amber');
        }
      } catch (error: unknown) {
        if (seq === mentionTargetsSeqRef.current && forceRefresh) {
          onNotify(getErrorMessage(error, '加载 Slack 成员与群组目录失败'), 'crimson');
        }
      } finally {
        if (seq === mentionTargetsSeqRef.current) {
          setLoadingMentionTargets(false);
        }
      }
    },
    [api, onNotify],
  );

  useEffect(() => {
    if (listenerStatus === 'unconfigured' || listenerStatus === 'error') {
      setMentionTargets([]);
      setMentionDirectoryCounts({ userCount: 0, groupCount: 0 });
      return;
    }
    void loadMentionTargets(false);
  }, [listenerStatus, loadMentionTargets]);

  const fetchTodos = useCallback(
    async (
      filter: SlackTodoFilter,
      preferredTodoId?: number | null,
    ): Promise<readonly SlackTodoItem[]> => {
      const seq = ++loadSeqRef.current;
      try {
        const res = await api.listSlackTodos(filter);
        if (seq !== loadSeqRef.current) {
          return [];
        }
        if (!res.ok) {
          setListState({
            status: 'error',
            message: res.message,
            missingSidecar: Boolean(res.missingSidecar),
          });
          return [];
        }
        applyCounts(res.counts);
        setListState({ status: 'ready', items: res.items });

        if (preferredTodoId !== undefined && preferredTodoId !== null) {
          const hit = res.items.find((it) => it.id === preferredTodoId);
          if (hit) {
            setSelectedTodoId(hit.id);
          }
        }
        return res.items;
      } catch (error: unknown) {
        if (seq === loadSeqRef.current) {
          setListState({
            status: 'error',
            message: getErrorMessage(error, '加载 Slack 待办列表失败'),
            missingSidecar: false,
          });
        }
        return [];
      }
    },
    [api, applyCounts],
  );

  const refreshCurrentFilter = useCallback((): Promise<readonly SlackTodoItem[]> => {
    return fetchTodos(activeFilterRef.current);
  }, [fetchTodos]);

  const beginLocalMutation = useCallback((): void => {
    inFlightMutationsRef.current += 1;
  }, []);

  const endLocalMutation = useCallback(
    async ({ refresh, counts: mutationCounts }: EndLocalMutationOptions): Promise<void> => {
      inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
      if (refresh) {
        sawPushDuringMutationRef.current = false;
        recentMutationRefreshRef.current = {
          counts: mutationCounts ?? null,
          at: Date.now(),
        };
        await fetchTodos(activeFilterRef.current);
        return;
      }
      if (inFlightMutationsRef.current === 0 && sawPushDuringMutationRef.current) {
        sawPushDuringMutationRef.current = false;
        await fetchTodos(activeFilterRef.current);
      }
    },
    [fetchTodos],
  );

  useEffect(() => {
    setListState({ status: 'loading' });
    void fetchTodos(activeFilter);
  }, [activeFilter, fetchTodos]);

  useEffect(() => {
    const prev = prevListenerStatusRef.current;
    prevListenerStatusRef.current = listenerStatus;
    if (listenerStatus === 'connected' && prev !== 'connected') {
      void fetchTodos(activeFilterRef.current);
    }
  }, [fetchTodos, listenerStatus]);

  const focusTodoById = useCallback(
    async (
      targetId: number,
      options?: {
        readonly expandContext?: boolean;
        readonly preferredStatus?: SlackTodoStatus;
      },
    ): Promise<void> => {
      if (options?.expandContext) {
        setSearchQuery('');
        setSourceFilter('all');
        pendingExpandTodoIdRef.current = targetId;
      }

      const preferredStatus = options?.preferredStatus;
      if (preferredStatus && preferredStatus !== activeFilterRef.current) {
        setActiveFilter(preferredStatus);
        setSelectedTodoId(targetId);
        return;
      }

      try {
        const items = await fetchTodos(activeFilterRef.current, targetId);
        const hit = items.find((item) => item.id === targetId);
        if (hit) {
          const gKey = resolveGroupKey(hit);
          setCollapsedGroupKeys((prev) => {
            if (!prev.has(gKey)) return prev;
            const next = new Set(prev);
            next.delete(gKey);
            return next;
          });
          setSelectedTodoId(targetId);
          if (options?.expandContext && effectiveSelectedIdRef.current === targetId) {
            pendingExpandTodoIdRef.current = null;
            contextExpandedRef.current = true;
            setContextExpanded(true);
            void loadContextRef.current?.(targetId, { force: false });
          }
          return;
        }
        const allRes = await api.listSlackTodos('all');
        if (allRes.ok) {
          applyCounts(allRes.counts);
          const found = allRes.items.find((item) => item.id === targetId);
          if (found) {
            const gKey = resolveGroupKey(found);
            setCollapsedGroupKeys((prev) => {
              if (!prev.has(gKey)) return prev;
              const next = new Set(prev);
              next.delete(gKey);
              return next;
            });
            setActiveFilter(found.status);
            setSelectedTodoId(found.id);
          }
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '定位目标待办失败'), 'crimson');
      }
    },
    [api, applyCounts, fetchTodos, onNotify],
  );

  useEffect(() => {
    if (focusTodoId === null) {
      return;
    }
    void focusTodoById(focusTodoId).finally(() => {
      onClearFocusTodo();
    });
  }, [focusTodoId, focusTodoById, onClearFocusTodo]);

  useEffect(() => {
    const unsubscribe = api.onSlackEvent((event: SlackPushEvent) => {
      switch (event.type) {
        case 'listener_state':
          onListenerStateUpdated(event.state);
          break;
        case 'todos_updated':
          applyCounts(event.counts);
          if (event.focusTodoId !== undefined) {
            void focusTodoById(event.focusTodoId);
            break;
          }
          // Coalesce push refreshes triggered by our own in-flight reply/react/status mutations
          if (inFlightMutationsRef.current > 0) {
            sawPushDuringMutationRef.current = true;
            break;
          }
          if (recentMutationRefreshRef.current) {
            const recent = recentMutationRefreshRef.current;
            const withinWindow = Date.now() - recent.at <= PUSH_DEDUP_WINDOW_MS;
            if (
              withinWindow &&
              (recent.counts === null || areTodoCountsEqual(recent.counts, event.counts))
            ) {
              recentMutationRefreshRef.current = null;
              break;
            }
            recentMutationRefreshRef.current = null;
          }
          void fetchTodos(activeFilterRef.current);
          break;
        case 'assist_stream':
        case 'draft_updated':
          // Handled by composer / summary stream listeners
          break;
        default:
          assertNever(event, 'Unhandled SlackPushEvent');
      }
    });
    return unsubscribe;
  }, [api, applyCounts, fetchTodos, focusTodoById, onListenerStateUpdated]);

  const rawItems = useMemo<readonly SlackTodoItem[]>(
    () => (listState.status === 'ready' ? listState.items : []),
    [listState],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const hasActiveSearchFilter = normalizedQuery.length > 0 || sourceFilter !== 'all';

  const resetSearchFilter = useCallback((): void => {
    setSearchQuery('');
    setSourceFilter('all');
  }, []);

  const filteredItems = useMemo<readonly SlackTodoItem[]>(() => {
    if (!hasActiveSearchFilter) {
      return rawItems;
    }
    return rawItems.filter((item) => {
      if (sourceFilter === 'dm' && !isDirectMessage(item)) {
        return false;
      }
      if (sourceFilter === 'mention' && isDirectMessage(item)) {
        return false;
      }
      if (normalizedQuery.length === 0) {
        return true;
      }
      if (item.senderName.toLowerCase().includes(normalizedQuery)) {
        return true;
      }
      if (item.channelName.toLowerCase().includes(normalizedQuery)) {
        return true;
      }
      if (item.displayText.toLowerCase().includes(normalizedQuery)) {
        return true;
      }
      return formatSlackPlainPreview(item.displayText).toLowerCase().includes(normalizedQuery);
    });
  }, [hasActiveSearchFilter, normalizedQuery, rawItems, sourceFilter]);

  const isAggregatedView = shouldAggregateSlackFilter(activeFilter);
  const autoExpandContext = false;

  const channelGroups = useMemo<readonly TodoChannelGroup[]>(
    () => groupTodosByChannel(filteredItems),
    [filteredItems],
  );

  const flatSortedItems = useMemo<readonly SlackTodoItem[]>(
    () => [...filteredItems].sort((a, b) => b.messageCreatedAt - a.messageCreatedAt || b.id - a.id),
    [filteredItems],
  );

  const conversationClusters = useMemo<readonly TodoConversationCluster[]>(
    () => (isAggregatedView ? aggregateTodosByConversation(filteredItems) : []),
    [filteredItems, isAggregatedView],
  );

  const channelClusterGroups = useMemo<readonly TodoChannelClusterGroup[]>(
    () => (isAggregatedView ? groupClustersByChannel(conversationClusters) : []),
    [conversationClusters, isAggregatedView],
  );

  const orderedItems = useMemo<readonly SlackTodoItem[]>(
    () => (groupByChannel ? channelGroups.flatMap((group) => group.items) : flatSortedItems),
    [channelGroups, flatSortedItems, groupByChannel],
  );

  const visibleOrderedItems = useMemo<readonly SlackTodoItem[]>(
    () =>
      groupByChannel
        ? channelGroups
            .filter((group) => !collapsedGroupKeys.has(group.key))
            .flatMap((group) => group.items)
        : flatSortedItems,
    [channelGroups, collapsedGroupKeys, flatSortedItems, groupByChannel],
  );

  const visibleClusters = useMemo<readonly TodoConversationCluster[]>(
    () =>
      groupByChannel
        ? channelClusterGroups
            .filter((group) => !collapsedGroupKeys.has(group.key))
            .flatMap((group) => group.clusters)
        : conversationClusters,
    [channelClusterGroups, collapsedGroupKeys, conversationClusters, groupByChannel],
  );

  const navigationClusters = useMemo<readonly TodoConversationCluster[]>(
    () =>
      useFlatNavigationOrder
        ? conversationClusters
        : visibleClusters.length > 0
          ? visibleClusters
          : conversationClusters,
    [conversationClusters, useFlatNavigationOrder, visibleClusters],
  );

  const navigationItems = useMemo<readonly SlackTodoItem[]>(
    () =>
      useFlatNavigationOrder
        ? flatSortedItems
        : visibleOrderedItems.length > 0
          ? visibleOrderedItems
          : orderedItems,
    [flatSortedItems, orderedItems, useFlatNavigationOrder, visibleOrderedItems],
  );

  const selectableEntries = useMemo<readonly SelectableSlackEntry[]>(
    () =>
      isAggregatedView
        ? navigationClusters.map((cluster) => ({
            representativeId: cluster.representative.id,
            itemIds: cluster.items.map((item) => item.id),
          }))
        : navigationItems.map((item) => ({
            representativeId: item.id,
            itemIds: [item.id],
          })),
    [isAggregatedView, navigationClusters, navigationItems],
  );

  const selectedTodo = useMemo<SlackTodoItem | null>(() => {
    const exact = orderedItems.find((it) => it.id === selectedTodoId);
    if (exact) {
      return exact;
    }
    const prev = lastCommittedSelectionRef.current;
    const sameFilter = prev.filter === activeFilter;
    const fallbackId = resolveFallbackSelectedTodoId(
      sameFilter ? prev.entries : [],
      sameFilter ? (selectedTodoId ?? prev.selectedId) : null,
      selectableEntries,
    );
    if (fallbackId !== null) {
      const resolved = orderedItems.find((it) => it.id === fallbackId);
      if (resolved) {
        return resolved;
      }
    }
    return orderedItems[0] ?? null;
  }, [activeFilter, orderedItems, selectableEntries, selectedTodoId]);

  const effectiveSelectedId = selectedTodo?.id ?? null;
  effectiveSelectedIdRef.current = effectiveSelectedId;

  useEffect(() => {
    if (listState.status !== 'ready') {
      return;
    }
    lastCommittedSelectionRef.current = {
      filter: activeFilter,
      entries: selectableEntries,
      selectedId: effectiveSelectedId,
    };
    if (effectiveSelectedId !== selectedTodoId) {
      setSelectedTodoId((current) =>
        current === selectedTodoId ? effectiveSelectedId : current,
      );
    }
  }, [activeFilter, effectiveSelectedId, listState.status, selectableEntries, selectedTodoId]);

  const selectedAggregatedTodos = useMemo<readonly SlackTodoItem[] | undefined>(() => {
    if (!isAggregatedView || !selectedTodo) {
      return undefined;
    }
    const cluster = conversationClusters.find((item) =>
      item.items.some((entry) => entry.id === selectedTodo.id),
    );
    return cluster ? cluster.items : [selectedTodo];
  }, [conversationClusters, isAggregatedView, selectedTodo]);

  const toggleChannelGroup = useCallback((groupKey: string): void => {
    setCollapsedGroupKeys((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      return next;
    });
  }, []);

  const selectTodo = useCallback((todoId: number): void => {
    setSelectedTodoId(todoId);
  }, []);

  const selectAdjacentTodo = useCallback(
    (direction: 'next' | 'prev'): boolean => {
      if (isAggregatedView) {
        if (navigationClusters.length === 0) {
          return false;
        }
        const currentIdx =
          effectiveSelectedId !== null
            ? navigationClusters.findIndex((cluster) =>
                cluster.items.some((item) => item.id === effectiveSelectedId),
              )
            : -1;
        if (currentIdx === -1) {
          const target =
            direction === 'next'
              ? navigationClusters[0]
              : navigationClusters[navigationClusters.length - 1];
          if (target) {
            setSelectedTodoId(target.representative.id);
            return true;
          }
          return false;
        }
        const nextIdx =
          direction === 'next'
            ? Math.min(navigationClusters.length - 1, currentIdx + 1)
            : Math.max(0, currentIdx - 1);
        const target = navigationClusters[nextIdx];
        if (target && target.representative.id !== effectiveSelectedId) {
          setSelectedTodoId(target.representative.id);
        }
        return true;
      }

      if (navigationItems.length === 0) {
        return false;
      }
      const currentIdx =
        effectiveSelectedId !== null
          ? navigationItems.findIndex((item) => item.id === effectiveSelectedId)
          : -1;
      if (currentIdx === -1) {
        const target =
          direction === 'next'
            ? navigationItems[0]
            : navigationItems[navigationItems.length - 1];
        if (target) {
          setSelectedTodoId(target.id);
          return true;
        }
        return false;
      }
      const nextIdx =
        direction === 'next'
          ? Math.min(navigationItems.length - 1, currentIdx + 1)
          : Math.max(0, currentIdx - 1);
      const target = navigationItems[nextIdx];
      if (target && target.id !== effectiveSelectedId) {
        setSelectedTodoId(target.id);
      }
      return true;
    },
    [effectiveSelectedId, isAggregatedView, navigationClusters, navigationItems],
  );

  const fetchContextResult = useCallback(
    async (
      todoId: number,
      options: { readonly force?: boolean } = {},
    ): Promise<EnsureSlackContextResult> => {
      const cached = contextCacheRef.current[todoId];
      if (!options.force && cached) {
        setContextState({
          status: 'ready',
          mode: cached.mode,
          messages: cached.messages,
        });
        return { ok: true, messages: cached.messages };
      }

      const seq = ++contextSeqRef.current;
      setContextState({ status: 'loading' });

      let requestPromise = !options.force
        ? inFlightContextByTodoIdRef.current.get(todoId)
        : undefined;
      if (!requestPromise) {
        requestPromise = api
          .getSlackTodoContext(todoId)
          .then((res) => {
            if (!res.ok) {
              return { ok: false as const, message: res.message };
            }
            setContextCacheByTodoId((prev) => ({
              ...prev,
              [todoId]: { mode: res.mode, messages: res.messages },
            }));
            return { ok: true as const, mode: res.mode, messages: res.messages };
          })
          .catch((error: unknown) => ({
            ok: false as const,
            message: getErrorMessage(error, '拉取对话上下文失败'),
          }))
          .finally(() => {
            if (inFlightContextByTodoIdRef.current.get(todoId) === requestPromise) {
              inFlightContextByTodoIdRef.current.delete(todoId);
            }
          });
        inFlightContextByTodoIdRef.current.set(todoId, requestPromise);
      }

      const outcome = await requestPromise;
      if (!outcome.ok) {
        if (seq === contextSeqRef.current) {
          setContextState({ status: 'error', message: outcome.message });
        }
        return { ok: false, messages: [], errorMessage: outcome.message };
      }
      if (seq === contextSeqRef.current) {
        setContextState({
          status: 'ready',
          mode: outcome.mode,
          messages: outcome.messages,
        });
      }
      return { ok: true, messages: outcome.messages };
    },
    [api],
  );

  const loadContext = useCallback(
    async (
      todoId: number,
      options: { readonly force?: boolean } = {},
    ): Promise<readonly SlackContextMessage[]> => {
      const result = await fetchContextResult(todoId, options);
      return result.messages;
    },
    [fetchContextResult],
  );
  loadContextRef.current = loadContext;

  const ensureContextForTodo = useCallback(
    async (todoId: number): Promise<EnsureSlackContextResult> => {
      const cached = contextCacheRef.current[todoId];
      if (cached && cached.messages.length > 0) {
        return { ok: true, messages: cached.messages };
      }
      return fetchContextResult(todoId, { force: false });
    },
    [fetchContextResult],
  );

  const invalidateTodoContext = useCallback((todoId: number): void => {
    inFlightContextByTodoIdRef.current.delete(todoId);
    setContextCacheByTodoId((prev) => {
      if (!(todoId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[todoId];
      return next;
    });
  }, []);

  const updateContextExpanded = useCallback((expanded: boolean): void => {
    contextExpandedRef.current = expanded;
    setContextExpanded(expanded);
  }, []);

  useEffect(() => {
    contextSeqRef.current += 1;
    if (effectiveSelectedId === null) {
      contextExpandedRef.current = false;
      setContextExpanded(false);
      setContextState({ status: 'idle' });
      return;
    }
    const cached = contextCacheRef.current[effectiveSelectedId];
    const shouldExpandForJump = pendingExpandTodoIdRef.current === effectiveSelectedId;
    if (shouldExpandForJump) {
      pendingExpandTodoIdRef.current = null;
    }
    if (autoExpandContext || shouldExpandForJump) {
      contextExpandedRef.current = true;
      setContextExpanded(true);
      if (cached) {
        setContextState({
          status: 'ready',
          mode: cached.mode,
          messages: cached.messages,
        });
      } else {
        void loadContext(effectiveSelectedId, { force: false });
      }
      return;
    }
    contextExpandedRef.current = false;
    setContextExpanded(false);
    if (cached) {
      setContextState({
        status: 'ready',
        mode: cached.mode,
        messages: cached.messages,
      });
    } else {
      setContextState({ status: 'idle' });
    }
  }, [autoExpandContext, effectiveSelectedId, loadContext]);

  const handleToggleContext = useCallback(
    (todo: SlackTodoItem): void => {
      if (contextExpandedRef.current) {
        contextExpandedRef.current = false;
        setContextExpanded(false);
        return;
      }
      contextExpandedRef.current = true;
      setContextExpanded(true);
      void loadContext(todo.id, { force: false });
    },
    [loadContext],
  );

  const selectedCachedContext =
    effectiveSelectedId !== null ? contextCacheByTodoId[effectiveSelectedId] : undefined;

  const selectedTodoContextMessages = useMemo<readonly SlackContextMessage[]>(
    () => selectedCachedContext?.messages ?? EMPTY_CONTEXT_MESSAGES,
    [selectedCachedContext],
  );

  return {
    activeFilter,
    setActiveFilter,
    searchQuery,
    setSearchQuery,
    sourceFilter,
    setSourceFilter,
    hasActiveSearchFilter,
    resetSearchFilter,
    counts,
    applyCounts,
    listState,
    rawItems,
    filteredItems,
    channelGroups,
    flatSortedItems,
    conversationClusters,
    channelClusterGroups,
    selectedAggregatedTodos,
    autoExpandContext,
    groupByChannel,
    setGroupByChannel,
    collapsedGroupKeys,
    toggleChannelGroup,
    selectedTodo,
    effectiveSelectedId,
    selectTodo,
    focusTodoById,
    selectAdjacentTodo,
    fetchTodos,
    refreshCurrentFilter,
    beginLocalMutation,
    endLocalMutation,
    contextExpanded,
    setContextExpanded: updateContextExpanded,
    contextState,
    selectedCachedContext,
    selectedTodoContextMessages,
    loadContext,
    ensureContextForTodo,
    handleToggleContext,
    invalidateTodoContext,
    reactionOptions,
    customEmojiMap,
    hasCustomEmojiImages,
    loadingReactions,
    loadFrequentReactions,
    mentionTargets,
    mentionDirectoryCounts,
    loadingMentionTargets,
    loadMentionTargets,
  };
}
