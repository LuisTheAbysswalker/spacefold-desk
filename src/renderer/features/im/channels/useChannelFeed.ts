import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  LocalImChannelActionPayload,
  LocalImChannelFeed,
  LocalImChat,
  LocalImManagedChannelId,
} from '../../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../../shared/types';
import type { StatusTone } from '../../../components/ui';
import { getErrorMessage } from '../../../lib/bridge';

export interface UseChannelFeedOptions {
  readonly api: SpacefoldDeskApi;
  readonly chat: LocalImChat;
  readonly channelId: LocalImManagedChannelId;
  readonly disconnected: boolean;
  readonly refreshSignal: string;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export type RunChannelActionFn = (
  actionKey: string,
  action: LocalImChannelActionPayload,
) => Promise<boolean>;

export function useChannelFeed({
  api,
  chat,
  channelId,
  disconnected,
  refreshSignal,
  onNotify,
}: UseChannelFeedOptions) {
  const [feed, setFeed] = useState<LocalImChannelFeed | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [selectedIntelTopicId, setSelectedIntelTopicId] = useState<string | null>(null);
  const [switchingIntelTopic, setSwitchingIntelTopic] = useState(false);

  const loadSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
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
    loadSeqRef.current += 1;
    actionSeqRef.current += 1;
    feedRef.current = null;
    loadedChannelIdRef.current = null;
    busyActionRef.current = null;
    prevIntelTopicIdRef.current = null;
    setFeed(null);
    setLoading(true);
    setErrorText(null);
    setBusyAction(null);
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

  const runAction = useCallback<RunChannelActionFn>(
    async (actionKey, action) => {
      if (busyActionRef.current !== null || disconnected) return false;
      const targetChannelId = channelId;
      const actionSeq = ++actionSeqRef.current;
      busyActionRef.current = actionKey;
      setBusyAction(actionKey);
      try {
        const res = await api.im.runChannelAction({ channelId: targetChannelId, action });
        if (
          !mountedRef.current ||
          activeChannelIdRef.current !== targetChannelId ||
          actionSeqRef.current !== actionSeq
        ) {
          return false;
        }
        if (!res.ok) {
          setErrorText(res.message);
          onNotify(res.message, 'crimson');
          return false;
        }
        // Invalidate any earlier in-flight loadFeed so it cannot overwrite the fresh action result
        loadSeqRef.current += 1;
        feedRef.current = res.feed;
        loadedChannelIdRef.current = targetChannelId;
        setFeed(res.feed);
        setErrorText(null);
        const fallbackSuccess =
          action.type === 'compact_session' ? '上下文已压缩' : '操作已完成';
        onNotify(res.message?.trim() ? res.message : fallbackSuccess, 'emerald');
        return true;
      } catch (err: unknown) {
        if (
          mountedRef.current &&
          activeChannelIdRef.current === targetChannelId &&
          actionSeqRef.current === actionSeq
        ) {
          const message = getErrorMessage(err, '频道操作执行失败');
          setErrorText(message);
          onNotify(message, 'crimson');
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

  return {
    feed,
    loading,
    errorText,
    setErrorText,
    busyAction,
    selectedIntelTopicId,
    setSelectedIntelTopicId,
    switchingIntelTopic,
    headerSummary,
    loadFeed,
    runAction,
  };
}
