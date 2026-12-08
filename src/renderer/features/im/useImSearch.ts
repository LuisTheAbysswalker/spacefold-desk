import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { LocalImSearchResultItem, LocalImTopic } from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import { getErrorMessage } from '../../lib/bridge';

export interface UseImSearchOptions {
  readonly api: SpacefoldDeskApi;
  readonly mountedRef: RefObject<boolean>;
  readonly selectionTokenRef: MutableRefObject<number>;
  readonly selectedChatIdRef: MutableRefObject<string | null>;
  readonly selectedTopicIdRef: MutableRefObject<string | null>;
  readonly setSelectedChatId: Dispatch<SetStateAction<string | null>>;
  readonly setSelectedTopicId: Dispatch<SetStateAction<string | null>>;
  readonly setDrilledForumChatId: Dispatch<SetStateAction<string | null>>;
  readonly flushDraftPreviews: () => void;
  readonly loadTopicsForForum: (chatId: string) => Promise<LocalImTopic[]>;
  readonly loadMessagesForScope: (chatId: string, topicId: string | null) => Promise<boolean>;
}

export function useImSearch({
  api,
  mountedRef,
  selectionTokenRef,
  selectedChatIdRef,
  selectedTopicIdRef,
  setSelectedChatId,
  setSelectedTopicId,
  setDrilledForumChatId,
  flushDraftPreviews,
  loadTopicsForForum,
  loadMessagesForScope,
}: UseImSearchOptions) {
  const [searchQuery, setSearchQuery] = useState('');
  const [ftsMode, setFtsMode] = useState(false);
  const [ftsLoading, setFtsLoading] = useState(false);
  const [ftsResults, setFtsResults] = useState<LocalImSearchResultItem[]>([]);
  const [ftsError, setFtsError] = useState<string | null>(null);
  const [highlightState, setHighlightState] = useState<{
    readonly id: string | null;
    readonly nonce: number;
  }>({ id: null, nonce: 0 });

  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ftsSeqRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  const highlightMessage = useCallback(
    (messageId: string): void => {
      setHighlightState((prev) => ({ id: messageId, nonce: prev.nonce + 1 }));
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        if (mountedRef.current) {
          setHighlightState((prev) => ({ id: null, nonce: prev.nonce }));
        }
      }, 2400);
    },
    [mountedRef],
  );

  // Debounced FTS5 search
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!ftsMode || trimmed.length === 0) {
      setFtsResults([]);
      setFtsError(null);
      setFtsLoading(false);
      return undefined;
    }
    const reqSeq = ++ftsSeqRef.current;
    setFtsLoading(true);
    setFtsError(null);
    const timer = setTimeout(() => {
      void api.im
        .search({ q: trimmed, limit: 30 })
        .then((res) => {
          if (!mountedRef.current || ftsSeqRef.current !== reqSeq) return;
          if (res.ok) {
            setFtsResults(res.results);
          } else {
            setFtsError(res.message);
          }
        })
        .catch((error: unknown) => {
          if (!mountedRef.current || ftsSeqRef.current !== reqSeq) return;
          setFtsError(getErrorMessage(error, '全文搜索失败'));
        })
        .finally(() => {
          if (mountedRef.current && ftsSeqRef.current === reqSeq) {
            setFtsLoading(false);
          }
        });
    }, 260);
    return () => clearTimeout(timer);
  }, [api.im, ftsMode, mountedRef, searchQuery]);

  const handleSelectSearchResult = useCallback(
    async (item: LocalImSearchResultItem): Promise<void> => {
      flushDraftPreviews();
      const selToken = ++selectionTokenRef.current;
      selectedChatIdRef.current = item.chatId;
      selectedTopicIdRef.current = item.topicId ?? null;
      setSelectedChatId(item.chatId);
      setSelectedTopicId(item.topicId ?? null);
      if (item.topicId) {
        setDrilledForumChatId(item.chatId);
        await loadTopicsForForum(item.chatId);
        if (!mountedRef.current || selectionTokenRef.current !== selToken) return;
      } else {
        setDrilledForumChatId(null);
      }
      const loaded = await loadMessagesForScope(item.chatId, item.topicId ?? null);
      if (loaded && mountedRef.current && selectionTokenRef.current === selToken) {
        highlightMessage(item.message.id);
      }
    },
    [
      flushDraftPreviews,
      highlightMessage,
      loadMessagesForScope,
      loadTopicsForForum,
      mountedRef,
      selectedChatIdRef,
      selectedTopicIdRef,
      selectionTokenRef,
      setDrilledForumChatId,
      setSelectedChatId,
      setSelectedTopicId,
    ],
  );

  return {
    searchQuery,
    setSearchQuery,
    ftsMode,
    setFtsMode,
    ftsLoading,
    ftsResults,
    ftsError,
    highlightedMessageId: highlightState.id,
    highlightNonce: highlightState.nonce,
    highlightMessage,
    handleSelectSearchResult,
  };
}
